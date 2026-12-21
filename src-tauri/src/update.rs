//! Updating NeoPad from its GitHub releases (NeoPad → Check for Updates…).
//!
//! A download is trusted because of who signed it, not where it came from:
//! the app inside the disk image must carry NeoPad's own Developer ID
//! signature and be notarized by Apple, exactly like the copy being
//! replaced. There is no separate update key.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::remote::blocking;

const LATEST: &str = "https://api.github.com/repos/gprot42/macos-neopad/releases/latest";
const DOWNLOADS: &str = "https://github.com/gprot42/macos-neopad/releases/download/";
/// What the signature of an update must say: this app, a Developer ID
/// certificate from Apple, and the team that signs NeoPad.
const REQUIREMENT: &str = "=identifier \"com.neopad.editor\" and anchor apple generic \
and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
and certificate leaf[field.1.2.840.113635.100.6.1.13] exists \
and certificate leaf[subject.OU] = \"8548LNB384\"";
const MAX_DOWNLOAD: u64 = 300 * 1024 * 1024;

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize, Clone, Debug)]
struct Asset {
    name: String,
    size: u64,
    browser_download_url: String,
    /// `sha256:…`, where GitHub gives one.
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    notes: String,
    size: u64,
}

/// `1.2.3` or `v1.2.3` as numbers. Anything else is not a version we offer.
fn version(text: &str) -> Option<[u64; 3]> {
    let mut parts = text.trim().trim_start_matches('v').split('.');
    let v = [parts.next()?.parse().ok()?, parts.next()?.parse().ok()?, parts.next()?.parse().ok()?];
    parts.next().is_none().then_some(v)
}

/// The release in `json`, if it is newer than `current` and has a disk image.
fn newer(json: &[u8], current: &str) -> Result<Option<(UpdateInfo, Asset)>, String> {
    let release: Release =
        serde_json::from_slice(json).map_err(|_| "GitHub's answer could not be read".to_string())?;
    let (Some(offered), Some(have)) = (version(&release.tag_name), version(current)) else {
        return Ok(None);
    };
    if release.draft || release.prerelease || offered <= have {
        return Ok(None);
    }
    let Some(asset) = release
        .assets
        .into_iter()
        .find(|a| a.name.ends_with(".dmg") && a.browser_download_url.starts_with(DOWNLOADS))
    else {
        // Published a moment ago and still uploading, most likely.
        return Ok(None);
    };
    let info = UpdateInfo {
        version: offered.map(|n| n.to_string()).join("."),
        notes: release.body.unwrap_or_default(),
        size: asset.size,
    };
    Ok(Some((info, asset)))
}

fn curl(args: &[&str]) -> Result<Vec<u8>, String> {
    let out = Command::new("/usr/bin/curl")
        .args(["--fail", "--silent", "--show-error", "--location"])
        .args(["--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15"])
        .args(["--user-agent", "NeoPad"])
        .args(args)
        .output()
        .map_err(|e| format!("Cannot run curl: {e}"))?;
    if out.status.success() {
        return Ok(out.stdout);
    }
    let detail = String::from_utf8_lossy(&out.stderr);
    Err(format!("Could not reach GitHub: {}", detail.trim().trim_start_matches("curl: ")))
}

fn look(current: &str) -> Result<Option<(UpdateInfo, Asset)>, String> {
    let json = curl(&["--max-time", "30", "-H", "Accept: application/vnd.github+json", "--", LATEST])?;
    newer(&json, current)
}

/// Run a tool, giving what it printed on both streams if it fails.
fn tool(program: &str, args: &[&std::ffi::OsStr]) -> Result<String, String> {
    let out = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Cannot run {program}: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Refuse anything that is not NeoPad, signed by its developer, intact and
/// notarized, at exactly the version that was offered.
fn verify(app: &Path, expected: &str) -> Result<(), String> {
    let refuse = |why: &str| format!("The update was not installed: {why}");
    tool(
        "/usr/bin/codesign",
        &["--verify".as_ref(), "--deep".as_ref(), "--strict".as_ref(), "-R".as_ref(), REQUIREMENT.as_ref(), app.as_os_str()],
    )
    .map_err(|e| {
        eprintln!("[NeoPad] update signature: {e}");
        refuse("its signature is not NeoPad's")
    })?;
    tool("/usr/sbin/spctl", &["--assess".as_ref(), "--type".as_ref(), "execute".as_ref(), app.as_os_str()])
        .map_err(|e| {
            eprintln!("[NeoPad] update assessment: {e}");
            refuse("macOS does not accept it")
        })?;
    let found = tool(
        "/usr/bin/plutil",
        &[
            "-extract".as_ref(),
            "CFBundleShortVersionString".as_ref(),
            "raw".as_ref(),
            "-o".as_ref(),
            "-".as_ref(),
            app.join("Contents/Info.plist").as_os_str(),
        ],
    )?;
    // An old, genuinely signed copy must not pass for a new one.
    if version(&found).is_none() || version(&found) != version(expected) {
        return Err(refuse(&format!("it contains version {}, not {expected}", found.trim())));
    }
    Ok(())
}

fn check_download(dmg: &Path, asset: &Asset) -> Result<(), String> {
    let data = std::fs::read(dmg).map_err(|e| e.to_string())?;
    if data.len() as u64 != asset.size {
        return Err("The download was cut short. Try again.".into());
    }
    if let Some(expected) = asset.digest.as_deref().and_then(|d| d.strip_prefix("sha256:")) {
        let got: String = Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect();
        if !got.eq_ignore_ascii_case(expected) {
            return Err("The download is damaged. Try again.".into());
        }
    }
    Ok(())
}

/// Copy `NeoPad.app` out of the disk image into `dir`.
fn unpack(dmg: &Path, dir: &Path) -> Result<PathBuf, String> {
    let mount = dir.join("mount");
    std::fs::create_dir_all(&mount).map_err(|e| e.to_string())?;
    tool(
        "/usr/bin/hdiutil",
        &[
            "attach".as_ref(),
            "-quiet".as_ref(),
            "-nobrowse".as_ref(),
            "-readonly".as_ref(),
            "-noautoopen".as_ref(),
            "-mountpoint".as_ref(),
            mount.as_os_str(),
            dmg.as_os_str(),
        ],
    )
    .map_err(|e| format!("The disk image could not be opened: {e}"))?;
    let app = dir.join("NeoPad.app");
    let copied = tool("/usr/bin/ditto", &[mount.join("NeoPad.app").as_os_str(), app.as_os_str()]);
    if tool("/usr/bin/hdiutil", &["detach".as_ref(), "-quiet".as_ref(), mount.as_os_str()]).is_err() {
        let _ = tool("/usr/bin/hdiutil", &["detach".as_ref(), "-force".as_ref(), "-quiet".as_ref(), mount.as_os_str()]);
    }
    copied.map_err(|e| format!("The update could not be unpacked: {e}"))?;
    Ok(app)
}

fn staging_dir() -> Result<PathBuf, String> {
    Ok(dirs::cache_dir().ok_or("No cache folder")?.join("NeoPad").join("update"))
}

/// Download `asset`, and leave the checked app ready in `dir`.
fn fetch(info: &UpdateInfo, asset: &Asset, dir: &Path) -> Result<PathBuf, String> {
    if asset.size > MAX_DOWNLOAD {
        return Err("The update is larger than expected, so it was not downloaded.".into());
    }
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    let dmg = dir.join("NeoPad.dmg");
    let max = MAX_DOWNLOAD.to_string();
    // Slow is fine; stalled is not.
    curl(&[
        "--speed-limit", "1000", "--speed-time", "30", "--max-filesize", &max,
        "--output", &dmg.to_string_lossy(), "--", &asset.browser_download_url,
    ])?;
    check_download(&dmg, asset)?;
    let app = unpack(&dmg, dir)?;
    let _ = std::fs::remove_file(&dmg);
    verify(&app, &info.version)?;
    Ok(app)
}

/// The `.app` this process runs from, when it is somewhere it can be replaced.
fn installed_app() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let app = exe
        .ancestors()
        .nth(3)
        .filter(|p| p.extension().is_some_and(|e| e == "app"))
        .ok_or("This copy of NeoPad is not an installed app, so it cannot update itself.")?;
    // Run straight from a disk image or the Downloads folder, macOS starts a
    // read-only copy somewhere random.
    if app.starts_with("/Volumes") || app.to_string_lossy().contains("/AppTranslocation/") {
        return Err("Move NeoPad to the Applications folder first, then update.".into());
    }
    Ok(app.to_path_buf())
}

/// Put `new` where `target` is. The old app is kept until the new one is in
/// place, and comes back if anything goes wrong.
fn swap(new: &Path, target: &Path) -> Result<(), String> {
    let parent = target.parent().ok_or("No folder to install to")?;
    let tag = std::process::id();
    let incoming = parent.join(format!(".NeoPad-new-{tag}.app"));
    let outgoing = parent.join(format!(".NeoPad-old-{tag}.app"));
    let failed = |e: String| {
        format!("NeoPad could not be replaced in {}: {e}. You can install the update from the Releases page instead.", parent.display())
    };
    let _ = std::fs::remove_dir_all(&incoming);
    // Copied first: the last step must be a rename, which needs one volume.
    if let Err(e) = tool("/usr/bin/ditto", &[new.as_os_str(), incoming.as_os_str()]) {
        let _ = std::fs::remove_dir_all(&incoming);
        return Err(failed(e));
    }
    if let Err(e) = std::fs::rename(target, &outgoing) {
        let _ = std::fs::remove_dir_all(&incoming);
        return Err(failed(e.to_string()));
    }
    if let Err(e) = std::fs::rename(&incoming, target) {
        let _ = std::fs::rename(&outgoing, target);
        let _ = std::fs::remove_dir_all(&incoming);
        return Err(failed(e.to_string()));
    }
    let _ = std::fs::remove_dir_all(&outgoing);
    Ok(())
}

/// Start `app` once this process has gone.
fn relaunch_after_exit(app: &Path) -> Result<(), String> {
    Command::new("/bin/sh")
        .args(["-c", "while /bin/kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; exec /usr/bin/open \"$2\"", "neopad"])
        .arg(std::process::id().to_string())
        .arg(app)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// The update that has been downloaded and checked: version and app.
#[derive(Default)]
pub struct Staged(Mutex<Option<(String, PathBuf)>>);

/// The newest release, if it is newer than this app.
#[tauri::command]
pub async fn update_check() -> Result<Option<UpdateInfo>, String> {
    blocking(|| Ok(look(env!("CARGO_PKG_VERSION"))?.map(|(info, _)| info))).await
}

/// Download the newest release and check it. Returns its version.
#[tauri::command]
pub async fn update_download(staged: tauri::State<'_, Staged>) -> Result<String, String> {
    let (version, app) = blocking(|| {
        // Before spending a download on a copy that cannot be replaced.
        installed_app()?;
        let (info, asset) = look(env!("CARGO_PKG_VERSION"))?.ok_or("NeoPad is already up to date.")?;
        let app = fetch(&info, &asset, &staging_dir()?)?;
        Ok((info.version, app))
    })
    .await?;
    *staged.0.lock().unwrap() = Some((version.clone(), app));
    Ok(version)
}

/// Replace the installed app with the downloaded one, then quit (handing
/// over the open tabs as usual) and start the new version.
#[tauri::command]
pub async fn update_install(app: tauri::AppHandle, staged: tauri::State<'_, Staged>) -> Result<(), String> {
    let (version, new) = staged.0.lock().unwrap().clone().ok_or("No update has been downloaded.")?;
    blocking(move || {
        let target = installed_app()?;
        // Again, in case the cache folder was touched since.
        verify(&new, &version)?;
        swap(&new, &target)?;
        let _ = std::fs::remove_dir_all(staging_dir()?);
        relaunch_after_exit(&target)
            .map_err(|e| format!("The update is installed. Quit and reopen NeoPad to use it ({e})."))
    })
    .await?;
    crate::request_quit(&app);
    Ok(())
}

/// Open the Releases page in the browser.
#[tauri::command]
pub fn update_open_page() -> Result<(), String> {
    Command::new("/usr/bin/open")
        .arg("https://github.com/gprot42/macos-neopad/releases/latest")
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Cannot open the browser: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, extra: &str, url: &str) -> Vec<u8> {
        format!(
            r#"{{"tag_name":"{tag}","body":"notes"{extra},"assets":[
                {{"name":"source.zip","size":1,"browser_download_url":"{DOWNLOADS}x/source.zip"}},
                {{"name":"NeoPad.dmg","size":7,"digest":null,"browser_download_url":"{url}"}}]}}"#
        )
        .into_bytes()
    }

    #[test]
    fn offers_only_newer_releases() {
        let good = format!("{DOWNLOADS}v0.1.0/NeoPad.dmg");
        let offered = |tag: &str, current: &str| {
            newer(&release(tag, "", &good), current).unwrap().map(|(i, _)| i.version)
        };
        assert_eq!(offered("v0.1.0", "0.0.9").as_deref(), Some("0.1.0"));
        assert_eq!(offered("v0.0.10", "0.0.9").as_deref(), Some("0.0.10")); // not text order
        assert_eq!(offered("v0.0.9", "0.0.9"), None);
        assert_eq!(offered("v0.0.8", "0.0.9"), None);
        assert_eq!(offered("nightly", "0.0.9"), None);
        assert_eq!(offered("v1.0.0-beta", "0.0.9"), None);
        for flag in [r#","draft":true"#, r#","prerelease":true"#] {
            assert_eq!(newer(&release("v9.0.0", flag, &good), "0.0.9").unwrap().map(|x| x.0), None);
        }
        // A disk image from anywhere but this project's releases is ignored.
        let bad = release("v9.0.0", "", "https://example.com/NeoPad.dmg");
        assert!(newer(&bad, "0.0.9").unwrap().is_none());
        assert!(newer(b"<html>", "0.0.9").is_err());
    }

    #[test]
    fn swaps_the_app_or_puts_it_back() {
        let dir = std::env::temp_dir().join(format!("neopad-swap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (new, target) = (dir.join("cache/NeoPad.app"), dir.join("Apps/NeoPad.app"));
        std::fs::create_dir_all(&new).unwrap();
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(new.join("v"), "new").unwrap();
        std::fs::write(target.join("v"), "old").unwrap();
        std::fs::write(target.join("only-in-old"), "").unwrap();
        // Nothing to install: the old app is untouched.
        assert!(swap(&dir.join("missing.app"), &target).is_err());
        assert_eq!(std::fs::read_to_string(target.join("v")).unwrap(), "old");
        swap(&new, &target).unwrap();
        assert_eq!(std::fs::read_to_string(target.join("v")).unwrap(), "new");
        assert!(!target.join("only-in-old").exists());
        // No leftovers beside it.
        assert_eq!(std::fs::read_dir(dir.join("Apps")).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_apps_signed_by_someone_else() {
        let err = verify(Path::new("/System/Applications/TextEdit.app"), "1.0.0").unwrap_err();
        assert!(err.contains("signature"), "{err}");
    }

    /// Needs the network: downloads the newest release for real, checks it,
    /// and installs it over a stand-in in a temporary folder.
    #[test]
    #[ignore]
    fn downloads_and_installs_the_latest_release() {
        let dir = std::env::temp_dir().join(format!("neopad-update-{}", std::process::id()));
        let (info, asset) = look("0.0.1").unwrap().expect("a release");
        let app = fetch(&info, &asset, &dir.join("stage")).unwrap();
        assert!(verify(&app, "0.0.1").unwrap_err().contains("contains version"));
        let target = dir.join("Apps/NeoPad.app");
        std::fs::create_dir_all(target.join("Contents")).unwrap();
        swap(&app, &target).unwrap();
        verify(&target, &info.version).unwrap();
        // One changed byte and it is refused.
        let plist = target.join("Contents/Info.plist");
        let mut data = std::fs::read(&plist).unwrap();
        data.push(b'\n');
        std::fs::write(&plist, data).unwrap();
        assert!(verify(&target, &info.version).unwrap_err().contains("signature"));
        // A damaged download is caught before it is opened.
        let junk = dir.join("junk.dmg");
        std::fs::write(&junk, vec![0u8; asset.size as usize]).unwrap();
        assert!(check_download(&junk, &asset).unwrap_err().contains("damaged"));
        std::fs::write(&junk, b"short").unwrap();
        assert!(check_download(&junk, &asset).unwrap_err().contains("cut short"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
