//! Folder ("project") support: listing a directory for the file tree, the
//! flat file list behind Go to File, and search across files.
//!
//! The recursive walks honour `.gitignore` (and friends) via the `ignore`
//! crate, so `node_modules`, `target` and the like stay out of Go to File and
//! search results. The file tree itself shows everything except `.git`.

use std::fs;
use std::io::Read;
use std::path::Path;

use ignore::WalkBuilder;
use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_fs::FsExt;

use crate::remote::{self, Remote};

/// Go to File stops collecting paths here.
const MAX_LISTED_FILES: usize = 50_000;
/// Search stops after this many matching lines…
const MAX_MATCHES: usize = 2_000;
/// …and reports at most this many per file.
const MAX_MATCHES_PER_FILE: usize = 200;
/// Files larger than this are not searched.
const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// Matched lines are cut to roughly this many characters around the match.
const PREVIEW_CHARS: usize = 200;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    name: String,
    path: String,
    is_dir: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileList {
    /// Paths relative to the root, `/`-separated.
    files: Vec<String>,
    truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    line: usize,
    /// 1-based UTF-16 columns of the match in the full line, as Monaco counts.
    start_column: usize,
    end_column: usize,
    preview: String,
    /// Character range of the match inside `preview`.
    preview_start: usize,
    preview_end: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMatches {
    path: String,
    rel: String,
    matches: Vec<SearchMatch>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResults {
    files: Vec<FileMatches>,
    match_count: usize,
    truncated: bool,
}

fn walker(root: &Path) -> ignore::Walk {
    WalkBuilder::new(root)
        .hidden(false)
        .filter_entry(|e| e.file_name() != ".git")
        .sort_by_file_path(|a, b| a.cmp(b))
        .build()
}

fn rel_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .into_owned()
}

/// Open a folder as the project: checks it is a directory and lets the fs
/// plugin write inside it. Returns the canonical path.
#[tauri::command]
pub async fn project_open(app: AppHandle, path: String) -> Result<String, String> {
    if remote::is_remote(&path) {
        // A folder on another machine: check it is there and reachable.
        return remote::blocking(move || {
            let r = remote::parse(&path)?;
            let (abs, is_dir) = r.resolve(&r.path)?;
            if !is_dir {
                return Err(format!("{abs} is not a folder"));
            }
            Ok(r.url_for(&abs))
        })
        .await;
    }
    let root = fs::canonicalize(&path).map_err(|e| format!("Cannot open {path}: {e}"))?;
    if !root.is_dir() {
        return Err(format!("{path} is not a folder"));
    }
    let _ = app.fs_scope().allow_directory(&root, true);
    Ok(root.to_string_lossy().into_owned())
}

fn sort_entries(entries: &mut [DirEntry]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

fn remote_read_dir(r: &Remote) -> Result<Vec<DirEntry>, String> {
    // `ls -p` marks folders with a trailing slash; `-L` makes that apply to
    // links to folders too.
    const SCRIPT: &str = r#"d=$1
[ -d "$d" ] || { echo "No such folder: $d" >&2; exit 2; }
cd -- "$d" 2>/dev/null || { echo "Cannot open $d: permission denied" >&2; exit 2; }
LC_ALL=C ls -1ApL 2>/dev/null
exit 0"#;
    let out = r.run_text(SCRIPT, &[&r.path])?;
    let mut entries: Vec<DirEntry> = out
        .lines()
        .filter_map(|line| {
            let (name, is_dir) = match line.strip_suffix('/') {
                Some(name) => (name, true),
                None => (line, false),
            };
            if name.is_empty() || name == ".git" || name == ".DS_Store" || name.contains('/') {
                return None;
            }
            Some(DirEntry {
                name: name.to_string(),
                path: r.url_for(&format!("{}/{}", r.path, name)),
                is_dir,
            })
        })
        .collect();
    sort_entries(&mut entries);
    Ok(entries)
}

fn remote_list_files(r: &Remote) -> Result<FileList, String> {
    // In a git work tree, git knows what is ignored; elsewhere skip the
    // usual heavy folders.
    const SCRIPT: &str = r#"cd -- "$1" 2>/dev/null || { echo "Cannot open $1" >&2; exit 2; }
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  # Tracked files that are gone, and links to folders, are not files to open.
  git -c core.quotePath=false ls-files -co --exclude-standard 2>/dev/null |
    while IFS= read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done | head -n "$2"
else
  find . -type f ! -path '*/.git/*' ! -path '*/node_modules/*' ! -path '*/target/*' 2>/dev/null | head -n "$2"
fi
exit 0"#;
    let limit = (MAX_LISTED_FILES + 1).to_string();
    let out = r.run_text(SCRIPT, &[&r.path, &limit])?;
    let mut files: Vec<String> = out
        .lines()
        .map(|l| l.strip_prefix("./").unwrap_or(l).to_string())
        .filter(|l| !l.is_empty())
        .collect();
    let truncated = files.len() > MAX_LISTED_FILES;
    files.truncate(MAX_LISTED_FILES);
    files.sort();
    Ok(FileList { files, truncated })
}

/// Search a remote folder with the host's own `grep` (or `git grep` in a
/// work tree, which honours `.gitignore`). `re` is the same pattern compiled
/// locally, used to find where in each reported line the match is.
fn remote_search(
    r: &Remote,
    query: &str,
    case_sensitive: bool,
    is_regex: bool,
    re: Option<&regex::Regex>,
) -> Result<SearchResults, String> {
    // Output of both commands: path NUL line-number (":" or NUL) text.
    const SCRIPT: &str = r#"cd -- "$1" 2>/dev/null || { echo "Cannot open $1" >&2; exit 2; }
q=$2; mode=$3; icase=$4; cap=$5
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  set -- git -c core.quotePath=false grep -nIz --untracked "$mode"
  [ -z "$icase" ] || set -- "$@" -i
  "$@" -e "$q" -- . 2>/dev/null | head -c "$cap"
else
  set -- grep -rnI --null "$mode" --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=target
  [ -z "$icase" ] || set -- "$@" -i
  LC_ALL=C "$@" -e "$q" . 2>/dev/null | head -c "$cap"
fi
exit 0"#;
    const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
    let out = r.run(
        SCRIPT,
        &[
            &r.path,
            query,
            if is_regex { "-E" } else { "-F" },
            if case_sensitive { "" } else { "i" },
            &MAX_OUTPUT_BYTES.to_string(),
        ],
        None,
    )?;

    let mut files: Vec<FileMatches> = Vec::new();
    let mut match_count = 0;
    let mut truncated = out.len() >= MAX_OUTPUT_BYTES;
    for record in out.split(|&b| b == b'\n') {
        let Some(nul) = record.iter().position(|&b| b == 0) else {
            continue;
        };
        let rel = String::from_utf8_lossy(&record[..nul]);
        let rel = rel.strip_prefix("./").unwrap_or(&rel).to_string();
        let rest = &record[nul + 1..];
        let digits = rest.iter().take_while(|b| b.is_ascii_digit()).count();
        if digits == 0 || digits >= rest.len() {
            continue;
        }
        let Ok(number) = String::from_utf8_lossy(&rest[..digits]).parse::<usize>() else {
            continue;
        };
        let Ok(line) = std::str::from_utf8(&rest[digits + 1..]) else {
            continue;
        };
        let line = line.strip_suffix('\r').unwrap_or(line);
        // grep and this app's regex engine can disagree on a pattern; then
        // the line is still listed, just without a highlighted range.
        let (start, end) = re
            .and_then(|re| re.find_iter(line).find(|m| !m.is_empty()))
            .map_or((0, 0), |m| (m.start(), m.end()));

        if files.last().map_or(true, |f| f.rel != rel) {
            files.push(FileMatches {
                path: r.url_for(&format!("{}/{}", r.path, rel)),
                rel,
                matches: Vec::new(),
            });
        }
        let file = files.last_mut().expect("just pushed");
        if file.matches.len() >= MAX_MATCHES_PER_FILE {
            continue;
        }
        file.matches.push(line_match(line, number, start, end));
        match_count += 1;
        if match_count >= MAX_MATCHES {
            truncated = true;
            break;
        }
    }
    Ok(SearchResults { files, match_count, truncated })
}

// ── Replace in Files ────────────────────────────────────────────────────────

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceOutcome {
    /// Files that were rewritten.
    files: usize,
    replacements: usize,
    /// Files left alone, with the reason.
    skipped: Vec<SkippedFile>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SkippedFile {
    path: String,
    reason: String,
}

/// `text` with every match of `re` replaced, line by line as the search
/// matches, and how many were replaced. In regex mode `$1` and `${name}` in
/// the replacement stand for capture groups; otherwise it is literal.
fn replace_in_text(text: &str, re: &regex::Regex, with: &str, expand: bool) -> (String, usize) {
    let mut out = String::with_capacity(text.len());
    let mut count = 0;
    for piece in text.split_inclusive('\n') {
        // Line endings are never part of a match, so they survive as they are.
        let line = piece.strip_suffix('\n').unwrap_or(piece);
        let line = line.strip_suffix('\r').unwrap_or(line);
        let mut last = 0;
        for caps in re.captures_iter(line) {
            let m = caps.get(0).expect("group 0 always exists");
            if m.is_empty() {
                continue;
            }
            out.push_str(&line[last..m.start()]);
            if expand {
                caps.expand(with, &mut out);
            } else {
                out.push_str(with);
            }
            last = m.end();
            count += 1;
        }
        out.push_str(&line[last..]);
        out.push_str(&piece[line.len()..]);
    }
    (out, count)
}

/// Replace every match of `query` in the given files (the files a search
/// just listed, under `root`). Each file keeps its encoding and line
/// endings; a file that cannot be read as text, or written, is skipped and
/// reported rather than stopping the rest.
#[tauri::command]
pub async fn project_replace(
    root: String,
    paths: Vec<String>,
    query: String,
    replacement: String,
    case_sensitive: bool,
    regex: bool,
) -> Result<ReplaceOutcome, String> {
    if query.is_empty() {
        return Err("Nothing to search for".into());
    }
    let pattern = if regex { query.clone() } else { regex::escape(&query) };
    let re = regex::RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|e| format!("Invalid regular expression: {e}"))?;
    let prefix = format!("{}/", root.trim_end_matches('/'));

    let mut outcome = ReplaceOutcome { files: 0, replacements: 0, skipped: Vec::new() };
    for path in paths {
        let mut skip = |reason: String| outcome.skipped.push(SkippedFile { path: path.clone(), reason });
        if !path.starts_with(&prefix) || path.split('/').any(|part| part == "..") {
            skip("not inside the open folder".into());
            continue;
        }
        let bytes = match remote::read_any(path.clone()).await {
            Ok(bytes) => bytes,
            Err(e) => {
                skip(e);
                continue;
            }
        };
        if bytes.len() as u64 > MAX_SEARCH_FILE_BYTES {
            skip("too large".into());
            continue;
        }
        // The search never lists binary files; make sure one is never rewritten.
        if bytes.iter().take(8192).any(|&b| b == 0) {
            skip("not a text file".into());
            continue;
        }
        let (text, encoding, bom) = match crate::encoding::decode_bytes(&bytes) {
            Ok(decoded) => decoded,
            Err(e) => {
                skip(e);
                continue;
            }
        };
        let (changed, count) = replace_in_text(&text, &re, &replacement, regex);
        if count == 0 || changed == text {
            continue;
        }
        let written = match crate::encoding::encode_text(&changed, &encoding, bom) {
            Ok(data) => remote::write_any(path.clone(), data).await,
            Err(e) => Err(e),
        };
        match written {
            Ok(()) => {
                outcome.files += 1;
                outcome.replacements += count;
            }
            Err(e) => skip(e),
        }
    }
    Ok(outcome)
}

// ── File management from the tree ───────────────────────────────────────────

fn check_name(path: &str) -> Result<(), String> {
    let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    if name.is_empty() || name == "." || name == ".." || name.contains('\0') {
        return Err("That is not a usable name".into());
    }
    Ok(())
}

/// Create an empty file or a folder. Never replaces something that exists.
#[tauri::command]
pub async fn project_create(path: String, is_dir: bool) -> Result<(), String> {
    check_name(&path)?;
    remote::blocking(move || {
        if remote::is_remote(&path) {
            let r = remote::parse(&path)?;
            const SCRIPT: &str = r#"p=$1
[ ! -e "$p" ] && [ ! -L "$p" ] || { echo "${p##*/} already exists" >&2; exit 2; }
if [ "$2" = d ]; then mkdir -- "$p"; else ( set -C; : > "$p" ); fi 2>/dev/null ||
  { echo "Cannot create ${p##*/}: permission denied or no such folder" >&2; exit 2; }"#;
            r.run(SCRIPT, &[&r.path, if is_dir { "d" } else { "f" }], None)?;
            return Ok(());
        }
        let target = Path::new(&path);
        let name = target.file_name().unwrap_or_default().to_string_lossy();
        if target.symlink_metadata().is_ok() {
            return Err(format!("{name} already exists"));
        }
        if is_dir {
            fs::create_dir(target).map_err(|e| format!("Cannot create {name}: {e}"))
        } else {
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)
                .map(|_| ())
                .map_err(|e| format!("Cannot create {name}: {e}"))
        }
    })
    .await
}

/// Rename or move a file or folder. Never replaces something that exists.
#[tauri::command]
pub async fn project_rename(from: String, to: String) -> Result<(), String> {
    check_name(&to)?;
    remote::blocking(move || {
        if remote::is_remote(&from) || remote::is_remote(&to) {
            let (a, b) = (remote::parse(&from)?, remote::parse(&to)?);
            if a.base() != b.base() {
                return Err("Cannot move between machines".into());
            }
            const SCRIPT: &str = r#"[ -e "$1" ] || [ -L "$1" ] || { echo "${1##*/} no longer exists" >&2; exit 2; }
[ ! -e "$2" ] && [ ! -L "$2" ] || { echo "${2##*/} already exists" >&2; exit 2; }
mv -- "$1" "$2" 2>/dev/null || { echo "Cannot rename ${1##*/}: permission denied" >&2; exit 2; }"#;
            a.run(SCRIPT, &[&a.path, &b.path], None)?;
            return Ok(());
        }
        let (src, dst) = (Path::new(&from), Path::new(&to));
        let name = dst.file_name().unwrap_or_default().to_string_lossy();
        // On a case-insensitive disk "a.txt" → "A.txt" finds itself; allow that.
        let same_file = fs::canonicalize(src).ok().is_some_and(|s| fs::canonicalize(dst).ok() == Some(s));
        if dst.symlink_metadata().is_ok() && !same_file {
            return Err(format!("{name} already exists"));
        }
        fs::rename(src, dst).map_err(|e| format!("Cannot rename to {name}: {e}"))
    })
    .await
}

#[cfg(target_os = "macos")]
fn move_to_trash(path: &Path) -> Result<(), String> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, None)
        .map_err(|e| e.localizedDescription().to_string())
}

/// Delete a file or folder inside the open folder `root`. A local one goes
/// to the Trash; on a remote machine there is no Trash, so it is removed for
/// good (the frontend says so before asking).
#[tauri::command]
pub async fn project_delete(root: String, path: String) -> Result<(), String> {
    remote::blocking(move || {
        // Only ever something strictly inside the open folder.
        let inside = path
            .strip_prefix(root.trim_end_matches('/'))
            .is_some_and(|rest| rest.starts_with('/') && rest.len() > 1);
        if !inside || path.split('/').any(|part| part == "..") {
            return Err("That is not inside the open folder".into());
        }
        if remote::is_remote(&path) {
            let r = remote::parse(&path)?;
            const SCRIPT: &str = r#"[ -e "$1" ] || [ -L "$1" ] || exit 0
rm -rf -- "$1" 2>/dev/null
[ ! -e "$1" ] && [ ! -L "$1" ] || { echo "Cannot delete ${1##*/}: permission denied" >&2; exit 2; }"#;
            r.run(SCRIPT, &[&r.path], None)?;
            return Ok(());
        }
        move_to_trash(Path::new(&path))
    })
    .await
}

/// Show a local file or folder in Finder.
#[tauri::command]
pub fn project_reveal(path: String) -> Result<(), String> {
    if remote::is_remote(&path) || !Path::new(&path).is_absolute() {
        return Err("Only files on this Mac can be shown in Finder".into());
    }
    std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg("--")
        .arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Cannot open Finder: {e}"))
}

/// The entries of one directory, folders first, for the file tree.
#[tauri::command]
pub async fn project_read_dir(path: String) -> Result<Vec<DirEntry>, String> {
    if remote::is_remote(&path) {
        return remote::blocking(move || remote_read_dir(&remote::parse(&path)?)).await;
    }
    let mut entries: Vec<DirEntry> = fs::read_dir(&path)
        .map_err(|e| format!("Cannot read {path}: {e}"))?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == ".git" || name == ".DS_Store" {
                return None;
            }
            // Follow symlinks so a linked folder can be expanded.
            let is_dir = fs::metadata(entry.path()).map(|m| m.is_dir()).unwrap_or(false);
            Some(DirEntry {
                name,
                path: entry.path().to_string_lossy().into_owned(),
                is_dir,
            })
        })
        .collect();
    sort_entries(&mut entries);
    Ok(entries)
}

/// Every file under `root` that is not ignored, for Go to File.
#[tauri::command]
pub async fn project_list_files(root: String) -> Result<FileList, String> {
    if remote::is_remote(&root) {
        return remote::blocking(move || remote_list_files(&remote::parse(&root)?)).await;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root = Path::new(&root);
        let mut files = Vec::new();
        let mut truncated = false;
        for entry in walker(root).flatten() {
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                continue;
            }
            if files.len() >= MAX_LISTED_FILES {
                truncated = true;
                break;
            }
            files.push(rel_path(root, entry.path()));
        }
        FileList { files, truncated }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Text of a file if it is worth searching: not too big, not binary, UTF-8.
fn searchable_text(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() > MAX_SEARCH_FILE_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    fs::File::open(path).ok()?.read_to_end(&mut bytes).ok()?;
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn line_match(line: &str, number: usize, start: usize, end: usize) -> SearchMatch {
    // Keep the preview short for long (minified) lines, centred on the match.
    let before: Vec<char> = line[..start].chars().collect();
    let matched: Vec<char> = line[start..end].chars().collect();
    let lead = before.len().min(PREVIEW_CHARS / 4);
    let skipped = before.len() - lead;
    // Leading indentation is noise in a result list.
    let trim = if skipped == 0 {
        before.iter().take_while(|c| c.is_whitespace()).count()
    } else {
        0
    };
    let mut preview: String = String::new();
    if skipped > 0 {
        preview.push('…');
    }
    preview.extend(&before[skipped + trim..]);
    let preview_start = preview.chars().count();
    preview.extend(matched.iter().take(PREVIEW_CHARS));
    let preview_end = preview.chars().count();
    let room = PREVIEW_CHARS.saturating_sub(preview_end);
    let mut rest = line[end..].chars();
    preview.extend(rest.by_ref().take(room));
    if rest.next().is_some() {
        preview.push('…');
    }

    SearchMatch {
        line: number,
        start_column: utf16_len(&line[..start]) + 1,
        end_column: utf16_len(&line[..end]) + 1,
        preview,
        preview_start,
        preview_end,
    }
}

/// Search the files under `root` line by line. `query` is literal text unless
/// `regex` is set.
#[tauri::command]
pub async fn project_search(
    root: String,
    query: String,
    case_sensitive: bool,
    regex: bool,
) -> Result<SearchResults, String> {
    let pattern = if regex { query.clone() } else { regex::escape(&query) };
    let re = regex::RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|e| format!("Invalid regular expression: {e}"));

    if remote::is_remote(&root) {
        // The host's grep does the matching, so a pattern only it
        // understands is still allowed.
        let re = re.ok();
        return remote::blocking(move || {
            remote_search(&remote::parse(&root)?, &query, case_sensitive, regex, re.as_ref())
        })
        .await;
    }
    let re = re?;

    tauri::async_runtime::spawn_blocking(move || {
        let root = Path::new(&root);
        let mut files = Vec::new();
        let mut match_count = 0;
        let mut truncated = false;

        'walk: for entry in walker(root).flatten() {
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                continue;
            }
            let Some(text) = searchable_text(entry.path()) else {
                continue;
            };
            let mut matches = Vec::new();
            for (idx, line) in text.lines().enumerate() {
                // One result per line: the first non-empty match.
                let Some(m) = re.find_iter(line).find(|m| !m.is_empty()) else {
                    continue;
                };
                matches.push(line_match(line, idx + 1, m.start(), m.end()));
                match_count += 1;
                if match_count >= MAX_MATCHES {
                    truncated = true;
                    break;
                }
                if matches.len() >= MAX_MATCHES_PER_FILE {
                    break;
                }
            }
            if !matches.is_empty() {
                files.push(FileMatches {
                    path: entry.path().to_string_lossy().into_owned(),
                    rel: rel_path(root, entry.path()),
                    matches,
                });
            }
            if truncated {
                break 'walk;
            }
        }
        SearchResults { files, match_count, truncated }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wait<F: std::future::Future>(f: F) -> F::Output {
        tauri::async_runtime::block_on(f)
    }

    #[test]
    fn replaces_line_by_line() {
        let re = |p: &str| regex::Regex::new(p).unwrap();
        // Literal: `$1` in the replacement is just text; CRLF and the missing
        // final newline survive.
        assert_eq!(
            replace_in_text("a.b a.b\r\naxb\nlast a.b", &re(&regex::escape("a.b")), "$1!", false),
            ("$1! $1!\r\naxb\nlast $1!".to_string(), 3)
        );
        // Regex: groups expand; a match never swallows a line ending.
        assert_eq!(
            replace_in_text("foo(1)\nfoo(22)\n", &re(r"foo\((\d+)\)"), "bar[$1]", true),
            ("bar[1]\nbar[22]\n".to_string(), 2)
        );
        assert_eq!(replace_in_text("a  \n\n  b\n", &re(r"\s+"), "_", true), ("a_\n\n_b\n".to_string(), 2));
        // Empty matches are not replaced (the search does not count them either).
        assert_eq!(replace_in_text("abc\n", &re("x*"), "-", true), ("abc\n".to_string(), 0));
        assert_eq!(replace_in_text("", &re("a"), "b", true), (String::new(), 0));
    }

    #[test]
    fn replaces_across_files() {
        let dir = std::env::temp_dir().join(format!("neopad-replace-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        let root = fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
        let p = |name: &str| format!("{root}/{name}");
        fs::write(p("a.txt"), "old Old\r\nkeep\r\n").unwrap();
        fs::write(p("sub/b.txt"), "nothing here\n").unwrap();
        // Windows-1252: "café old"
        fs::write(p("latin.txt"), b"caf\xe9 old\n").unwrap();
        fs::write(p("binary.bin"), b"old\0old").unwrap();
        let outside = format!("{root}-outside.txt");
        fs::write(&outside, "old\n").unwrap();

        let run = |query: &str, with: &str, case: bool, regex: bool| {
            let paths = vec![p("a.txt"), p("sub/b.txt"), p("latin.txt"), p("binary.bin"), p("gone.txt"), outside.clone()];
            wait(project_replace(root.clone(), paths, query.into(), with.into(), case, regex)).unwrap()
        };
        let got = run("old", "new", true, false);
        assert_eq!((got.files, got.replacements), (2, 2));
        assert_eq!(fs::read_to_string(p("a.txt")).unwrap(), "new Old\r\nkeep\r\n");
        assert_eq!(fs::read(p("latin.txt")).unwrap(), b"caf\xe9 new\n");
        assert_eq!(fs::read(p("binary.bin")).unwrap(), b"old\0old");
        assert_eq!(fs::read_to_string(&outside).unwrap(), "old\n");
        let skipped: Vec<&str> = got.skipped.iter().map(|s| s.path.rsplit('/').next().unwrap()).collect();
        assert_eq!(skipped.len(), 3, "{:?}", got.skipped);
        assert!(skipped.contains(&"binary.bin") && skipped.contains(&"gone.txt"));

        // Case-insensitive regex with a group.
        let got = run(r"(n|o)(ew|ld)\b", "<$2>", false, true);
        assert_eq!((got.files, got.replacements), (2, 3));
        assert_eq!(fs::read_to_string(p("a.txt")).unwrap(), "<ew> <ld>\r\nkeep\r\n");
        // A character the file's encoding cannot hold: left untouched, reported.
        let got = run("caf", "日本", true, false);
        assert_eq!(got.files, 0);
        assert!(got.skipped.iter().any(|s| s.path.ends_with("latin.txt")));
        assert_eq!(fs::read(p("latin.txt")).unwrap(), b"caf\xe9 <ew>\n");
        assert!(wait(project_replace(root.clone(), vec![], "(".into(), "".into(), true, true)).is_err());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&outside);
    }

    #[test]
    fn local_file_management() {
        let dir = std::env::temp_dir().join(format!("neopad-fm-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
        let p = |name: &str| format!("{root}/{name}");
        let create = |path: String, d: bool| tauri::async_runtime::block_on(project_create(path, d));
        let rename = |a: String, b: String| tauri::async_runtime::block_on(project_rename(a, b));
        let delete = |r: String, path: String| tauri::async_runtime::block_on(project_delete(r, path));

        create(p("a.txt"), false).unwrap();
        create(p("folder"), true).unwrap();
        assert!(create(p("a.txt"), false).unwrap_err().contains("already exists"));
        assert!(create(p(".."), true).is_err());
        fs::write(p("a.txt"), "keep me").unwrap();
        create(p("b.txt"), false).unwrap();
        assert!(rename(p("b.txt"), p("a.txt")).unwrap_err().contains("already exists"));
        assert_eq!(fs::read_to_string(p("a.txt")).unwrap(), "keep me");
        rename(p("a.txt"), p("folder/moved.txt")).unwrap();
        assert_eq!(fs::read_to_string(p("folder/moved.txt")).unwrap(), "keep me");
        rename(p("b.txt"), p("B.txt")).unwrap(); // case-only rename

        assert!(delete(root.clone(), root.clone()).is_err());
        assert!(delete(root.clone(), format!("{root}/../other")).is_err());
        assert!(delete(p("folder"), p("B.txt")).is_err());
        assert!(delete(root.clone(), format!("{root}-sibling/x")).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    /// Puts one small file in the real Trash, so it only runs when asked for.
    #[test]
    #[ignore]
    fn delete_moves_to_the_trash() {
        let dir = std::env::temp_dir().join(format!("neopad-trash-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
        let file = format!("{root}/neopad-trash-test-{}.txt", std::process::id());
        fs::write(&file, "x").unwrap();
        wait(project_delete(root.clone(), file.clone())).unwrap();
        assert!(!Path::new(&file).exists());
        assert!(wait(project_delete(root.clone(), file)).is_err()); // already gone
        let _ = fs::remove_dir_all(&dir);
    }

    /// Needs an SSH server; see the test of the same kind in remote.rs (run
    /// them with --test-threads=1, they share the folder).
    /// NEOPAD_TEST_SSH_URL must point at a folder holding readme.md,
    /// sub/main.rs, a link `linkdir` to sub, and node_modules/x/i.js.
    #[test]
    #[ignore]
    fn remote_folder_listing_and_search() {
        let url = std::env::var("NEOPAD_TEST_SSH_URL").expect("NEOPAD_TEST_SSH_URL");
        let r = remote::parse(&url).unwrap();

        // The folder may or may not be a git work tree (with a .gitignore
        // naming node_modules); both ways of listing must agree.
        let mut entries = remote_read_dir(&r).unwrap();
        entries.retain(|e| e.name != ".gitignore");
        let names: Vec<(&str, bool)> = entries.iter().map(|e| (e.name.as_str(), e.is_dir)).collect();
        assert_eq!(
            names,
            [("linkdir", true), ("node_modules", true), ("sub", true), ("readme.md", false)]
        );
        assert_eq!(entries[3].path, format!("{url}/readme.md"));
        assert!(remote_read_dir(&r.with_path("/no/such/dir")).is_err());

        let mut list = remote_list_files(&r).unwrap();
        list.files.retain(|f| f != ".gitignore");
        assert_eq!(list.files, ["readme.md", "sub/main.rs"]);

        let re = regex::RegexBuilder::new("needle").case_insensitive(true).build().unwrap();
        let found = remote_search(&r, "needle", false, false, Some(&re)).unwrap();
        let rels: Vec<&str> = found.files.iter().map(|f| f.rel.as_str()).collect();
        assert_eq!(rels, ["readme.md", "sub/main.rs"]);
        let m = &found.files[0].matches[0];
        assert_eq!((m.line, m.start_column, m.end_column), (2, 18, 24));
        assert_eq!(found.files[1].path, format!("{url}/sub/main.rs"));

        // Creating, renaming and deleting on the host.
        let made = format!("{url}/made dir");
        wait(project_create(made.clone(), true)).unwrap();
        assert!(wait(project_create(made.clone(), true)).unwrap_err().contains("already exists"));
        wait(project_create(format!("{made}/it's new.txt"), false)).unwrap();
        wait(project_rename(format!("{made}/it's new.txt"), format!("{made}/renamed.txt"))).unwrap();
        assert!(wait(project_rename(format!("{made}/renamed.txt"), format!("{url}/readme.md")))
            .unwrap_err()
            .contains("already exists"));
        let inside = remote_read_dir(&remote::parse(&made).unwrap()).unwrap();
        assert_eq!(inside.len(), 1);
        assert_eq!(inside[0].name, "renamed.txt");
        // Refuses anything that is not strictly inside the open folder.
        assert!(wait(project_delete(url.clone(), url.clone())).is_err());
        assert!(wait(project_delete(url.clone(), format!("{url}/../x"))).is_err());
        assert!(wait(project_delete(made.clone(), format!("{url}/readme.md"))).is_err());
        wait(project_delete(url.clone(), made.clone())).unwrap();
        assert!(remote_read_dir(&remote::parse(&made).unwrap()).is_err());

        let exact = remote_search(&r, "NEEDLE", true, false, None).unwrap();
        assert_eq!(exact.match_count, 1);
        let rx = remote_search(&r, "let +[a-z]+ = [0-9]+", true, true, None).unwrap();
        assert_eq!(rx.match_count, 1);
    }
}
