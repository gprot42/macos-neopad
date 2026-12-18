//! Opening a text file straight from a web address (NeoPad → Open URL…).
//!
//! The download is done by the system `curl`, HTTPS only. Links to a file's
//! page on GitHub, GitLab or a gist are turned into the link to the file
//! itself, so pasting what the browser shows works.

use std::process::Command;

use serde::Serialize;

/// Larger downloads are refused; this is for looking at text files.
const MAX_BYTES: &str = "20971520"; // 20 MiB, passed to curl

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedText {
    /// File name taken from the address, for the tab title and language.
    name: String,
    /// The address actually downloaded (after rewriting a page link).
    url: String,
    text: String,
    encoding: String,
    bom: bool,
}

/// The address of the file itself, given the address of its page on a code
/// host. Anything else is returned unchanged.
fn raw_url(url: &str) -> String {
    let Some(rest) = url.strip_prefix("https://") else {
        return url.to_string();
    };
    let (rest, suffix) = match rest.find(['?', '#']) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    // A "#L10" line anchor means nothing to the raw file; keep a query.
    let query = suffix.split('#').next().unwrap_or("");
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    let parts: Vec<&str> = path.split('/').collect();

    if host == "github.com" && parts.len() >= 5 && (parts[2] == "blob" || parts[2] == "raw") {
        // github.com/owner/repo/blob/ref/path → raw.githubusercontent.com/owner/repo/ref/path
        return format!(
            "https://raw.githubusercontent.com/{}/{}/{}{query}",
            parts[0],
            parts[1],
            parts[3..].join("/")
        );
    }
    if host == "gist.github.com" && parts.len() == 2 && !parts[1].is_empty() {
        return format!("https://gist.githubusercontent.com/{}/{}/raw{query}", parts[0], parts[1]);
    }
    // GitLab, on gitlab.com or self-hosted: …/-/blob/ref/path → …/-/raw/ref/path
    if let Some(i) = parts.windows(2).position(|w| w == ["-", "blob"]) {
        let mut parts = parts.clone();
        parts[i + 1] = "raw";
        return format!("https://{host}/{}{query}", parts.join("/"));
    }
    url.to_string()
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A tab title for `url`: the last part of its path, else its host.
fn file_name(url: &str) -> String {
    let rest = url.strip_prefix("https://").unwrap_or(url);
    let rest = rest.split(['?', '#']).next().unwrap_or(rest);
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    // A gist's raw address ends in "/raw", which is not a name.
    let name = path
        .split('/')
        .filter(|p| !p.is_empty())
        .last()
        .filter(|n| *n != "raw" || !host.starts_with("gist."))
        .map(percent_decode)
        .unwrap_or_else(|| host.to_string());
    // Never a path separator or control character in a title.
    name.chars()
        .map(|c| if c == '/' || c == ':' || c.is_control() { '_' } else { c })
        .collect()
}

fn check(url: &str) -> Result<String, String> {
    let url = url.trim();
    let url = if url.contains("://") {
        url.to_string()
    } else {
        format!("https://{url}")
    };
    if !url.starts_with("https://") {
        return Err("Only https:// addresses can be opened.".into());
    }
    let host = url[8..].split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That is not a web address.".into());
    }
    Ok(url)
}

/// Download the text file at `url`.
#[tauri::command]
pub async fn fetch_url(url: String) -> Result<FetchedText, String> {
    let url = raw_url(&check(&url)?);
    let name = file_name(&url);
    let target = url.clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let out = Command::new("/usr/bin/curl")
            .args(["--fail", "--silent", "--show-error", "--location", "--compressed"])
            .args(["--proto", "=https", "--proto-redir", "=https"])
            .args(["--max-time", "30", "--max-filesize", MAX_BYTES])
            .arg("--")
            .arg(&target)
            .output()
            .map_err(|e| format!("Cannot run curl: {e}"))?;
        if !out.status.success() {
            let detail = String::from_utf8_lossy(&out.stderr);
            let detail = detail.trim().trim_start_matches("curl: ");
            return Err(format!("Could not download it: {detail}"));
        }
        // --max-filesize only applies when the server states a length.
        if out.stdout.len() as u64 > MAX_BYTES.parse::<u64>().unwrap_or(u64::MAX) {
            return Err("The file is too large to open (over 20 MB).".to_string());
        }
        Ok(out.stdout)
    })
    .await
    .map_err(|e| e.to_string())??;

    let (text, encoding, bom) =
        crate::encoding::decode_bytes(&bytes).map_err(|e| format!("Cannot open it: {e}"))?;
    Ok(FetchedText { name, url, text, encoding, bom })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_page_links_to_file_links() {
        assert_eq!(
            raw_url("https://github.com/tauri-apps/tauri/blob/dev/README.md#L10-L20"),
            "https://raw.githubusercontent.com/tauri-apps/tauri/dev/README.md"
        );
        assert_eq!(
            raw_url("https://github.com/o/r/blob/v1.0/src/deep/main.rs?plain=1"),
            "https://raw.githubusercontent.com/o/r/v1.0/src/deep/main.rs?plain=1"
        );
        assert_eq!(
            raw_url("https://gist.github.com/someone/abc123"),
            "https://gist.githubusercontent.com/someone/abc123/raw"
        );
        assert_eq!(
            raw_url("https://gitlab.com/group/sub/proj/-/blob/main/a/b.py"),
            "https://gitlab.com/group/sub/proj/-/raw/main/a/b.py"
        );
        for same in [
            "https://github.com/o/r",
            "https://github.com/o/r/tree/main/src",
            "https://example.com/blob/x/y/z/file.txt",
            "https://raw.githubusercontent.com/o/r/main/x.md",
        ] {
            assert_eq!(raw_url(same), same);
        }
    }

    #[test]
    fn names_tabs_from_the_address() {
        assert_eq!(file_name("https://example.com/a/b/notes%20v2.txt?x=1#frag"), "notes v2.txt");
        assert_eq!(file_name("https://example.com/"), "example.com");
        assert_eq!(file_name("https://example.com"), "example.com");
        assert_eq!(file_name("https://gist.githubusercontent.com/u/id/raw"), "gist.githubusercontent.com");
        assert_eq!(file_name("https://example.com/a%2Fb%3A.txt"), "a_b_.txt");
        assert_eq!(file_name("https://example.com/odd%zz%4"), "odd%zz%4");
    }

    #[test]
    fn accepts_only_https() {
        assert_eq!(check("  example.com/x.txt ").unwrap(), "https://example.com/x.txt");
        assert!(check("http://example.com/x").is_err());
        assert!(check("file:///etc/passwd").is_err());
        assert!(check("https://").is_err());
        assert!(check("https://exa mple.com/x").is_err());
        assert!(check("-o/tmp/x://y").is_err());
    }
}

#[cfg(test)]
mod network_tests {
    use super::*;

    /// Needs the network.
    #[test]
    #[ignore]
    fn fetches_a_file_from_its_github_page() {
        let got = tauri::async_runtime::block_on(fetch_url(
            "github.com/tauri-apps/tauri/blob/dev/README.md#L1".into(),
        ))
        .unwrap();
        assert_eq!(got.name, "README.md");
        assert_eq!(got.url, "https://raw.githubusercontent.com/tauri-apps/tauri/dev/README.md");
        assert_eq!(got.encoding, "UTF-8");
        assert!(got.text.contains("Tauri"));

        let missing = tauri::async_runtime::block_on(fetch_url(
            "https://raw.githubusercontent.com/tauri-apps/tauri/dev/no-such-file-xyz".into(),
        ));
        assert!(missing.err().unwrap().contains("404"));
        // A binary file is refused rather than shown as garbage.
        let binary = tauri::async_runtime::block_on(fetch_url(
            "https://github.com/tauri-apps/tauri/blob/dev/.github/icon.png".into(),
        ));
        assert!(binary.is_err());
    }
}
