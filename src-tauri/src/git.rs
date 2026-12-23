//! Git awareness: which files in the open folder are modified, the current
//! branch, and a file's content at the last commit (for the change markers
//! in the editor and the diff view); the history of the repository or a
//! file, and who last changed each line. The commands that change a
//! repository are together under "Actions". Works on remote (`ssh://`) folders by running the host's git.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

use serde::Serialize;

use crate::remote::{self, Remote};

/// A file at the last commit larger than this gets no change markers.
const MAX_HEAD_FILE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    /// Absolute path (or `ssh://` URL). Ends in `/` for an untracked folder.
    path: String,
    /// `M` modified, `A` added, `D` deleted, `R` renamed, `U` untracked, `C` conflict.
    status: char,
    /// Has changes that the next commit will include.
    staged: bool,
    /// Has changes that the next commit will not include.
    unstaged: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    /// Branch name, or a short description when no branch is checked out.
    branch: String,
    /// Changes whenever HEAD moves (commit, checkout, pull).
    head: String,
    /// The branch this one pushes to and pulls from, e.g. `origin/main`.
    upstream: Option<String>,
    /// Commits here that the upstream does not have, and the reverse (as of
    /// the last fetch).
    ahead: u32,
    behind: u32,
    files: Vec<FileStatus>,
}

/// Where the local git is, if there is one. `/usr/bin/git` on a Mac without
/// the developer tools is a stub that pops up an install dialog, so it is
/// only used when the tools are known to be there.
fn local_git() -> Option<&'static Path> {
    static GIT: OnceLock<Option<PathBuf>> = OnceLock::new();
    GIT.get_or_init(|| {
        for candidate in [
            "/opt/homebrew/bin/git",
            "/usr/local/bin/git",
            "/Library/Developer/CommandLineTools/usr/bin/git",
            "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
        ] {
            if Path::new(candidate).is_file() {
                return Some(PathBuf::from(candidate));
            }
        }
        let tools = Command::new("/usr/bin/xcode-select")
            .arg("-p")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        tools.then(|| PathBuf::from("/usr/bin/git"))
    })
    .as_deref()
}

/// Whether `dir` or a folder above it has a `.git` (folder, or file in a worktree).
fn in_repo(dir: &Path) -> bool {
    dir.ancestors().any(|d| d.join(".git").exists())
}

fn run_git(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = Command::new(local_git()?)
        .arg("-C")
        .arg(dir)
        // Never wait on a prompt, never take the optional locks a background
        // status would otherwise fight a real git command over.
        .args(["--no-optional-locks", "-c", "core.quotePath=false"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

/// Parse `git status --porcelain=v1 -z -b`. `to_path` turns a path relative
/// to the top of the work tree into the form the frontend uses.
fn parse_status(out: &[u8], head: &str, to_path: impl Fn(&str) -> String) -> GitStatus {
    let mut branch = String::new();
    let (mut upstream, mut ahead, mut behind) = (None, 0, 0);
    let mut files = Vec::new();
    let mut fields = out.split(|&b| b == 0).filter(|f| !f.is_empty());
    while let Some(field) = fields.next() {
        let text = String::from_utf8_lossy(field);
        if let Some(header) = text.strip_prefix("## ") {
            branch = if let Some(name) = header.strip_prefix("No commits yet on ") {
                name.to_string()
            } else if header.starts_with("HEAD (no branch)") {
                format!("detached at {}", head.get(..7).unwrap_or(head))
            } else {
                // "main...origin/main [ahead 1, behind 2]"
                let (name, rest) = header.split_once("...").unwrap_or((header.as_ref(), ""));
                let (up, counts) = rest.split_once(" [").unwrap_or((rest, ""));
                if !up.is_empty() && !counts.starts_with("gone") {
                    upstream = Some(up.to_string());
                    for part in counts.trim_end_matches(']').split(", ") {
                        if let Some(n) = part.strip_prefix("ahead ") {
                            ahead = n.parse().unwrap_or(0);
                        } else if let Some(n) = part.strip_prefix("behind ") {
                            behind = n.parse().unwrap_or(0);
                        }
                    }
                }
                name.to_string()
            };
            continue;
        }
        if text.len() < 4 {
            continue;
        }
        let (x, y) = (text.as_bytes()[0] as char, text.as_bytes()[1] as char);
        let path = &text[3..];
        let status = match (x, y) {
            ('?', '?') => 'U',
            ('!', '!') => continue,
            ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D') => 'C',
            ('R', _) | ('C', _) => {
                // A rename or copy is followed by the path it came from.
                fields.next();
                'R'
            }
            ('A', _) => 'A',
            ('D', _) | (_, 'D') => 'D',
            _ => 'M',
        };
        files.push(FileStatus {
            path: to_path(path),
            status,
            staged: status != 'C' && x != ' ' && x != '?',
            unstaged: status == 'C' || y != ' ',
        });
    }
    GitStatus { branch, head: head.to_string(), upstream, ahead, behind, files }
}

fn local_status(root: &str) -> Option<GitStatus> {
    let dir = Path::new(root);
    if !in_repo(dir) {
        return None;
    }
    let top = String::from_utf8(run_git(dir, &["rev-parse", "--show-toplevel"])?).ok()?;
    let top = top.trim_end_matches('\n').to_string();
    // No commits yet: there is no HEAD to name.
    let head = run_git(dir, &["rev-parse", "HEAD"])
        .map(|o| String::from_utf8_lossy(&o).trim().to_string())
        .unwrap_or_default();
    let out = run_git(dir, &["status", "--porcelain=v1", "-z", "-b"])?;
    Some(parse_status(&out, &head, |rel| format!("{top}/{rel}")))
}

fn remote_status(r: &Remote) -> Result<Option<GitStatus>, String> {
    // Prints: top-level NUL head NUL status…; nothing when not a work tree.
    const SCRIPT: &str = r#"cd -- "$1" 2>/dev/null || exit 0
command -v git >/dev/null 2>&1 || exit 0
top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
head=$(git rev-parse HEAD 2>/dev/null)
printf '%s\0%s\0' "$top" "$head"
GIT_TERMINAL_PROMPT=0 git --no-optional-locks -c core.quotePath=false status --porcelain=v1 -z -b 2>/dev/null
exit 0"#;
    let out = r.run(SCRIPT, &[&r.path], None)?;
    let mut parts = out.splitn(3, |&b| b == 0);
    let (Some(top), Some(head), Some(status)) = (parts.next(), parts.next(), parts.next()) else {
        return Ok(None);
    };
    let top = String::from_utf8_lossy(top).into_owned();
    let head = String::from_utf8_lossy(head).into_owned();
    Ok(Some(parse_status(status, &head, |rel| {
        r.url_for(&format!("{top}/{rel}"))
    })))
}

/// The state of the work tree containing `root`, or `None` if it is not in
/// one (or there is no git).
#[tauri::command]
pub async fn git_status(root: String) -> Result<Option<GitStatus>, String> {
    remote::blocking(move || {
        if remote::is_remote(&root) {
            remote_status(&remote::parse(&root)?)
        } else {
            Ok(local_status(&root))
        }
    })
    .await
}

fn split_path(path: &str) -> Option<(&str, &str)> {
    let (dir, name) = path.rsplit_once('/')?;
    (!name.is_empty()).then_some((if dir.is_empty() { "/" } else { dir }, name))
}

fn head_text(bytes: Vec<u8>) -> Option<String> {
    if bytes.len() > MAX_HEAD_FILE_BYTES {
        return None;
    }
    // Only compare text with text: a file in another encoding would show
    // every line as changed.
    String::from_utf8(bytes).ok()
}

/// The content of `path` at the last commit, or `None` if it has none (new
/// file, not in a repository, binary, too large).
#[tauri::command]
pub async fn git_head_file(path: String) -> Result<Option<String>, String> {
    remote::blocking(move || {
        if remote::is_remote(&path) {
            let r = remote::parse(&path)?;
            let Some((dir, name)) = split_path(&r.path) else {
                return Ok(None);
            };
            // Exit status 3 = "no such thing at HEAD", told apart from a
            // failed connection by the marker byte in front.
            const SCRIPT: &str = r#"cd -- "$1" 2>/dev/null || { printf N; exit 0; }
command -v git >/dev/null 2>&1 || { printf N; exit 0; }
git cat-file -e "HEAD:./$2" 2>/dev/null || { printf N; exit 0; }
printf Y
git show "HEAD:./$2" 2>/dev/null"#;
            let out = r.run(SCRIPT, &[dir, name], None)?;
            return Ok(match out.split_first() {
                Some((b'Y', rest)) => head_text(rest.to_vec()),
                _ => None,
            });
        }
        let Some((dir, name)) = split_path(&path) else {
            return Ok(None);
        };
        let dir = Path::new(dir);
        if !in_repo(dir) {
            return Ok(None);
        }
        Ok(run_git(dir, &["show", &format!("HEAD:./{name}")]).and_then(head_text))
    })
    .await
}

// ── Actions ─────────────────────────────────────────────────────────────────
//
// The only things here that change a repository, each a fixed git command
// started by an explicit click: stage, unstage, discard, commit, switch
// branch, new branch.

/// Longest any one git command may take (a push or pull of a large change).
const GIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

/// The message git gave, without the noise around it.
fn git_error(output: &str) -> String {
    let lines: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && *l != "Aborting" && !l.starts_with("hint:"))
        .collect();
    if lines.is_empty() {
        return "Git could not do that".into();
    }
    lines
        .join(" ")
        .trim_start_matches("error: ")
        .trim_start_matches("fatal: ")
        .to_string()
}

/// Run git in `root` (a local folder or `ssh://` URL), giving its output or
/// its error message.
fn git_in(root: &str, args: &[&str]) -> Result<String, String> {
    if remote::is_remote(root) {
        let r = remote::parse(root)?;
        // Exit status and output come back together, so git's own message
        // survives whatever else the connection prints.
        const SCRIPT: &str = r#"cd -- "$1" 2>/dev/null || { printf '1\nNo such folder'; exit 0; }
shift
out=$(GIT_TERMINAL_PROMPT=0 git -c core.quotePath=false "$@" 2>&1)
printf '%s\n%s' "$?" "$out""#;
        let mut all = vec![r.path.as_str()];
        all.extend_from_slice(args);
        let out = r.run(SCRIPT, &all, None)?;
        let out = String::from_utf8_lossy(&out);
        let (code, text) = out.split_once('\n').unwrap_or((out.as_ref(), ""));
        return if code == "0" { Ok(text.to_string()) } else { Err(git_error(text)) };
    }
    let git = local_git().ok_or("Git is not installed on this Mac")?;
    let child = Command::new(git)
        .arg("-C")
        .arg(root)
        .args(["-c", "core.quotePath=false"])
        .args(args)
        // Nothing here can answer a question: a server wanting a password
        // must fail with its message rather than wait for ever.
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Cannot run git: {e}"))?;
    // A network that has gone quiet must not hold the Git view up for ever.
    let pid = child.id();
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let timed_out = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = timed_out.clone();
    std::thread::spawn(move || {
        if done_rx.recv_timeout(GIT_TIMEOUT).is_err() {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = Command::new("/bin/kill").arg(pid.to_string()).status();
        }
    });
    let out = child.wait_with_output();
    let _ = done_tx.send(());
    let out = out.map_err(|e| format!("Cannot run git: {e}"))?;
    if timed_out.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("Git did not finish in time; check the network connection".into());
    }
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        let mut text = String::from_utf8_lossy(&out.stderr).into_owned();
        if text.trim().is_empty() {
            text = String::from_utf8_lossy(&out.stdout).into_owned();
        }
        Err(git_error(&text))
    }
}

/// Paths as git wants them: on the machine itself, never an `ssh://` URL.
fn git_paths(paths: &[String]) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Err("No files given".into());
    }
    paths
        .iter()
        .map(|p| {
            let p = if remote::is_remote(p) { remote::parse(p)?.path } else { p.clone() };
            Ok(p.trim_end_matches('/').to_string())
        })
        .collect()
}

fn with_paths<'a>(args: &[&'a str], paths: &'a [String]) -> Vec<&'a str> {
    let mut all = args.to_vec();
    all.push("--");
    all.extend(paths.iter().map(String::as_str));
    all
}

fn branch_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    let bad = name.is_empty()
        || name.starts_with('-')
        || name.chars().any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c))
        || name.contains("..");
    if bad {
        return Err("That is not a usable branch name".into());
    }
    Ok(name)
}

/// Include these files' changes in the next commit.
#[tauri::command]
pub async fn git_stage(root: String, paths: Vec<String>) -> Result<(), String> {
    remote::blocking(move || {
        let paths = git_paths(&paths)?;
        git_in(&root, &with_paths(&["add", "-A"], &paths)).map(|_| ())
    })
    .await
}

/// Take these files' changes back out of the next commit (the files
/// themselves are not touched).
#[tauri::command]
pub async fn git_unstage(root: String, paths: Vec<String>) -> Result<(), String> {
    remote::blocking(move || {
        let paths = git_paths(&paths)?;
        // Before the first commit there is no HEAD to reset to.
        let args: &[&str] = if git_in(&root, &["rev-parse", "--verify", "-q", "HEAD"]).is_ok() {
            &["reset", "-q", "HEAD"]
        } else {
            &["rm", "-r", "-q", "--cached"]
        };
        git_in(&root, &with_paths(args, &paths)).map(|_| ())
    })
    .await
}

/// Throw away the changes to these tracked files: back to the last commit.
/// Cannot be undone; the frontend asks first.
#[tauri::command]
pub async fn git_discard(root: String, paths: Vec<String>) -> Result<(), String> {
    remote::blocking(move || {
        let paths = git_paths(&paths)?;
        git_in(&root, &with_paths(&["checkout", "-q", "HEAD"], &paths)).map(|_| ())
    })
    .await
}

/// Commit what is staged; with `all`, stage every change first.
#[tauri::command]
pub async fn git_commit(root: String, message: String, all: bool) -> Result<(), String> {
    remote::blocking(move || {
        let message = message.trim();
        if message.is_empty() {
            return Err("Enter a commit message".into());
        }
        if all {
            git_in(&root, &["add", "-A"])?;
        }
        git_in(&root, &["commit", "-q", "-m", message]).map(|_| ())
    })
    .await
}

/// Local branch names.
#[tauri::command]
pub async fn git_branches(root: String) -> Result<Vec<String>, String> {
    remote::blocking(move || {
        let out = git_in(&root, &["for-each-ref", "--format=%(refname:short)", "refs/heads"])?;
        Ok(out.lines().map(str::to_string).filter(|l| !l.is_empty()).collect())
    })
    .await
}

/// Switch to a branch, or with `create` make it first. Git refuses if that
/// would overwrite uncommitted changes.
#[tauri::command]
pub async fn git_switch(root: String, branch: String, create: bool) -> Result<(), String> {
    remote::blocking(move || {
        let name = branch_name(&branch)?;
        if create {
            git_in(&root, &["checkout", "-q", "-b", name]).map(|_| ())
        } else {
            // Only ever a local branch: never a file of the same name.
            git_in(&root, &["rev-parse", "--verify", "-q", &format!("refs/heads/{name}")])
                .map_err(|_| format!("There is no branch called {name}"))?;
            git_in(&root, &["checkout", "-q", name, "--"]).map(|_| ())
        }
    })
    .await
}

/// `fetch`: learn what the server has. `pull`: bring the branch up to date,
/// only when that needs no merge. `push`: send commits, setting where the
/// branch pushes to the first time.
#[tauri::command]
pub async fn git_sync(root: String, action: String) -> Result<(), String> {
    remote::blocking(move || {
        match action.as_str() {
            "fetch" => git_in(&root, &["fetch", "--prune", "--quiet"]),
            "pull" => git_in(&root, &["pull", "--ff-only", "--quiet"]).map_err(|e| {
                if e.contains("fast-forward") || e.contains("divergent") {
                    "This branch and the server's have both moved on, so they need merging. Do that in the terminal (git pull)".into()
                } else {
                    e
                }
            }),
            "push" => {
                if git_in(&root, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_ok() {
                    git_in(&root, &["push", "--quiet"])
                } else {
                    // First push of this branch: say where it goes.
                    let branch = git_in(&root, &["symbolic-ref", "--short", "-q", "HEAD"])
                        .map_err(|_| "No branch is checked out, so there is nothing to push".to_string())?;
                    let remotes = git_in(&root, &["remote"])?;
                    let remotes: Vec<&str> = remotes.lines().filter(|l| !l.is_empty()).collect();
                    let to = match remotes.as_slice() {
                        [] => return Err("This repository has no remote to push to".into()),
                        [only] => *only,
                        many if many.contains(&"origin") => "origin",
                        _ => return Err("This repository has several remotes; push from the terminal to choose one".into()),
                    };
                    git_in(&root, &["push", "--quiet", "-u", to, branch.trim()])
                }
            }
            _ => Err("Unknown action".into()),
        }
        .map(|_| ())
    })
    .await
}

/// Put uncommitted changes aside (`pop` false) or bring the most recent
/// ones back (`pop` true).
#[tauri::command]
pub async fn git_stash(root: String, pop: bool) -> Result<(), String> {
    remote::blocking(move || {
        let args: &[&str] = if pop {
            &["stash", "pop", "--quiet"]
        } else {
            &["stash", "push", "--include-untracked", "--quiet"]
        };
        git_in(&root, args).map(|_| ())
    })
    .await
}

/// How many sets of changes are put aside.
#[tauri::command]
pub async fn git_stash_count(root: String) -> Result<usize, String> {
    remote::blocking(move || Ok(git_in(&root, &["stash", "list"])?.lines().count())).await
}

// ── History ─────────────────────────────────────────────────────────────────

/// Separate commits and their fields in git's output. Not NUL: a remote
/// shell drops those when it captures output.
const RECORD: char = '\u{1e}';
const FIELD: char = '\u{1f}';

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    hash: String,
    author: String,
    /// Seconds since 1970.
    time: i64,
    /// Branches and tags pointing here, e.g. `HEAD -> main, tag: v1`.
    refs: String,
    subject: String,
    /// In a file's history, what the file was called then, from the top of
    /// the repository.
    path: Option<String>,
    /// And before that commit, if it was renamed there.
    old_path: Option<String>,
    status: Option<char>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    path: String,
    old_path: Option<String>,
    status: char,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetails {
    message: String,
    files: Vec<CommitFile>,
}

/// Undo git's quoting of an unusual file name (`"a\tb"`).
fn unquote(name: &str) -> String {
    let Some(inner) = name.strip_prefix('"').and_then(|n| n.strip_suffix('"')) else {
        return name.to_string();
    };
    let mut out: Vec<u8> = Vec::new();
    let mut bytes = inner.bytes().peekable();
    while let Some(b) = bytes.next() {
        if b != b'\\' {
            out.push(b);
            continue;
        }
        match bytes.next() {
            Some(b't') => out.push(b'\t'),
            Some(b'n') => out.push(b'\n'),
            Some(b'r') => out.push(b'\r'),
            Some(d @ b'0'..=b'7') => {
                let mut n = u32::from(d - b'0');
                for _ in 0..2 {
                    if let Some(d) = bytes.next_if(|b| (b'0'..=b'7').contains(b)) {
                        n = n * 8 + u32::from(d - b'0');
                    }
                }
                out.push(n as u8);
            }
            Some(other) => out.push(other),
            None => {}
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Lines of `--name-status`: `M\tpath`, `R096\told\tnew`.
fn name_status(text: &str) -> Vec<CommitFile> {
    text.lines()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let status = parts.next()?.chars().next().filter(char::is_ascii_uppercase)?;
            let first = unquote(parts.next()?);
            Some(match parts.next() {
                Some(second) => CommitFile {
                    path: unquote(second),
                    // A copy's source is still there; only a rename moved it.
                    old_path: Some(first),
                    status,
                },
                None => CommitFile { path: first, old_path: None, status },
            })
        })
        .collect()
}

fn parse_log(out: &str) -> Vec<Commit> {
    out.split(RECORD)
        .filter_map(|record| {
            let (head, rest) = record.split_once('\n').unwrap_or((record, ""));
            let mut f = head.splitn(5, FIELD);
            let (hash, author, time, refs, subject) = (f.next()?, f.next()?, f.next()?, f.next()?, f.next()?);
            let file = name_status(rest).into_iter().next();
            let status = file.as_ref().map(|f| f.status);
            let (path, old_path) = file.map_or((None, None), |f| (Some(f.path), f.old_path));
            Some(Commit {
                hash: hash.to_string(),
                author: author.to_string(),
                time: time.parse().ok()?,
                refs: refs.to_string(),
                subject: subject.to_string(),
                path,
                old_path,
                status,
            })
        })
        .collect()
}

fn check_hash(hash: &str) -> Result<&str, String> {
    if (7..=64).contains(&hash.len()) && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(hash)
    } else {
        Err("That is not a commit".into())
    }
}

/// Folder and name of a file as git is asked about it, plus the folder in
/// the form `git_in` takes.
fn file_in_repo(path: &str) -> Result<(String, String), String> {
    let bad = || "That is not a file".to_string();
    if remote::is_remote(path) {
        let r = remote::parse(path)?;
        let (dir, name) = split_path(&r.path).ok_or_else(bad)?;
        Ok((r.url_for(dir), name.to_string()))
    } else {
        let (dir, name) = split_path(path).ok_or_else(bad)?;
        Ok((dir.to_string(), name.to_string()))
    }
}

/// Commits, newest first: of the repository containing `root`, or of one
/// file (followed through renames).
#[tauri::command]
pub async fn git_log(root: String, file: Option<String>, skip: u32, limit: u32) -> Result<Vec<Commit>, String> {
    remote::blocking(move || {
        let format = "--format=%x1e%H%x1f%an%x1f%at%x1f%D%x1f%s";
        let (skip, limit) = (format!("--skip={skip}"), format!("--max-count={}", limit.min(500)));
        let mut args = vec!["log", "--no-color", "--no-show-signature", format, &skip, &limit];
        let out = match &file {
            Some(file) => {
                let (dir, name) = file_in_repo(file)?;
                let name = format!("./{name}");
                args.extend(["--follow", "--name-status", "--", &name]);
                git_in(&dir, &args)
            }
            None => git_in(&root, &args),
        };
        match out {
            Ok(text) => Ok(parse_log(&text)),
            // A repository without commits has an empty history, not an error.
            Err(e) if e.contains("does not have any commits yet") => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    })
    .await
}

/// The full message of a commit and the files it changed. A merge is
/// compared with the branch it was merged into.
#[tauri::command]
pub async fn git_commit_details(root: String, hash: String) -> Result<CommitDetails, String> {
    remote::blocking(move || {
        let args = ["show", "--no-color", "--no-show-signature", "--format=%B%x1e", "--name-status", "-M", "-m", "--first-parent", check_hash(&hash)?, "--"];
        let out = git_in(&root, &args)?;
        let (message, files) = out.split_once(RECORD).unwrap_or((out.as_str(), ""));
        Ok(CommitDetails { message: message.trim().to_string(), files: name_status(files) })
    })
    .await
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileAt {
    /// Whether the commit has the file at all.
    exists: bool,
    /// Its text, unless it is binary or too large to show.
    text: Option<String>,
}

/// A file (`path` from the top of the repository) as of a commit, or with
/// `parent` as of the commit before it.
#[tauri::command]
pub async fn git_file_at(root: String, hash: String, parent: bool, path: String) -> Result<FileAt, String> {
    remote::blocking(move || {
        let spec = format!("{}{}:{path}", check_hash(&hash)?, if parent { "^1" } else { "" });
        let bytes = if remote::is_remote(&root) {
            let r = remote::parse(&root)?;
            const SCRIPT: &str = r#"cd -- "$1" 2>/dev/null || { printf N; exit 0; }
git cat-file -e "$2" 2>/dev/null || { printf N; exit 0; }
printf Y
git cat-file blob "$2" 2>/dev/null"#;
            let out = r.run(SCRIPT, &[&r.path, &spec], None)?;
            match out.split_first() {
                Some((b'Y', rest)) => Some(rest.to_vec()),
                _ => None,
            }
        } else {
            run_git(Path::new(&root), &["cat-file", "blob", &spec])
        };
        Ok(FileAt {
            exists: bytes.is_some(),
            text: bytes.and_then(head_text).filter(|t| !t.contains('\0')),
        })
    })
    .await
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BlameCommit {
    hash: String,
    author: String,
    time: i64,
    subject: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Blame {
    commits: Vec<BlameCommit>,
    /// For each line, an index into `commits`, or -1 if it is not committed.
    lines: Vec<i32>,
}

/// Parse `git blame --porcelain`.
fn parse_blame(out: &str) -> Blame {
    let mut blame = Blame { commits: Vec::new(), lines: Vec::new() };
    let mut index: std::collections::HashMap<String, i32> = std::collections::HashMap::new();
    let mut current = -1;
    let mut lines = out.lines();
    while let Some(line) = lines.next() {
        if line.starts_with('\t') {
            blame.lines.push(current);
            continue;
        }
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        if key.len() >= 40 && key.bytes().all(|b| b.is_ascii_hexdigit()) {
            current = if key.bytes().all(|b| b == b'0') {
                -1
            } else {
                *index.entry(key.to_string()).or_insert_with(|| {
                    blame.commits.push(BlameCommit {
                        hash: key.to_string(),
                        author: String::new(),
                        time: 0,
                        subject: String::new(),
                    });
                    blame.commits.len() as i32 - 1
                })
            };
            continue;
        }
        let Some(commit) = usize::try_from(current).ok().and_then(|i| blame.commits.get_mut(i)) else {
            continue;
        };
        match key {
            "author" => commit.author = value.to_string(),
            "author-time" => commit.time = value.parse().unwrap_or(0),
            "summary" => commit.subject = value.to_string(),
            _ => {}
        }
    }
    blame
}

/// Who last changed each line of `path`, whose text is now `text` (which may
/// not be saved yet). `None` if the file is not in a repository.
#[tauri::command]
pub async fn git_blame(path: String, text: String, encoding: String, bom: bool) -> Result<Option<Blame>, String> {
    remote::blocking(move || {
        // Git compares bytes: they have to be those the file is saved as.
        let text = crate::encoding::encode_text(&text, &encoding, bom)?;
        let out = if remote::is_remote(&path) {
            let r = remote::parse(&path)?;
            let Some((dir, name)) = split_path(&r.path) else { return Ok(None) };
            const SCRIPT: &str = r#"cd -- "$1" 2>/dev/null || { cat >/dev/null; exit 0; }
git cat-file -e "HEAD:./$2" 2>/dev/null || { cat >/dev/null; exit 0; }
git --no-optional-locks blame --porcelain --contents - -- "./$2" 2>/dev/null
exit 0"#;
            r.run(SCRIPT, &[dir, name], Some(&text))?
        } else {
            let Some((dir, name)) = split_path(&path) else { return Ok(None) };
            let dir = Path::new(dir);
            let Some(git) = local_git().filter(|_| in_repo(dir)) else { return Ok(None) };
            let mut child = Command::new(git)
                .arg("-C")
                .arg(dir)
                .args(["--no-optional-locks", "blame", "--porcelain", "--contents", "-", "--"])
                .arg(format!("./{name}"))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("Cannot run git: {e}"))?;
            let mut pipe = child.stdin.take().expect("stdin was piped");
            let feeder = std::thread::spawn(move || {
                let _ = std::io::Write::write_all(&mut pipe, &text);
            });
            let out = child.wait_with_output().map_err(|e| format!("Cannot run git: {e}"))?;
            let _ = feeder.join();
            // A new file has no history; nor does one outside the repository.
            if !out.status.success() {
                return Ok(None);
            }
            out.stdout
        };
        if out.is_empty() {
            return Ok(None);
        }
        Ok(Some(parse_blame(&String::from_utf8_lossy(&out))))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_status() {
        let out = b"## main...origin/main [ahead 1]\0 M src/a.rs\0M  b.txt\0?? new dir/\0A  added.txt\0R  new name.txt\0old name.txt\0 D gone.txt\0UU clash.txt\0!! ignored.log\0MM both.txt\0";
        let s = parse_status(out, "0123456789abcdef", |p| format!("/repo/{p}"));
        assert_eq!(s.branch, "main");
        let got: Vec<(&str, char)> = s.files.iter().map(|f| (f.path.as_str(), f.status)).collect();
        assert_eq!(
            got,
            [
                ("/repo/src/a.rs", 'M'),
                ("/repo/b.txt", 'M'),
                ("/repo/new dir/", 'U'),
                ("/repo/added.txt", 'A'),
                ("/repo/new name.txt", 'R'),
                ("/repo/gone.txt", 'D'),
                ("/repo/clash.txt", 'C'),
                ("/repo/both.txt", 'M'),
            ]
        );
        let flags: Vec<(bool, bool)> = s.files.iter().map(|f| (f.staged, f.unstaged)).collect();
        assert_eq!(
            flags,
            [
                (false, true),  // " M"
                (true, false),  // "M "
                (false, true),  // "??"
                (true, false),  // "A "
                (true, false),  // "R "
                (false, true),  // " D"
                (false, true),  // "UU"
                (true, true),   // "MM"
            ]
        );
        assert_eq!((s.upstream.as_deref(), s.ahead, s.behind), (Some("origin/main"), 1, 0));
        let s = parse_status(b"## topic/x...up/topic/x [ahead 3, behind 12]\0", "h", |p| p.into());
        assert_eq!((s.branch.as_str(), s.upstream.as_deref(), s.ahead, s.behind), ("topic/x", Some("up/topic/x"), 3, 12));
        let s = parse_status(b"## main...origin/main\0", "h", |p| p.into());
        assert_eq!((s.upstream.as_deref(), s.ahead, s.behind), (Some("origin/main"), 0, 0));
        let s = parse_status(b"## main...origin/main [gone]\0", "h", |p| p.into());
        assert_eq!((s.branch.as_str(), s.upstream), ("main", None));
        assert_eq!(parse_status(b"## main\0", "h", |p| p.into()).upstream, None);
        assert_eq!(parse_status(b"## HEAD (no branch)\0", "0123456789", |p| p.into()).branch, "detached at 0123456");
        assert_eq!(parse_status(b"## No commits yet on trunk\0", "", |p| p.into()).branch, "trunk");
    }

    #[test]
    fn reads_a_real_repository() {
        let Some(git) = local_git() else {
            return; // no git on this machine
        };
        let dir = std::env::temp_dir().join(format!("neopad-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let dir = std::fs::canonicalize(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        let rt = |f| tauri::async_runtime::block_on(f);
        assert_eq!(rt(git_status(root.clone())).unwrap(), None);

        let g = |args: &[&str]| {
            let ok = Command::new(git)
                .arg("-C")
                .arg(&dir)
                .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .unwrap()
                .status
                .success();
            assert!(ok, "git {args:?}");
        };
        g(&["init", "-q", "-b", "trunk"]);
        std::fs::write(dir.join("sub/a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("b.txt"), "bee\n").unwrap();
        g(&["add", "."]);
        g(&["commit", "-q", "-m", "first"]);

        std::fs::write(dir.join("sub/a.txt"), "one\n2\n").unwrap();
        std::fs::write(dir.join("sub/new.txt"), "n\n").unwrap();
        // Asked about a subfolder; paths still come back absolute.
        let s = rt(git_status(format!("{root}/sub"))).unwrap().unwrap();
        assert_eq!(s.branch, "trunk");
        assert_eq!(s.head.len(), 40);
        let got: Vec<(String, char)> = s.files.into_iter().map(|f| (f.path, f.status)).collect();
        assert_eq!(got, [(format!("{root}/sub/a.txt"), 'M'), (format!("{root}/sub/new.txt"), 'U')]);

        let head = |p: &str| tauri::async_runtime::block_on(git_head_file(format!("{root}/{p}"))).unwrap();
        assert_eq!(head("sub/a.txt").as_deref(), Some("one\ntwo\n"));
        assert_eq!(head("sub/new.txt"), None);
        assert_eq!(head("nope/x.txt"), None);

        actions(&root, &root);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn wait<F: std::future::Future>(f: F) -> F::Output {
        tauri::async_runtime::block_on(f)
    }

    /// Stage, unstage, discard, commit and branches, in a repository at
    /// `root` (as the frontend names it) that has `sub/a.txt` modified and
    /// `sub/new.txt` untracked. `top` is how status reports the same place.
    /// Git compares bytes, so a file has to be blamed in its own encoding.
    #[test]
    fn blames_files_that_are_not_utf8() {
        let base = std::env::temp_dir().join(format!("neopad-blame-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let root = base.to_str().unwrap();
        let text = "plain\ncaf\u{e9}\n";
        let files = [("legacy.txt", "windows-1252", false), ("bom.txt", "UTF-8", true), ("wide.txt", "UTF-16LE", true)];
        for (name, encoding, bom) in files {
            std::fs::write(base.join(name), crate::encoding::encode_text(text, encoding, bom).unwrap()).unwrap();
        }
        git_in(root, &["init", "-q"]).unwrap();
        git_in(root, &["add", "."]).unwrap();
        git_in(root, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "one"]).unwrap();
        for (name, encoding, bom) in files {
            let blame = |text: &str| wait(git_blame(format!("{root}/{name}"), text.into(), encoding.into(), bom)).unwrap().unwrap();
            assert!(blame(text).lines[..2].iter().all(|&l| l >= 0), "{name}");
            let edited = blame("plain\nth\u{e9}\n");
            assert!(edited.lines[0] >= 0 && edited.lines[1] < 0, "{name}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    fn actions(root: &str, top: &str) {
        let state = || -> Vec<(String, char, bool, bool)> {
            wait(git_status(root.to_string()))
                .unwrap()
                .unwrap()
                .files
                .into_iter()
                .map(|f| (f.path[top.len()..].to_string(), f.status, f.staged, f.unstaged))
                .collect()
        };
        let a = format!("{top}/sub/a.txt");
        let new = format!("{top}/sub/new.txt");
        let r = || root.to_string();
        // Identity for the commits, in the repository's own config.
        git_in(root, &["config", "user.name", "t"]).unwrap();
        git_in(root, &["config", "user.email", "t@example.invalid"]).unwrap();
        git_in(root, &["config", "commit.gpgsign", "false"]).unwrap();

        wait(git_stage(r(), vec![a.clone(), new.clone()])).unwrap();
        assert_eq!(state(), [("/sub/a.txt".into(), 'M', true, false), ("/sub/new.txt".into(), 'A', true, false)]);
        wait(git_unstage(r(), vec![new.clone()])).unwrap();
        assert_eq!(state()[1], ("/sub/new.txt".into(), 'U', false, true));

        // Commit what is staged: a.txt only.
        assert!(wait(git_commit(r(), "  ".into(), false)).is_err());
        wait(git_commit(r(), "second: it's a.txt".into(), false)).unwrap();
        assert_eq!(state(), [("/sub/new.txt".into(), 'U', false, true)]);
        assert!(wait(git_commit(r(), "nothing staged".into(), false)).is_err());

        // A new branch, a commit of everything there, and back.
        assert_eq!(wait(git_branches(r())).unwrap(), ["trunk"]);
        wait(git_switch(r(), "feature/x".into(), true)).unwrap();
        wait(git_commit(r(), "third".into(), true)).unwrap();
        assert!(state().is_empty());
        assert_eq!(wait(git_branches(r())).unwrap(), ["feature/x", "trunk"]);
        wait(git_switch(r(), "trunk".into(), false)).unwrap();
        assert_eq!(wait(git_status(r())).unwrap().unwrap().branch, "trunk");
        assert!(state().is_empty()); // new.txt belongs to the other branch
        for bad in ["-b", "no such", "nope", "a..b", ""] {
            assert!(wait(git_switch(r(), bad.into(), false)).is_err(), "{bad:?}");
        }
        assert!(wait(git_switch(r(), "trunk".into(), true)).unwrap_err().contains("already exists"));

        // Discard puts a changed and a deleted file back.
        let b = format!("{top}/b.txt");
        wait(git_stage(r(), vec![b.clone()])).unwrap(); // nothing to stage is not an error
        let before = wait(git_head_file(a.clone())).unwrap().unwrap();
        assert_eq!(before, "one\n2\n");
        // (Written through git so the same code runs over SSH.)
        git_in(root, &["rm", "-q", "--", "b.txt"]).unwrap();
        assert_eq!(state(), [("/b.txt".into(), 'D', true, false)]);
        wait(git_discard(r(), vec![b.clone()])).unwrap();
        assert!(state().is_empty());
        assert!(wait(git_discard(r(), vec![format!("{top}/no-such-file")])).is_err());
        assert!(wait(git_stage(r(), vec![])).is_err());

        // Stash: changes (and a new file) go away and come back.
        assert_eq!(wait(git_stash_count(r())).unwrap(), 0);
        git_in(root, &["rm", "-q", "--", "b.txt"]).unwrap();
        wait(git_stash(r(), false)).unwrap();
        assert!(state().is_empty());
        assert_eq!(wait(git_stash_count(r())).unwrap(), 1);
        assert!(wait(git_stash(r(), false)).is_ok()); // nothing to put aside is not an error
        wait(git_stash(r(), true)).unwrap();
        assert_eq!(state().len(), 1);
        assert_eq!(wait(git_stash_count(r())).unwrap(), 0);
        assert!(wait(git_stash(r(), true)).is_err()); // nothing to bring back
        wait(git_discard(r(), vec![b.clone()])).unwrap();

        history(root, top);

        // Push, fetch and pull, against a bare repository standing in for a server.
        let status = || wait(git_status(r())).unwrap().unwrap();
        assert!(wait(git_sync(r(), "push".into())).unwrap_err().contains("no remote"));
        let server = git_in(root, &["rev-parse", "--show-toplevel"]).unwrap().trim().to_string() + "-server.git";
        let clone = server.replace("-server.git", "-clone");
        let run = |args: &[&str]| git_in(root, args).unwrap();
        run(&["init", "-q", "--bare", "-b", "trunk", &server]);
        run(&["remote", "add", "origin", &server]);
        assert_eq!(status().upstream, None);
        wait(git_sync(r(), "push".into())).unwrap(); // first push sets the upstream
        assert_eq!((status().upstream.as_deref(), status().ahead), (Some("origin/trunk"), 0));
        run(&["commit", "-q", "--allow-empty", "-m", "local one"]);
        assert_eq!(status().ahead, 1);
        wait(git_sync(r(), "push".into())).unwrap();
        assert_eq!(status().ahead, 0);
        // Someone else pushes a commit.
        run(&["clone", "-q", &server, &clone]);
        git_in(&clone_root(root, &clone), &["-c", "user.name=o", "-c", "user.email=o@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "theirs"]).unwrap();
        git_in(&clone_root(root, &clone), &["push", "-q"]).unwrap();
        assert_eq!(status().behind, 0); // not known until fetched
        wait(git_sync(r(), "fetch".into())).unwrap();
        assert_eq!(status().behind, 1);
        wait(git_sync(r(), "pull".into())).unwrap();
        assert_eq!((status().ahead, status().behind), (0, 0));
        // Both sides moved: pull refuses rather than merge.
        git_in(&clone_root(root, &clone), &["-c", "user.name=o", "-c", "user.email=o@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "theirs 2"]).unwrap();
        git_in(&clone_root(root, &clone), &["push", "-q"]).unwrap();
        run(&["commit", "-q", "--allow-empty", "-m", "local two"]);
        wait(git_sync(r(), "fetch".into())).unwrap();
        assert_eq!((status().ahead, status().behind), (1, 1));
        assert!(wait(git_sync(r(), "pull".into())).unwrap_err().contains("need merging"));
        assert!(wait(git_sync(r(), "push".into())).is_err()); // rejected: behind
        assert!(wait(git_sync(r(), "rebase".into())).is_err());
        run(&["remote", "remove", "origin"]);
        let _ = git_in(root, &["--exec-path"]); // (keeps `run` used on every path)
        cleanup(root, &[&server, &clone]);
    }

    /// Log, commit details, old versions and blame, on the repository
    /// `actions` has made. Leaves it as it was.
    fn history(root: &str, top: &str) {
        let r = || root.to_string();
        let run = |args: &[&str]| git_in(root, args).unwrap();
        let subjects = |file: Option<String>, skip, limit| -> Vec<String> {
            wait(git_log(r(), file, skip, limit)).unwrap().into_iter().map(|c| c.subject).collect()
        };
        assert_eq!(subjects(None, 0, 10), ["second: it's a.txt", "first"]);
        assert_eq!(subjects(None, 1, 10), ["first"]);
        assert_eq!(subjects(None, 0, 1), ["second: it's a.txt"]);

        // A rename, on a branch of its own.
        run(&["checkout", "-q", "-b", "history"]);
        run(&["mv", "sub/a.txt", "sub/\u{e9}t\u{e9} \"q\".txt"]);
        run(&["commit", "-q", "-m", "rename\n\nbody line"]);
        let renamed = format!("{top}/sub/\u{e9}t\u{e9} \"q\".txt");
        let log = wait(git_log(r(), Some(renamed.clone()), 0, 10)).unwrap();
        let got: Vec<_> = log.iter().map(|c| (c.subject.as_str(), c.status.unwrap(), c.path.as_deref().unwrap(), c.old_path.as_deref())).collect();
        let new_name = "sub/\u{e9}t\u{e9} \"q\".txt";
        assert_eq!(got, [
            ("rename", 'R', new_name, Some("sub/a.txt")),
            ("second: it's a.txt", 'M', "sub/a.txt", None),
            ("first", 'A', "sub/a.txt", None),
        ]);
        assert!(log[0].refs.contains("history"));
        assert_eq!(log[0].author, "t");
        assert!(log[0].time > 1_600_000_000);
        let details = wait(git_commit_details(r(), log[0].hash.clone())).unwrap();
        assert_eq!(details.message, "rename\n\nbody line");
        assert_eq!(details.files, [CommitFile { path: new_name.into(), old_path: Some("sub/a.txt".into()), status: 'R' }]);
        // The first commit has no parent to compare with.
        let first = wait(git_commit_details(r(), log[2].hash.clone())).unwrap();
        assert!(first.files.iter().all(|f| f.status == 'A') && first.files.len() >= 2);
        assert!(wait(git_commit_details(r(), "--output=/tmp/x".into())).is_err());
        assert!(wait(git_commit_details(r(), "HEAD".into())).is_err());

        let at = |i: usize, parent: bool, path: &str| wait(git_file_at(r(), log[i].hash.clone(), parent, path.into())).unwrap();
        let text = |t: &str| FileAt { exists: true, text: Some(t.into()) };
        let none = FileAt { exists: false, text: None };
        assert_eq!(at(0, false, new_name), text("one\n2\n"));
        assert_eq!(at(0, true, "sub/a.txt"), text("one\n2\n"));
        assert_eq!(at(1, true, "sub/a.txt"), text("one\ntwo\n"));
        assert_eq!(at(2, false, "sub/a.txt"), text("one\ntwo\n"));
        assert_eq!(at(2, true, "sub/a.txt"), none);
        assert_eq!(at(0, false, "sub/a.txt"), none);

        // Blame of text that has not been saved: a line added in the middle.
        let blame = wait(git_blame(renamed.clone(), "one\nadded\n2\n".into(), "UTF-8".into(), false)).unwrap().unwrap();
        let by_line: Vec<Option<&str>> = blame.lines.iter().map(|&i| usize::try_from(i).ok().map(|i| blame.commits[i].subject.as_str())).collect();
        assert_eq!(by_line, [Some("first"), None, Some("second: it's a.txt")]);
        assert!(blame.commits.iter().all(|c| c.author == "t" && c.time > 0));
        // More text than a pipe holds, both ways.
        let long = "x\n".repeat(200_000);
        assert_eq!(wait(git_blame(renamed, long, "UTF-8".into(), false)).unwrap().unwrap().lines.len(), 200_000);
        assert!(wait(git_blame(format!("{top}/not-there.txt"), "x\n".into(), "UTF-8".into(), false)).unwrap().is_none());

        // A merge shows what it brought in.
        run(&["checkout", "-q", "trunk"]);
        run(&["commit", "-q", "--allow-empty", "-m", "aside"]);
        run(&["merge", "-q", "--no-ff", "-m", "merged", "history"]);
        let merge = wait(git_log(r(), None, 0, 1)).unwrap().remove(0);
        assert_eq!(merge.subject, "merged");
        assert_eq!(wait(git_commit_details(r(), merge.hash)).unwrap().files.len(), 1);
        run(&["reset", "-q", "--hard", "HEAD~2"]);
        run(&["branch", "-q", "-D", "history"]);
        assert_eq!(subjects(None, 0, 10).len(), 2);
    }

    #[test]
    fn unquotes_names() {
        assert_eq!(unquote("plain name"), "plain name");
        assert_eq!(unquote(r#""a\tb \"q\" \\ \303\251""#), "a\tb \"q\" \\ \u{e9}");
    }

    /// `path` on the same machine as `root`, in the form `git_in` takes.
    fn clone_root(root: &str, path: &str) -> String {
        if remote::is_remote(root) {
            remote::parse(root).unwrap().url_for(path)
        } else {
            path.to_string()
        }
    }

    fn cleanup(_root: &str, paths: &[&str]) {
        // Local and "remote" tests both run on this machine.
        for p in paths {
            let _ = std::fs::remove_dir_all(p);
        }
    }

    /// Needs an SSH server reaching this machine; see remote.rs (run with
    /// `--include-ignored --test-threads=1`).
    #[test]
    #[ignore]
    fn reads_a_repository_over_ssh() {
        let (Ok(url), Some(git)) = (std::env::var("NEOPAD_TEST_SSH_URL"), local_git()) else {
            return;
        };
        let base = remote::parse(&url).unwrap();
        let dir = PathBuf::from(format!("{}/git over ssh", base.path));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let g = |args: &[&str]| {
            let ok = Command::new(git)
                .arg("-C")
                .arg(&dir)
                .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .unwrap()
                .status
                .success();
            assert!(ok, "git {args:?}");
        };
        let root = format!("{url}/git over ssh");
        let status = |root: String| tauri::async_runtime::block_on(git_status(root)).unwrap();
        g(&["init", "-q", "-b", "trunk"]);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("it's.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("sub/a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("b.txt"), "bee\n").unwrap();
        g(&["add", "."]);
        g(&["commit", "-q", "-m", "first"]);
        std::fs::write(dir.join("it's.txt"), "one\n2\n").unwrap();
        std::fs::write(dir.join("new.txt"), "n\n").unwrap();

        let s = status(root.clone()).unwrap();
        assert_eq!(s.branch, "trunk");
        assert_eq!(s.head.len(), 40);
        let top = std::fs::canonicalize(&dir).unwrap();
        let top = base.url_for(&top.to_string_lossy());
        let got: Vec<(String, char)> = s.files.into_iter().map(|f| (f.path, f.status)).collect();
        assert_eq!(got, [(format!("{top}/it's.txt"), 'M'), (format!("{top}/new.txt"), 'U')]);

        let head = |p: &str| tauri::async_runtime::block_on(git_head_file(format!("{root}/{p}"))).unwrap();
        assert_eq!(head("it's.txt").as_deref(), Some("one\ntwo\n"));
        assert_eq!(head("new.txt"), None);
        assert_eq!(head("no/such.txt"), None);

        // The same actions as the local test, run on the host.
        std::fs::remove_file(dir.join("new.txt")).unwrap();
        g(&["checkout", "-q", "HEAD", "--", "it's.txt"]);
        std::fs::write(dir.join("sub/a.txt"), "one\n2\n").unwrap();
        std::fs::write(dir.join("sub/new.txt"), "n\n").unwrap();
        actions(&root, &top);
        let _ = std::fs::remove_dir_all(&dir);
        // A folder that is not a repository, and a host that is not there.
        assert_eq!(status(format!("{url}/sub")), None);
        assert!(tauri::async_runtime::block_on(git_status("ssh://no-such-host.invalid/x".into())).is_err());
    }
}
