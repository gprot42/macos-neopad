//! Files on other machines, reached over SSH.
//!
//! A remote file is named by a URL, `ssh://[user@]host[:port]/absolute/path`,
//! which travels through the frontend wherever a local path would. The file
//! and project commands hand such paths to this module.
//!
//! NeoPad does not speak SSH itself: it runs the system `ssh`, so the user's
//! `~/.ssh/config`, keys, agent, jump hosts and known hosts all apply, and no
//! password or key ever passes through the app. Every operation is a small
//! POSIX `sh` script run on the remote side. They share one connection per
//! host (OpenSSH connection multiplexing), which also means a host that needs
//! a password or a host-key confirmation can be signed in to once in the
//! terminal panel and then used for files.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde::Serialize;
use sha2::{Digest, Sha256};

const SSH: &str = "/usr/bin/ssh";
/// How long the shared connection stays up after its last use.
const PERSIST_SECS: u32 = 600;
/// Files larger than this are not opened over SSH.
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;

/// A parsed `ssh://` URL.
#[derive(Clone, Debug, PartialEq)]
pub struct Remote {
    /// `host` or `user@host`, as given to `ssh`.
    pub target: String,
    pub port: Option<u16>,
    /// Absolute path on the remote machine, `""` for "not given".
    pub path: String,
}

/// Why a remote operation failed.
#[derive(Debug)]
pub enum RemoteError {
    /// `ssh` could not reach or sign in to the host.
    Connect(String),
    /// The command ran on the host and failed.
    Failed(String),
}

impl RemoteError {
    pub fn is_connect(&self) -> bool {
        matches!(self, RemoteError::Connect(_))
    }
}

impl std::fmt::Display for RemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RemoteError::Connect(m) | RemoteError::Failed(m) => f.write_str(m),
        }
    }
}

impl From<RemoteError> for String {
    fn from(e: RemoteError) -> String {
        e.to_string()
    }
}

pub fn is_remote(path: &str) -> bool {
    path.starts_with("ssh://")
}

fn valid_target(target: &str) -> bool {
    let (user, host) = match target.split_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, target),
    };
    let ok = |s: &str, extra: &str| {
        !s.is_empty()
            && !s.starts_with('-')
            && s.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
    };
    user.map_or(true, |u| ok(u, "._-+")) && ok(host, "._-")
}

/// Collapse `//` and trailing slashes; `""` stays `""`.
fn clean_path(path: &str) -> String {
    if path.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(path.len());
    for part in path.split('/').filter(|p| !p.is_empty()) {
        out.push('/');
        out.push_str(part);
    }
    if out.is_empty() {
        out.push('/');
    }
    out
}

impl Remote {
    /// Parse `ssh://[user@]host[:port][/path]`. `None` if `url` is not an
    /// `ssh://` URL at all.
    pub fn parse(url: &str) -> Option<Result<Remote, String>> {
        let rest = url.strip_prefix("ssh://")?;
        let (authority, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, ""),
        };
        let (target, port) = match authority.rsplit_once(':') {
            Some((t, p)) => match p.parse::<u16>() {
                Ok(port) if port > 0 => (t, Some(port)),
                _ => return Some(Err(format!("Invalid port in {url}"))),
            },
            None => (authority, None),
        };
        if !valid_target(target) {
            return Some(Err(format!("Invalid host name: {target}")));
        }
        Some(Ok(Remote {
            target: target.to_string(),
            port,
            path: clean_path(path),
        }))
    }

    /// `ssh://host[:port]`, without a path.
    pub fn base(&self) -> String {
        match self.port {
            Some(p) => format!("ssh://{}:{}", self.target, p),
            None => format!("ssh://{}", self.target),
        }
    }

    /// The URL of `path` (absolute) on this host.
    pub fn url_for(&self, path: &str) -> String {
        format!("{}{}", self.base(), clean_path(path))
    }

    #[cfg(test)]
    pub fn with_path(&self, path: &str) -> Remote {
        Remote { path: clean_path(path), ..self.clone() }
    }

    /// Name of the host for messages.
    pub fn label(&self) -> String {
        match self.port {
            Some(p) => format!("{}:{}", self.target, p),
            None => self.target.clone(),
        }
    }

    /// Socket of the shared connection to this host. Kept short: a Unix
    /// socket path is limited to about 100 bytes.
    fn control_path(&self) -> Result<PathBuf, String> {
        let dir = dirs::cache_dir()
            .ok_or("No cache folder")?
            .join("NeoPad")
            .join("cm");
        std::fs::create_dir_all(&dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        }
        let digest = Sha256::digest(self.base().as_bytes());
        let name: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
        Ok(dir.join(name))
    }

    /// A fresh file for one ssh run's error output.
    fn stderr_file(&self) -> Result<(PathBuf, std::fs::File), String> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut path = self.control_path()?;
        path.set_file_name(format!("err-{}-{n}", std::process::id()));
        let file = std::fs::File::create(&path).map_err(|e| format!("Cannot create {}: {e}", path.display()))?;
        Ok((path, file))
    }

    /// Options shared by every `ssh` NeoPad runs for this host.
    fn shared_options(&self) -> Result<Vec<String>, String> {
        let mut args = Vec::new();
        // For tests and unusual setups: an alternative to ~/.ssh/config.
        if let Ok(config) = std::env::var("NEOPAD_SSH_CONFIG") {
            if !config.is_empty() {
                args.push("-F".into());
                args.push(config);
            }
        }
        for opt in [
            "ControlMaster=auto".to_string(),
            format!("ControlPath={}", self.control_path()?.display()),
            format!("ControlPersist={PERSIST_SECS}"),
            "ServerAliveInterval=15".to_string(),
            "ServerAliveCountMax=3".to_string(),
        ] {
            args.push("-o".into());
            args.push(opt);
        }
        if let Some(port) = self.port {
            args.push("-p".into());
            args.push(port.to_string());
        }
        Ok(args)
    }

    /// Whether the shared connection to the host is up. Looks only at the
    /// local socket; nothing is sent to the host.
    pub fn is_connected(&self) -> bool {
        let Ok(socket) = self.control_path() else {
            return false;
        };
        if !socket.exists() {
            return false;
        }
        Command::new(SSH)
            .args(["-O", "check", "-o"])
            .arg(format!("ControlPath={}", socket.display()))
            .arg("--")
            .arg(&self.target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    /// Add (`forward`) or remove (`cancel`) a port forward on the shared
    /// connection: `127.0.0.1:local` on this Mac reaches `localhost:remote`
    /// as seen from the host.
    fn forward(&self, op: &str, local: u16, remote: u16) -> Result<(), String> {
        if !self.is_connected() {
            return Err(format!("Not connected to {}", self.label()));
        }
        let out = Command::new(SSH)
            .args(["-O", op, "-o"])
            .arg(format!("ControlPath={}", self.control_path()?.display()))
            .arg("-L")
            .arg(format!("127.0.0.1:{local}:localhost:{remote}"))
            .arg("--")
            .arg(&self.target)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("Cannot run ssh: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        let detail = String::from_utf8_lossy(&out.stderr);
        let detail = detail.lines().map(str::trim).filter(|l| !l.is_empty()).last().unwrap_or("");
        Err(if detail.is_empty() {
            "The port could not be forwarded".to_string()
        } else {
            detail.to_string()
        })
    }

    /// The command for an interactive shell on the host, for the terminal
    /// panel: program and arguments. Starts in `self.path` if there is one.
    /// Signing in here opens the shared connection the file commands reuse.
    pub fn shell_command(&self) -> Result<(String, Vec<String>), String> {
        let mut args = self.shared_options()?;
        args.push("-t".into());
        args.push("--".into());
        args.push(self.target.clone());
        if !self.path.is_empty() {
            args.push(format!(
                "cd {} 2>/dev/null; exec \"$SHELL\" -l",
                quote(&self.path)
            ));
        }
        Ok((SSH.to_string(), args))
    }

    /// Run `script` under `sh` on the host with positional arguments, feeding
    /// it `stdin`, and return what it prints.
    pub fn run(&self, script: &str, args: &[&str], stdin: Option<&[u8]>) -> Result<Vec<u8>, RemoteError> {
        let _slot = Slot::take();
        let mut remote_cmd = format!("sh -c {} neopad", quote(script));
        for arg in args {
            remote_cmd.push(' ');
            remote_cmd.push_str(&quote(arg));
        }

        // ssh's messages go to a file rather than a pipe: the first command
        // to a host leaves the shared connection running in the background
        // holding stderr open, so a pipe would never reach end-of-file.
        let (err_path, err_file) = self.stderr_file().map_err(RemoteError::Connect)?;

        let mut cmd = Command::new(SSH);
        cmd.args(self.shared_options().map_err(RemoteError::Connect)?)
            .args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-T", "-x", "--"])
            .arg(&self.target)
            .arg(remote_cmd)
            .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(err_file);
        let spawned = cmd.spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(e) => {
                let _ = std::fs::remove_file(&err_path);
                return Err(RemoteError::Connect(format!("Cannot run ssh: {e}")));
            }
        };

        // Feed stdin from another thread so a large upload cannot deadlock
        // against the output pipe.
        let feeder = stdin.map(|data| {
            let mut pipe = child.stdin.take().expect("stdin was piped");
            let data = data.to_vec();
            std::thread::spawn(move || {
                let _ = pipe.write_all(&data);
            })
        });
        let mut stdout = Vec::new();
        let read = child
            .stdout
            .take()
            .expect("stdout was piped")
            .read_to_end(&mut stdout);
        let status = child.wait();
        if let Some(f) = feeder {
            let _ = f.join();
        }
        let stderr = std::fs::read(&err_path).unwrap_or_default();
        let _ = std::fs::remove_file(&err_path);
        let status = status.map_err(|e| RemoteError::Connect(format!("ssh failed: {e}")))?;
        read.map_err(|e| RemoteError::Connect(format!("ssh failed: {e}")))?;

        if status.success() {
            return Ok(stdout);
        }
        let stderr = String::from_utf8_lossy(&stderr).into_owned();
        let detail = stderr
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .last()
            .unwrap_or("")
            .to_string();
        if status.code() == Some(255) || status.code().is_none() {
            let detail = if detail.is_empty() { "connection failed".to_string() } else { detail };
            Err(RemoteError::Connect(format!("Not connected to {}: {detail}", self.label())))
        } else if detail.is_empty() {
            Err(RemoteError::Failed(format!("The command failed on {}", self.label())))
        } else {
            Err(RemoteError::Failed(detail))
        }
    }

    pub fn run_text(&self, script: &str, args: &[&str]) -> Result<String, RemoteError> {
        Ok(String::from_utf8_lossy(&self.run(script, args, None)?).into_owned())
    }

    /// Contents of the file at `self.path`.
    pub fn read(&self) -> Result<Vec<u8>, RemoteError> {
        const SCRIPT: &str = r#"f=$1
[ -f "$f" ] || { echo "No such file: $f" >&2; exit 2; }
s=$(wc -c < "$f") || exit 2
[ "$s" -le "$2" ] || { echo "The file is too large to open over SSH" >&2; exit 3; }
cat < "$f""#;
        self.run(SCRIPT, &[&self.path, &MAX_FILE_BYTES.to_string()], None)
    }

    /// Part of the file at `self.path`; less if the file ends before that.
    pub fn read_range(&self, offset: u64, len: u64) -> Result<Vec<u8>, RemoteError> {
        const SCRIPT: &str = r#"f=$1
[ -f "$f" ] || { echo "No such file: $f" >&2; exit 2; }
[ -r "$f" ] || { echo "Cannot read $f: permission denied" >&2; exit 2; }
tail -c "+$2" < "$f" | head -c "$3""#;
        self.run(SCRIPT, &[&self.path, &offset.saturating_add(1).to_string(), &len.to_string()], None)
    }

    /// Replace the file at `self.path` with `data`.
    ///
    /// The upload goes to a temporary file next to the target and is checked
    /// for length before the target is touched, so a connection that drops
    /// halfway cannot leave a truncated file. The target is then rewritten in
    /// place, which keeps its permissions, owner and links.
    pub fn write(&self, data: &[u8]) -> Result<(), RemoteError> {
        const SCRIPT: &str = r#"f=$1
d=${f%/*}
[ -n "$d" ] || d=/
[ -d "$d" ] || { echo "No such folder: $d" >&2; exit 2; }
[ ! -d "$f" ] || { echo "$f is a folder" >&2; exit 2; }
t="$d/.neopad-save.$$"
size() { wc -c < "$1" | tr -d ' '; }
if ( umask 077; : > "$t" ) 2>/dev/null; then
  cat > "$t" || { rm -f "$t"; echo "Cannot write to $d" >&2; exit 2; }
  [ "$(size "$t")" = "$2" ] || { rm -f "$t"; echo "The upload was cut short; the file was not changed" >&2; exit 4; }
  cat "$t" > "$f" || { rm -f "$t"; echo "Cannot write $f" >&2; exit 2; }
  rm -f "$t"
else
  [ -w "$f" ] || { echo "Cannot write $f: permission denied" >&2; exit 2; }
  cat > "$f" || { echo "Cannot write $f" >&2; exit 2; }
  [ "$(size "$f")" = "$2" ] || { echo "The upload was cut short; $f may be incomplete" >&2; exit 4; }
fi"#;
        self.run(SCRIPT, &[&self.path, &data.len().to_string()], Some(data))
            .map(|_| ())
    }

    /// Modification time (ms) and size of each path, `None` for a path that
    /// is not a file.
    pub fn stat(&self, paths: &[&str]) -> Result<Vec<Option<(f64, u64)>>, RemoteError> {
        const SCRIPT: &str = r#"for f do
  if [ -f "$f" ]; then
    stat -c '%Y %s' -- "$f" 2>/dev/null || stat -f '%m %z' -- "$f" 2>/dev/null || echo '-'
  else
    echo '-'
  fi
done"#;
        let out = self.run_text(SCRIPT, paths)?;
        let mut stats: Vec<Option<(f64, u64)>> = out
            .lines()
            .map(|line| {
                let (mtime, size) = line.trim().split_once(' ')?;
                Some((mtime.parse::<f64>().ok()? * 1000.0, size.parse().ok()?))
            })
            .collect();
        stats.resize(paths.len(), None);
        Ok(stats)
    }

    /// Work out what `self.path` is on the host. An empty path, `~` and
    /// relative paths are taken from the home folder. Returns the absolute
    /// path and whether it is a folder.
    pub fn resolve(&self, raw_path: &str) -> Result<(String, bool), RemoteError> {
        const SCRIPT: &str = r#"p=$1
case $p in
  ''|'~') p=$HOME ;;
  '~/'*) p=$HOME/${p#'~/'} ;;
  /*) ;;
  *) p=$HOME/$p ;;
esac
if [ -d "$p" ]; then
  cd -- "$p" || exit 2
  printf 'd\n%s\n' "$(pwd -P)"
elif [ -f "$p" ]; then
  d=${p%/*}
  [ -n "$d" ] || d=/
  cd -- "$d" || exit 2
  printf 'f\n%s/%s\n' "$(pwd -P)" "${p##*/}"
else
  echo "No such file or folder: $p" >&2
  exit 2
fi"#;
        let out = self.run_text(SCRIPT, &[raw_path])?;
        let mut lines = out.lines();
        let kind = lines.next().unwrap_or("");
        let path = lines.next().unwrap_or("");
        if path.is_empty() || (kind != "d" && kind != "f") {
            return Err(RemoteError::Failed(format!(
                "Unexpected reply from {}",
                self.label()
            )));
        }
        Ok((clean_path(path), kind == "d"))
    }
}

/// Limits how many `ssh` commands run at once. A server allows only a few
/// sessions on one connection (OpenSSH: 10), and the file tree, the change
/// watcher and the user can all ask for something at the same moment.
struct Slot;

const MAX_PARALLEL: usize = 4;
static RUNNING: std::sync::Mutex<usize> = std::sync::Mutex::new(0);
static FREED: std::sync::Condvar = std::sync::Condvar::new();

impl Slot {
    fn take() -> Slot {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        while *running >= MAX_PARALLEL {
            running = FREED.wait(running).unwrap_or_else(|e| e.into_inner());
        }
        *running += 1;
        Slot
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        *RUNNING.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        FREED.notify_one();
    }
}

/// Quote `s` as one word for a POSIX shell.
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub fn parse(url: &str) -> Result<Remote, String> {
    Remote::parse(url).unwrap_or_else(|| Err(format!("Not an ssh:// address: {url}")))
}

/// Run a blocking remote operation off the async runtime's worker threads.
pub async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// Read a file that is either local or an `ssh://` URL.
pub async fn read_any(path: String) -> Result<Vec<u8>, String> {
    if !is_remote(&path) {
        return std::fs::read(&path).map_err(|e| format!("Failed to read {path}: {e}"));
    }
    blocking(move || Ok(parse(&path)?.read()?)).await
}

/// Write a file that is either local or an `ssh://` URL.
pub async fn write_any(path: String, data: Vec<u8>) -> Result<(), String> {
    if !is_remote(&path) {
        return std::fs::write(&path, data).map_err(|e| e.to_string());
    }
    blocking(move || Ok(parse(&path)?.write(&data)?)).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolved {
    /// `ssh://` URL of the file or folder, with its absolute path.
    url: String,
    is_dir: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResult {
    resolved: Option<Resolved>,
    /// Set when the host could not be reached or signed in to without
    /// asking the user something; signing in from the terminal may fix it.
    needs_login: bool,
    error: Option<String>,
}

/// Connect to the host in `url` and look at its path, which may be empty,
/// `~`-relative or relative to the home folder (`ssh://host/~/src`).
#[tauri::command]
pub async fn remote_connect(url: String) -> Result<ConnectResult, String> {
    blocking(move || {
        let remote = parse(&url)?;
        // The path as typed, before cleaning: "/~/x" and "/~" mean home.
        let raw = url
            .strip_prefix("ssh://")
            .and_then(|r| r.find('/').map(|i| &r[i..]))
            .unwrap_or("");
        let raw = raw.strip_prefix("/~").map_or(raw.to_string(), |rest| format!("~{rest}"));
        Ok(match remote.resolve(&raw) {
            Ok((path, is_dir)) => ConnectResult {
                resolved: Some(Resolved { url: remote.url_for(&path), is_dir }),
                needs_login: false,
                error: None,
            },
            Err(e) => ConnectResult {
                resolved: None,
                needs_login: e.is_connect(),
                error: Some(e.to_string()),
            },
        })
    })
    .await
}

/// Whether a connection to the host of `url` is open (after signing in from
/// the terminal panel, for instance).
#[tauri::command]
pub async fn remote_is_connected(url: String) -> Result<bool, String> {
    blocking(move || Ok(parse(&url)?.is_connected())).await
}

fn port_is_free(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// Make a port on the host of `url` reachable on this Mac. Uses the same
/// port number here when it is free (and not a privileged one), otherwise
/// any free port. Returns the local port.
#[tauri::command]
pub async fn remote_forward(url: String, remote_port: u16) -> Result<u16, String> {
    blocking(move || {
        let remote = parse(&url)?;
        if remote_port == 0 {
            return Err("Enter a port number from 1 to 65535".into());
        }
        let local = if remote_port >= 1024 && port_is_free(remote_port) {
            remote_port
        } else {
            std::net::TcpListener::bind(("127.0.0.1", 0))
                .and_then(|l| l.local_addr())
                .map(|a| a.port())
                .map_err(|e| format!("No free port on this Mac: {e}"))?
        };
        remote.forward("forward", local, remote_port)?;
        Ok(local)
    })
    .await
}

/// Stop a forward made by `remote_forward`.
#[tauri::command]
pub async fn remote_unforward(url: String, local_port: u16, remote_port: u16) -> Result<(), String> {
    blocking(move || parse(&url)?.forward("cancel", local_port, remote_port)).await
}

/// Open `http://localhost:<port>` in the default browser.
#[tauri::command]
pub fn open_localhost(port: u16) -> Result<(), String> {
    Command::new("/usr/bin/open")
        .arg(format!("http://localhost:{port}"))
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Cannot open the browser: {e}"))
}

/// Host aliases from `~/.ssh/config`, as suggestions for the connect dialog.
#[tauri::command]
pub fn remote_hosts() -> Vec<String> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let Ok(config) = std::fs::read_to_string(home.join(".ssh").join("config")) else {
        return Vec::new();
    };
    let mut hosts: Vec<String> = Vec::new();
    for line in config.lines() {
        let line = line.trim();
        let Some((key, rest)) = line.split_once(|c: char| c.is_whitespace() || c == '=') else {
            continue;
        };
        if !key.eq_ignore_ascii_case("host") {
            continue;
        }
        for name in rest.split_whitespace() {
            if valid_target(name) && !name.contains('@') && !hosts.iter().any(|h| h == name) {
                hosts.push(name.to_string());
            }
        }
    }
    hosts
}

#[cfg(test)]
mod tests {
    use super::*;

    trait OutputWithStdin {
        fn output_with_stdin(&mut self, input: &[u8]) -> String;
    }

    impl OutputWithStdin for Command {
        fn output_with_stdin(&mut self, input: &[u8]) -> String {
            let mut child = self.stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
            child.stdin.take().unwrap().write_all(input).unwrap();
            let mut out = String::new();
            child.stdout.take().unwrap().read_to_string(&mut out).unwrap();
            let _ = child.wait();
            out
        }
    }

    #[test]
    fn parses_urls() {
        let r = Remote::parse("ssh://me@box.example:2222/srv//www/").unwrap().unwrap();
        assert_eq!(r.target, "me@box.example");
        assert_eq!(r.port, Some(2222));
        assert_eq!(r.path, "/srv/www");
        assert_eq!(r.url_for("/etc/hosts"), "ssh://me@box.example:2222/etc/hosts");

        let r = Remote::parse("ssh://box").unwrap().unwrap();
        assert_eq!((r.target.as_str(), r.port, r.path.as_str()), ("box", None, ""));
        assert_eq!(Remote::parse("ssh://box/").unwrap().unwrap().path, "/");
        assert!(Remote::parse("/local/path").is_none());
    }

    #[test]
    fn rejects_hostile_hosts() {
        for url in [
            "ssh://-oProxyCommand=evil/x",
            "ssh://a b/x",
            "ssh://host;rm/x",
            "ssh:///x",
            "ssh://user@/x",
            "ssh://u@-host/x",
            "ssh://host:0/x",
            "ssh://host:notaport/x",
        ] {
            assert!(Remote::parse(url).unwrap().is_err(), "{url} should be rejected");
        }
    }

    #[test]
    fn quotes_for_the_shell() {
        assert_eq!(quote("plain"), "'plain'");
        assert_eq!(quote("it's"), "'it'\\''s'");
        assert_eq!(quote("$(rm -rf /); `x`"), "'$(rm -rf /); `x`'");
    }

    /// Needs an SSH server: set NEOPAD_TEST_SSH_URL to a scratch folder on
    /// it (`ssh://host/path`), and NEOPAD_SSH_CONFIG if the host needs one.
    #[test]
    #[ignore]
    fn round_trips_against_a_server() {
        let url = std::env::var("NEOPAD_TEST_SSH_URL").expect("NEOPAD_TEST_SSH_URL");
        let root = Remote::parse(&url).unwrap().unwrap();
        let (dir, is_dir) = root.resolve(&root.path).unwrap();
        assert!(is_dir);

        // A name that would break naive quoting.
        let file = root.with_path(&format!("{dir}/it's a $(test) \"file\".txt"));
        let data = "line one\nüñí©ode\n".repeat(5000).into_bytes();
        file.write(&data).unwrap();
        assert_eq!(file.read().unwrap(), data);

        let stats = file.stat(&[&file.path, &format!("{dir}/missing.txt")]).unwrap();
        assert_eq!(stats[0].unwrap().1, data.len() as u64);
        assert!(stats[1].is_none());

        // Rewriting keeps the file's permissions.
        root.run("chmod 640 \"$1\"", &[&file.path], None).unwrap();
        file.write(b"short").unwrap();
        assert_eq!(file.read().unwrap(), b"short");
        let mode = root
            .run_text("ls -l \"$1\" | cut -c1-10", &[&file.path])
            .unwrap();
        assert_eq!(mode.trim(), "-rw-r-----");

        // No temporary files are left behind.
        let leftovers = root.run_text("ls -A \"$1\" | grep -c neopad-save || true", &[&dir]).unwrap();
        assert_eq!(leftovers.trim(), "0");

        assert!(matches!(
            root.with_path(&format!("{dir}/nope/x.txt")).write(b"x"),
            Err(RemoteError::Failed(_))
        ));
        root.run("rm -f \"$1\"", &[&file.path], None).unwrap();

        let bad = Remote { target: "neopad-no-such-host.invalid".into(), port: None, path: "/".into() };
        assert!(bad.read().unwrap_err().is_connect());
        assert!(!bad.is_connected());

        // The commands above left the shared connection up.
        assert!(root.is_connected());

        // The terminal panel's shell starts in the folder asked for.
        let (program, args) = root.with_path(&dir).shell_command().unwrap();
        let out = Command::new(&program)
            .args(args.iter().filter(|a| *a != "-t"))
            .stdin(Stdio::piped())
            .output_with_stdin(b"pwd -P; exit\n");
        assert_eq!(out.trim(), dir);

        // A port forward: a listener stands in for a server on the host.
        let server = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let remote_port = server.local_addr().unwrap().port();
        let echo = std::thread::spawn(move || {
            let (mut conn, _) = server.accept().unwrap();
            conn.write_all(b"hello from the host").unwrap();
        });
        // The "remote" port is taken on this Mac (same machine), so another is picked.
        let local = tauri::async_runtime::block_on(remote_forward(url.clone(), remote_port)).unwrap();
        assert_ne!(local, remote_port);
        let mut reply = String::new();
        std::net::TcpStream::connect(("127.0.0.1", local))
            .unwrap()
            .read_to_string(&mut reply)
            .unwrap();
        assert_eq!(reply, "hello from the host");
        echo.join().unwrap();
        tauri::async_runtime::block_on(remote_unforward(url.clone(), local, remote_port)).unwrap();
        assert!(port_is_free(local));
        assert!(tauri::async_runtime::block_on(remote_forward(url.clone(), 0)).is_err());
        assert!(bad.forward("forward", 1, 1).is_err());

        // NEOPAD_TEST_SSH_LOCKED: a host that will not let a batch client in
        // (its key has a passphrase). That must read as "sign-in needed".
        if let Ok(locked) = std::env::var("NEOPAD_TEST_SSH_LOCKED") {
            let locked = Remote::parse(&locked).unwrap().unwrap();
            assert!(!locked.is_connected());
            assert!(locked.resolve("").unwrap_err().is_connect());
        }
    }
}
