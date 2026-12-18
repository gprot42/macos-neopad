//! Settings sync: one small JSON file in a folder that some other program
//! keeps in step between the user's Macs (iCloud Drive, Google Drive,
//! Dropbox, OneDrive, or any folder they pick). NeoPad only reads and writes
//! the file; what goes in it is decided in src/settings/sync.ts.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

const DIR_NAME: &str = "NeoPad";
const FILE_NAME: &str = "settings.json";
const MAX_BYTES: u64 = 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncLocation {
    /// `iCloud Drive`, `Google Drive (name@example.com)`, …
    label: String,
    path: String,
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();
    dirs
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The user's own drive inside a Google Drive account folder. It is called
/// "My Drive" in English and something else in other languages, so fall back
/// to the first folder that is not the shared-drives one.
fn google_my_drive(account: &Path) -> PathBuf {
    let english = account.join("My Drive");
    if english.is_dir() {
        return english;
    }
    subdirs(account)
        .into_iter()
        .find(|d| {
            let name = file_name(d);
            !name.starts_with('.') && name != "Shared drives" && name != "Other computers"
        })
        .unwrap_or_else(|| account.to_path_buf())
}

fn locations_in(home: &Path, volumes: &Path) -> Vec<SyncLocation> {
    let mut found: Vec<SyncLocation> = Vec::new();
    let mut add = |label: String, path: PathBuf| {
        if path.is_dir() && !found.iter().any(|l| Path::new(&l.path) == path) {
            found.push(SyncLocation { label, path: path.to_string_lossy().into_owned() });
        }
    };

    add(
        "iCloud Drive".into(),
        home.join("Library/Mobile Documents/com~apple~CloudDocs"),
    );

    // Google Drive for desktop, Dropbox and OneDrive all mount here now.
    for dir in subdirs(&home.join("Library/CloudStorage")) {
        let name = file_name(&dir);
        let (service, account) = name.split_once('-').unwrap_or((name.as_str(), ""));
        let label = |service: &str| {
            if account.is_empty() {
                service.to_string()
            } else {
                format!("{service} ({account})")
            }
        };
        match service {
            "GoogleDrive" => add(label("Google Drive"), google_my_drive(&dir)),
            "Dropbox" => add(label("Dropbox"), dir),
            "OneDrive" => add(label("OneDrive"), dir),
            "Box" => add(label("Box"), dir),
            _ => {}
        }
    }
    // Older Google Drive set-ups: a volume, or a folder in the home folder.
    add("Google Drive".into(), google_my_drive(&volumes.join("GoogleDrive")));
    for legacy in ["Google Drive", "My Drive"] {
        let dir = home.join(legacy);
        let my_drive = dir.join("My Drive");
        add("Google Drive".into(), if my_drive.is_dir() { my_drive } else { dir });
    }
    add("Dropbox".into(), home.join("Dropbox"));
    add("OneDrive".into(), home.join("OneDrive"));
    found
}

/// Cloud-synced folders found on this Mac, offered as places to sync through.
#[tauri::command]
pub fn sync_locations() -> Vec<SyncLocation> {
    match dirs::home_dir() {
        Some(home) => locations_in(&home, Path::new("/Volumes")),
        None => Vec::new(),
    }
}

fn sync_file(folder: &str) -> Result<PathBuf, String> {
    let folder = Path::new(folder);
    if !folder.is_absolute() {
        return Err("The sync folder must be an absolute path".into());
    }
    Ok(folder.join(DIR_NAME).join(FILE_NAME))
}

/// The synced settings file in `folder`, or `None` if there is none yet.
/// Fails if the folder itself is missing (drive not mounted, signed out), so
/// that is not mistaken for "nothing synced yet".
#[tauri::command]
pub async fn sync_read(folder: String) -> Result<Option<String>, String> {
    let file = sync_file(&folder)?;
    if !Path::new(&folder).is_dir() {
        return Err(format!("The sync folder is not available: {folder}"));
    }
    match fs::metadata(&file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Cannot read {}: {e}", file.display())),
        Ok(meta) if meta.len() > MAX_BYTES => {
            return Err(format!("{} is too large to be a settings file", file.display()))
        }
        Ok(_) => {}
    }
    fs::read_to_string(&file)
        .map(Some)
        .map_err(|e| format!("Cannot read {}: {e}", file.display()))
}

/// Write the synced settings file in `folder`. The file is rewritten in
/// place rather than replaced by a renamed copy: cloud drives track a file by
/// identity, and a replaced file can come back as a duplicate.
#[tauri::command]
pub async fn sync_write(folder: String, text: String) -> Result<(), String> {
    let file = sync_file(&folder)?;
    if !Path::new(&folder).is_dir() {
        return Err(format!("The sync folder is not available: {folder}"));
    }
    let dir = file.parent().expect("file has a parent");
    fs::create_dir_all(dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    fs::write(&file, text).map_err(|e| format!("Cannot write {}: {e}", file.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("neopad-sync-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn finds_cloud_folders() {
        let home = temp("home");
        let volumes = temp("volumes");
        let cloud = home.join("Library/CloudStorage");
        fs::create_dir_all(home.join("Library/Mobile Documents/com~apple~CloudDocs")).unwrap();
        fs::create_dir_all(cloud.join("GoogleDrive-me@example.com/My Drive")).unwrap();
        fs::create_dir_all(cloud.join("GoogleDrive-me@example.com/Shared drives")).unwrap();
        // A German account: the drive folder has a translated name.
        fs::create_dir_all(cloud.join("GoogleDrive-ich@example.de/.shortcut-targets-by-id")).unwrap();
        fs::create_dir_all(cloud.join("GoogleDrive-ich@example.de/Meine Ablage")).unwrap();
        fs::create_dir_all(cloud.join("Dropbox")).unwrap();
        fs::create_dir_all(cloud.join("OneDrive-Personal")).unwrap();
        fs::create_dir_all(cloud.join("SomethingElse-x")).unwrap();

        let found = locations_in(&home, &volumes);
        let labels: Vec<&str> = found.iter().map(|l| l.label.as_str()).collect();
        assert_eq!(
            labels,
            [
                "iCloud Drive",
                "Dropbox",
                "Google Drive (ich@example.de)",
                "Google Drive (me@example.com)",
                "OneDrive (Personal)",
            ]
        );
        assert!(found[2].path.ends_with("GoogleDrive-ich@example.de/Meine Ablage"));
        assert!(found[3].path.ends_with("GoogleDrive-me@example.com/My Drive"));

        // The older volume layout.
        fs::create_dir_all(volumes.join("GoogleDrive/My Drive")).unwrap();
        let found = locations_in(&temp("home2"), &volumes);
        assert_eq!(found.len(), 1);
        assert!(found[0].path.ends_with("GoogleDrive/My Drive"));
    }

    #[test]
    fn reads_and_writes_in_place() {
        let folder = temp("rw");
        let f = folder.to_string_lossy().into_owned();
        assert_eq!(tauri::async_runtime::block_on(sync_read(f.clone())).unwrap(), None);
        tauri::async_runtime::block_on(sync_write(f.clone(), "{\"a\":1}".into())).unwrap();
        assert_eq!(tauri::async_runtime::block_on(sync_read(f.clone())).unwrap().as_deref(), Some("{\"a\":1}"));
        assert!(folder.join("NeoPad/settings.json").is_file());

        // Same file (inode) after a rewrite.
        use std::os::unix::fs::MetadataExt;
        let before = fs::metadata(folder.join("NeoPad/settings.json")).unwrap().ino();
        tauri::async_runtime::block_on(sync_write(f.clone(), "{}".into())).unwrap();
        assert_eq!(fs::metadata(folder.join("NeoPad/settings.json")).unwrap().ino(), before);

        // A drive that is not mounted is an error, not "no settings yet".
        let gone = folder.join("not-mounted").to_string_lossy().into_owned();
        assert!(tauri::async_runtime::block_on(sync_read(gone.clone())).is_err());
        assert!(tauri::async_runtime::block_on(sync_write(gone, "{}".into())).is_err());
        assert!(tauri::async_runtime::block_on(sync_read("relative".into())).is_err());
    }
}
