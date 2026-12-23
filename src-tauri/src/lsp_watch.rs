//! Tells a language server which files changed on disk, whoever changed them:
//! git, Replace in Files, the file tree, a build, another app. Servers read
//! files that are not open in the editor themselves, and most of them rely on
//! being told when to read them again.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;

/// Changes come in bursts (a branch switch); wait for this much quiet…
const QUIET: Duration = Duration::from_millis(150);
/// …but not for longer than this in all.
const LONGEST: Duration = Duration::from_secs(1);
/// Beyond this many files a new one can no longer be told from a changed one.
const MAX_KNOWN: usize = 100_000;

/// As the protocol numbers them.
const CREATED: u8 = 1;
const CHANGED: u8 = 2;
const DELETED: u8 = 3;

#[derive(Serialize, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct FileChange {
    pub path: String,
    #[serde(rename = "type")]
    pub kind: u8,
}

enum Seen {
    Path(PathBuf),
    /// Events were lost: compare everything.
    Everything,
}

/// Folders whose files no server needs to hear about: Git's own, installed
/// packages, and build output (which cargo and others mark with a tag file).
fn skipped(dir: &Path) -> bool {
    dir.file_name().is_some_and(|n| n == ".git" || n == "node_modules" || n == "__pycache__") || dir.join("CACHEDIR.TAG").exists()
}

/// Add the files under `dir`, without following links to folders.
fn list(dir: &Path, into: &mut BTreeSet<PathBuf>) {
    let mut left = vec![dir.to_path_buf()];
    while let Some(dir) = left.pop() {
        if skipped(&dir) {
            continue;
        }
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            if into.len() >= MAX_KNOWN {
                return;
            }
            match entry.file_type() {
                Ok(t) if t.is_dir() => left.push(entry.path()),
                Ok(_) => {
                    into.insert(entry.path());
                }
                Err(_) => {}
            }
        }
    }
}

fn under(known: &BTreeSet<PathBuf>, path: &Path) -> Vec<PathBuf> {
    // Paths are ordered part by part, so what is in a folder follows it.
    known.range(path.to_path_buf()..).take_while(|p| p.starts_with(path)).cloned().collect()
}

/// What happened at `path`, as far as the disk can tell now.
fn compare(root: &Path, path: &Path, known: &mut BTreeSet<PathBuf>, out: &mut Vec<(PathBuf, u8)>) {
    if !path.starts_with(root) || path.ancestors().skip(1).take_while(|a| a.starts_with(root)).any(skipped) {
        return;
    }
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => {
            // A folder that was moved here says nothing about its files.
            let mut now = BTreeSet::new();
            list(path, &mut now);
            let full = now.len() >= MAX_KNOWN;
            for gone in under(known, path) {
                if !full && !now.contains(&gone) {
                    known.remove(&gone);
                    out.push((gone, DELETED));
                }
            }
            for new in now {
                if known.insert(new.clone()) {
                    out.push((new, CREATED));
                }
            }
        }
        Ok(_) => {
            let kind = if known.insert(path.to_path_buf()) { CREATED } else { CHANGED };
            out.push((path.to_path_buf(), kind));
        }
        Err(_) => {
            for gone in under(known, path) {
                known.remove(&gone);
                out.push((gone, DELETED));
            }
        }
    }
}

fn follow(root: PathBuf, shown: PathBuf, events: Receiver<Seen>, tell: impl Fn(Vec<FileChange>)) {
    let mut known = BTreeSet::new();
    list(&root, &mut known);
    // Ends when the watcher, which holds the other end, is dropped.
    while let Ok(first) = events.recv() {
        let started = Instant::now();
        let mut paths = BTreeSet::new();
        let mut add = |seen| match seen {
            Seen::Path(p) => paths.insert(p),
            Seen::Everything => paths.insert(root.clone()),
        };
        add(first);
        while started.elapsed() < LONGEST {
            match events.recv_timeout(QUIET) {
                Ok(seen) => add(seen),
                Err(_) => break,
            };
        }
        let mut out = Vec::new();
        for path in paths {
            compare(&root, &path, &mut known, &mut out);
        }
        let mut changes: Vec<FileChange> = out
            .into_iter()
            .filter_map(|(path, kind)| {
                // Under the name the folder was opened by, not the real one.
                let path = shown.join(path.strip_prefix(&root).ok()?);
                Some(FileChange { path: path.to_str()?.to_string(), kind })
            })
            .collect();
        changes.sort();
        changes.dedup();
        if !changes.is_empty() {
            tell(changes);
        }
    }
}

/// Watch the folder until the result is dropped. `None` if that is not
/// possible (the server then only misses out on changes from outside).
pub fn watch(root: &str, tell: impl Fn(Vec<FileChange>) + Send + 'static) -> Option<RecommendedWatcher> {
    let real = std::fs::canonicalize(root).ok()?;
    let (tx, rx) = channel();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        if event.need_rescan() {
            let _ = tx.send(Seen::Everything);
        } else if !matches!(event.kind, EventKind::Access(_)) {
            for path in event.paths {
                // Git writes these all the time.
                if !path.components().any(|c| c.as_os_str() == ".git") {
                    let _ = tx.send(Seen::Path(path));
                }
            }
        }
    })
    .ok()?;
    watcher.watch(&real, RecursiveMode::Recursive).ok()?;
    let shown = PathBuf::from(root);
    std::thread::spawn(move || follow(real, shown, rx, tell));
    Some(watcher)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reports_what_happens_in_the_folder() {
        let base = std::env::temp_dir().join(format!("neopad-watch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("project");
        for dir in ["src/old", ".git", "target"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(root.join("target/CACHEDIR.TAG"), "").unwrap();
        for file in ["src/a.rs", "src/b.rs", "src/old/c.rs", "src/old/d.rs"] {
            fs::write(root.join(file), "1").unwrap();
        }
        // Let the events for all that pass before watching.
        std::thread::sleep(Duration::from_millis(500));
        let (tx, rx) = channel();
        let shown = root.to_str().unwrap().to_string();
        let watcher = watch(&shown, move |c| {
            let _ = tx.send(c);
        })
        .unwrap();
        std::thread::sleep(Duration::from_millis(500));
        // Anything late from the setup.
        while rx.try_recv().is_ok() {}

        // Everything until it has been quiet for a while.
        let next = || {
            let mut all = Vec::new();
            let mut wait = Duration::from_secs(10);
            while let Ok(c) = rx.recv_timeout(wait) {
                all.extend(c);
                wait = Duration::from_millis(700);
            }
            all.sort();
            all.dedup();
            all.into_iter().map(|c| (c.path.strip_prefix(&shown).unwrap().to_string(), c.kind)).collect::<Vec<_>>()
        };
        let want = |list: &[(&str, u8)]| list.iter().map(|(p, k)| (p.to_string(), *k)).collect::<Vec<_>>();

        fs::write(root.join("src/a.rs"), "2").unwrap();
        fs::write(root.join("src/new.rs"), "2").unwrap();
        fs::remove_file(root.join("src/b.rs")).unwrap();
        fs::write(root.join(".git/index"), "2").unwrap();
        fs::write(root.join("target/out.rs"), "2").unwrap();
        assert_eq!(next(), want(&[("/src/a.rs", CHANGED), ("/src/b.rs", DELETED), ("/src/new.rs", CREATED)]));

        fs::rename(root.join("src/old"), root.join("src/young")).unwrap();
        assert_eq!(
            next(),
            want(&[("/src/old/c.rs", DELETED), ("/src/old/d.rs", DELETED), ("/src/young/c.rs", CREATED), ("/src/young/d.rs", CREATED)])
        );

        drop(watcher);
        fs::write(root.join("src/a.rs"), "3").unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(1)).is_err());
        let _ = fs::remove_dir_all(&base);
    }
}
