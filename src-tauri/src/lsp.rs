//! Language servers: finding the ones installed on this Mac, running them,
//! and carrying messages between them and the frontend, which speaks the
//! protocol (src/lsp/). Nothing is ever downloaded or installed.
//!
//! A server can run a project's own code (rust-analyzer runs build scripts),
//! so the frontend asks before the first start in a folder. Only the fixed
//! list of programs below can be started from here.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use tauri::ipc::Channel;

use crate::remote::blocking;

/// Servers by family, best first. A family may cover several languages.
const SERVERS: &[(&str, &[(&str, &[&str])])] = &[
    ("rust", &[("rust-analyzer", &[])]),
    (
        "python",
        &[
            ("basedpyright-langserver", &["--stdio"]),
            ("pyright-langserver", &["--stdio"]),
            ("pylsp", &[]),
        ],
    ),
    ("go", &[("gopls", &[])]),
    ("c", &[("clangd", &[])]),
    ("swift", &[("sourcekit-lsp", &[])]),
];

/// One message may not be larger than this; a server sending more is broken.
const MAX_MESSAGE: usize = 256 * 1024 * 1024;
const STDERR_LINES: usize = 20;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum LspEvent {
    /// One JSON-RPC message from the server.
    Message { text: String },
    /// The server has gone; `detail` is the last it wrote to stderr.
    Exit { detail: String },
}

struct Server {
    child: Arc<Mutex<Child>>,
    /// Messages to write, in order. Dropping it closes the server's stdin.
    outbox: Sender<String>,
}

static RUNNING: OnceLock<Mutex<HashMap<u32, Server>>> = OnceLock::new();
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

fn running() -> std::sync::MutexGuard<'static, HashMap<u32, Server>> {
    RUNNING.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// `PATH` as the user's login shell has it. An app started from the Dock gets
/// a bare one, without Homebrew, cargo or go.
fn shell_path() -> &'static OsString {
    static PATH: OnceLock<OsString> = OnceLock::new();
    PATH.get_or_init(|| {
        const MARK: &str = "__neopad_path__";
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut dirs: Vec<PathBuf> = Vec::new();
        // $PATH is a list in fish; printenv reads the exported form in any shell.
        let asked = Command::new(&shell)
            .args(["-l", "-i", "-c", &format!("echo {MARK}; /usr/bin/printenv PATH; echo {MARK}")])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();
        if let Ok(mut child) = asked {
            let mut pipe = child.stdout.take().expect("stdout was piped");
            let (tx, rx) = channel();
            std::thread::spawn(move || {
                let mut text = String::new();
                let mut buf = [0u8; 4096];
                // Up to the second mark, not to the end: something the
                // startup files left running may hold the pipe open.
                while let Ok(n @ 1..) = pipe.read(&mut buf) {
                    text.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if text.matches(MARK).count() >= 2 {
                        break;
                    }
                }
                let _ = tx.send(text);
            });
            // A shell startup file that waits for something must not hang us.
            let text = rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap_or_default();
            let _ = child.kill();
            let _ = child.wait();
            if let Some(path) = text.split(MARK).nth(1) {
                dirs.extend(std::env::split_paths(path.trim()));
            }
        }
        if let Some(path) = std::env::var_os("PATH") {
            dirs.extend(std::env::split_paths(&path));
        }
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
        if let Some(home) = dirs::home_dir() {
            dirs.extend([".cargo/bin", "go/bin", ".local/bin"].map(|d| home.join(d)));
        }
        let mut seen = std::collections::HashSet::new();
        // Relative entries would depend on the folder that is open.
        dirs.retain(|d| d.is_absolute() && seen.insert(d.clone()));
        std::env::join_paths(dirs).unwrap_or_default()
    })
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Whether Apple's developer tools are there. Without them, programs like
/// `/usr/bin/clangd` are stubs that pop up an install dialog.
fn developer_tools() -> bool {
    static TOOLS: OnceLock<bool> = OnceLock::new();
    *TOOLS.get_or_init(|| {
        Command::new("/usr/bin/xcode-select")
            .arg("-p")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    })
}

fn find_server(family: &str) -> Option<(&'static str, PathBuf, &'static [&'static str])> {
    let (_, candidates) = SERVERS.iter().find(|(f, _)| *f == family)?;
    for (name, args) in *candidates {
        for dir in std::env::split_paths(shell_path()) {
            let path = dir.join(name);
            if is_executable(&path) && (!path.starts_with("/usr/bin") || developer_tools()) {
                return Some((name, path, args));
            }
        }
    }
    None
}

/// Read one `Content-Length`-framed message; `None` at the end.
fn read_message(input: &mut impl BufRead) -> std::io::Result<Option<String>> {
    let bad = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, m.to_string());
    let mut length = None;
    loop {
        let mut line = String::new();
        if input.read_line(&mut line)? == 0 {
            return Ok(None);
        }
        let line = line.trim_end();
        if line.is_empty() {
            match length {
                Some(_) => break,
                None => continue,
            }
        }
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("content-length") {
                length = Some(value.trim().parse::<usize>().map_err(|_| bad("bad length"))?);
            }
        }
    }
    let length = length.unwrap_or(0);
    if length > MAX_MESSAGE {
        return Err(bad("message too large"));
    }
    let mut body = vec![0; length];
    input.read_exact(&mut body)?;
    String::from_utf8(body).map(Some).map_err(|_| bad("not UTF-8"))
}

fn start(family: &str, root: &str, on_event: impl Fn(LspEvent) + Send + 'static) -> Result<u32, String> {
    let (name, program, args) = find_server(family).ok_or("No language server is installed for this language")?;
    if !Path::new(root).is_dir() {
        return Err("The folder is not there".into());
    }
    let mut child = Command::new(program)
        .args(args)
        .current_dir(root)
        .env("PATH", shell_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Cannot start {name}: {e}"))?;
    let mut stdin = child.stdin.take().expect("stdin was piped");
    let stdout = child.stdout.take().expect("stdout was piped");
    let stderr = child.stderr.take().expect("stderr was piped");
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let child = Arc::new(Mutex::new(child));

    // Its own thread, so a server that is slow to read holds nobody up.
    let (outbox, inbox) = channel::<String>();
    std::thread::spawn(move || {
        for text in inbox {
            let sent = write!(stdin, "Content-Length: {}\r\n\r\n{text}", text.len()).and_then(|_| stdin.flush());
            if sent.is_err() {
                break;
            }
        }
    });

    let last_words = Arc::new(Mutex::new(std::collections::VecDeque::new()));
    let tail = last_words.clone();
    let errors = std::thread::spawn(move || {
        for line in BufReader::new(stderr).split(b'\n').map_while(Result::ok) {
            let mut tail = tail.lock().unwrap();
            if tail.len() == STDERR_LINES {
                tail.pop_front();
            }
            tail.push_back(String::from_utf8_lossy(&line).into_owned());
        }
    });

    running().insert(id, Server { child: child.clone(), outbox });
    std::thread::spawn(move || {
        let mut out = BufReader::new(stdout);
        loop {
            match read_message(&mut out) {
                Ok(Some(text)) => on_event(LspEvent::Message { text }),
                Ok(None) => break,
                Err(e) => {
                    last_words.lock().unwrap().push_back(e.to_string());
                    break;
                }
            }
        }
        running().remove(&id);
        {
            let mut child = child.lock().unwrap_or_else(|e| e.into_inner());
            let _ = child.kill();
            let _ = child.wait();
        }
        // A helper the server started may still hold stderr open.
        for _ in 0..20 {
            if errors.is_finished() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let detail = last_words.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n");
        on_event(LspEvent::Exit { detail });
    });
    Ok(id)
}

fn stop(server: Server) {
    drop(server.outbox);
    let child = server.child;
    std::thread::spawn(move || {
        // It has been asked to exit; give it a moment before insisting.
        for _ in 0..20 {
            std::thread::sleep(std::time::Duration::from_millis(100));
            let Ok(mut child) = child.try_lock() else { return };
            if !matches!(child.try_wait(), Ok(None)) {
                return;
            }
        }
        if let Ok(mut child) = child.lock() {
            let _ = child.kill();
        }
    });
}

/// Name of the installed server for a language family, if there is one.
#[tauri::command]
pub async fn lsp_find(family: String) -> Result<Option<String>, String> {
    blocking(move || Ok(find_server(&family).map(|(name, _, _)| name.to_string()))).await
}

/// Start the server for `family` in the folder `root`.
#[tauri::command]
pub async fn lsp_start(family: String, root: String, on_event: Channel<LspEvent>) -> Result<u32, String> {
    blocking(move || {
        start(&family, &root, move |event| {
            let _ = on_event.send(event);
        })
    })
    .await
}

/// Queue a message for a server.
#[tauri::command]
pub fn lsp_send(id: u32, text: String) -> Result<(), String> {
    running()
        .get(&id)
        .and_then(|s| s.outbox.send(text).ok())
        .ok_or_else(|| "The language server is not running".into())
}

#[tauri::command]
pub fn lsp_stop(id: u32) {
    let server = running().remove(&id);
    if let Some(server) = server {
        stop(server);
    }
}

/// Stop every server. The frontend calls this as it loads, for any left from
/// before a reload.
#[tauri::command]
pub fn lsp_stop_all() {
    for (_, server) in running().drain() {
        stop(server);
    }
}

/// End every server at once, on the way out of the app.
pub fn kill_all() {
    for (_, server) in running().drain() {
        if let Ok(mut child) = server.child.try_lock() {
            let _ = child.kill();
        }
    }
}

/// This process, which servers watch so that they do not outlive it.
#[tauri::command]
pub fn app_pid() -> u32 {
    std::process::id()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_framed_messages() {
        let mut input = std::io::Cursor::new(
            "Content-Length: 4\r\n\r\n\"é\"content-length:2\r\nContent-Type: x\r\n\r\n{}".as_bytes().to_vec(),
        );
        assert_eq!(read_message(&mut input).unwrap().as_deref(), Some("\"é\""));
        assert_eq!(read_message(&mut input).unwrap().as_deref(), Some("{}"));
        assert!(read_message(&mut input).unwrap().is_none());
        for bad in ["Content-Length: x\r\n\r\n", "Content-Length: 9\r\n\r\nshort", "Content-Length: 999999999999\r\n\r\n"] {
            assert!(read_message(&mut std::io::Cursor::new(bad.as_bytes())).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn starts_only_listed_servers() {
        assert!(find_server("sh").is_none());
        assert!(find_server("../bin/sh").is_none());
        assert!(start("sh", "/", |_| {}).is_err());
        let path = shell_path().to_string_lossy().into_owned();
        assert!(path.contains("/usr/bin"));
        assert!(std::env::split_paths(shell_path()).all(|d| d.is_absolute()));
    }

    /// Needs clangd (it comes with Apple's developer tools).
    #[test]
    #[ignore]
    fn talks_to_a_real_server() {
        let (tx, rx) = channel();
        let id = start("c", "/", move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        lsp_send(id, r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":null,"capabilities":{}}}"#.into()).unwrap();
        let wait = std::time::Duration::from_secs(20);
        match rx.recv_timeout(wait).unwrap() {
            LspEvent::Message { text } => assert!(text.contains("definitionProvider"), "{text}"),
            LspEvent::Exit { detail } => panic!("{detail}"),
        }
        lsp_stop(id);
        assert!(lsp_send(id, "{}".into()).is_err());
        assert!(matches!(rx.recv_timeout(wait).unwrap(), LspEvent::Exit { .. }));
    }
}
