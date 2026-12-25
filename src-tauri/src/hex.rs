//! The hex view: a file read piece by piece, and single bytes of it changed.
//!
//! Nothing here depends on the size of the file, so a disk image opens as
//! fast as a note. Changes only ever replace bytes: the file keeps its
//! length, and on this Mac just the changed bytes are written, in place.
//! Every read and write names the version of the file it is about (size and
//! modification time), so bytes of two versions are never mixed.

use crate::remote::{self, Remote, RemoteError};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs::{File, Metadata, OpenOptions};
use std::os::unix::fs::{FileExt, PermissionsExt};

/// The most that is handed over at once.
const MAX_READ: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    mtime_ms: f64,
    size: u64,
}

/// Bytes to put at an offset, as base64.
#[derive(Deserialize)]
pub struct Change {
    offset: u64,
    data: String,
}

const CHANGED: &str = "The file has changed on disk";

fn version_of(meta: &Metadata) -> Result<Version, String> {
    let mtime = meta.modified().map_err(|e| e.to_string())?;
    let since = mtime.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    Ok(Version { mtime_ms: since.as_secs_f64() * 1000.0, size: meta.len() })
}

/// The time has been through JSON, which may cost it its last digit.
fn same(a: &Version, b: &Version) -> bool {
    a.size == b.size && (a.mtime_ms - b.mtime_ms).abs() < 0.01
}

fn check(meta: &Metadata, expected: &Version) -> Result<(), String> {
    if !meta.is_file() {
        return Err("It is not a file".to_string());
    }
    if same(&version_of(meta)?, expected) {
        Ok(())
    } else {
        Err(CHANGED.to_string())
    }
}

fn decode(changes: &[Change], size: u64) -> Result<Vec<(u64, Vec<u8>)>, String> {
    changes
        .iter()
        .map(|c| {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(c.data.as_bytes())
                .map_err(|e| e.to_string())?;
            match c.offset.checked_add(bytes.len() as u64) {
                Some(end) if end <= size => Ok((c.offset, bytes)),
                _ => Err("The file is now shorter than the place of a changed byte".to_string()),
            }
        })
        .collect()
}

fn read_local(path: &str, offset: u64, len: u64, expected: &Version) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    check(&file.metadata().map_err(|e| e.to_string())?, expected)?;
    let len = len.min(MAX_READ).min(expected.size.saturating_sub(offset));
    let mut out = vec![0; len as usize];
    file.read_exact_at(&mut out, offset).map_err(|e| e.to_string())?;
    Ok(out)
}

fn patch_local(path: &str, runs: &[(u64, Vec<u8>)], expected: &Version) -> Result<Version, String> {
    let file = OpenOptions::new().write(true).open(path).map_err(|e| e.to_string())?;
    check(&file.metadata().map_err(|e| e.to_string())?, expected)?;
    for (offset, bytes) in runs {
        file.write_all_at(bytes, *offset).map_err(|e| e.to_string())?;
    }
    file.sync_all().map_err(|e| e.to_string())?;
    version_of(&file.metadata().map_err(|e| e.to_string())?)
}

fn remote_version(r: &Remote) -> Result<Version, RemoteError> {
    match r.stat(&[&r.path])?.first() {
        Some(Some((mtime_ms, size))) => Ok(Version { mtime_ms: *mtime_ms, size: *size }),
        _ => Err(RemoteError::Failed("No such file".to_string())),
    }
}

/// The whole of a remote file with the changes in it.
fn patched_remote(r: &Remote, changes: &[Change], expected: &Version) -> Result<Vec<u8>, String> {
    if !same(&remote_version(r)?, expected) {
        return Err(CHANGED.to_string());
    }
    let mut data = r.read()?;
    for (offset, bytes) in decode(changes, data.len() as u64)? {
        data[offset as usize..][..bytes.len()].copy_from_slice(&bytes);
    }
    Ok(data)
}

/// Part of a file, as raw bytes rather than JSON.
#[tauri::command]
pub async fn hex_read(path: String, offset: u64, len: u64, version: Version) -> Result<tauri::ipc::Response, String> {
    let bytes = remote::blocking(move || {
        if !remote::is_remote(&path) {
            return read_local(&path, offset, len, &version);
        }
        let len = len.min(MAX_READ).min(version.size.saturating_sub(offset));
        let bytes = remote::parse(&path)?.read_range(offset, len)?;
        if bytes.len() as u64 != len {
            return Err(CHANGED.to_string());
        }
        Ok(bytes)
    })
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Put changed bytes into a file. Returns the version this makes.
#[tauri::command]
pub async fn hex_save(path: String, changes: Vec<Change>, version: Version) -> Result<Version, String> {
    remote::blocking(move || {
        if !remote::is_remote(&path) {
            return patch_local(&path, &decode(&changes, version.size)?, &version);
        }
        let r = remote::parse(&path)?;
        r.write(&patched_remote(&r, &changes, &version)?)?;
        Ok(remote_version(&r)?)
    })
    .await
}

/// Write a copy with the changes in it; the file itself stays as it is.
#[tauri::command]
pub async fn hex_save_copy(path: String, target: String, changes: Vec<Change>, version: Version) -> Result<(), String> {
    remote::blocking(move || {
        if remote::is_remote(&path) {
            let data = patched_remote(&remote::parse(&path)?, &changes, &version)?;
            return std::fs::write(&target, data).map_err(|e| e.to_string());
        }
        copy_local(&path, &target, &decode(&changes, version.size)?, &version)
    })
    .await
}

fn copy_local(path: &str, target: &str, runs: &[(u64, Vec<u8>)], expected: &Version) -> Result<(), String> {
    check(&std::fs::metadata(path).map_err(|e| e.to_string())?, expected)?;
    // Beside the target first: it is only replaced by a complete copy.
    let part = format!("{target}.neopad-part");
    let made = std::fs::copy(path, &part).map_err(|e| e.to_string()).and_then(|_| {
        // The copy of a read-only file is read-only too.
        let mode = std::fs::metadata(&part).map_err(|e| e.to_string())?.permissions();
        let mode = std::fs::Permissions::from_mode(mode.mode() | 0o200);
        std::fs::set_permissions(&part, mode).map_err(|e| e.to_string())?;
        let copy = OpenOptions::new().write(true).open(&part).map_err(|e| e.to_string())?;
        if copy.metadata().map_err(|e| e.to_string())?.len() != expected.size {
            return Err(CHANGED.to_string());
        }
        for (offset, bytes) in runs {
            copy.write_all_at(bytes, *offset).map_err(|e| e.to_string())?;
        }
        std::fs::rename(&part, target).map_err(|e| e.to_string())
    });
    if made.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    made
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn temp(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!("neopad-hex-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("f.bin").to_string_lossy().into_owned()
    }

    fn version(path: &str) -> Version {
        version_of(&std::fs::metadata(path).unwrap()).unwrap()
    }

    #[test]
    fn reads_parts() {
        let p = temp("read");
        std::fs::write(&p, (0..=255u8).collect::<Vec<_>>()).unwrap();
        let v = version(&p);
        assert_eq!(read_local(&p, 0, 3, &v).unwrap(), [0, 1, 2]);
        assert_eq!(read_local(&p, 254, 100, &v).unwrap(), [254, 255]);
        assert!(read_local(&p, 256, 10, &v).unwrap().is_empty());
        assert!(read_local(&p, u64::MAX, 10, &v).unwrap().is_empty());
    }

    #[test]
    fn changes_bytes_in_place() {
        use std::os::unix::fs::MetadataExt;
        let p = temp("patch");
        std::fs::write(&p, b"0123456789").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o754)).unwrap();
        let before = std::fs::metadata(&p).unwrap();
        let changes = [Change { offset: 0, data: b64(b"\0") }, Change { offset: 8, data: b64(b"\xffZ") }];
        let v = patch_local(&p, &decode(&changes, 10).unwrap(), &version(&p)).unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"\x001234567\xffZ");
        assert!(same(&v, &version(&p)));
        let after = std::fs::metadata(&p).unwrap();
        assert_eq!((before.ino(), before.mode()), (after.ino(), after.mode()));
    }

    #[test]
    fn leaves_another_version_alone() {
        let p = temp("version");
        std::fs::write(&p, b"first").unwrap();
        let old = version(&p);
        std::fs::write(&p, b"second!").unwrap();
        assert_eq!(read_local(&p, 0, 5, &old).unwrap_err(), CHANGED);
        assert_eq!(patch_local(&p, &[(0, vec![1])], &old).unwrap_err(), CHANGED);
        assert!(copy_local(&p, &format!("{p}.copy"), &[], &old).is_err());
        assert_eq!(std::fs::read(&p).unwrap(), b"second!");
        assert!(!std::path::Path::new(&format!("{p}.copy")).exists());
    }

    #[test]
    fn never_grows_the_file() {
        for offset in [9, 10, u64::MAX] {
            assert!(decode(&[Change { offset, data: b64(b"ab") }], 10).is_err());
        }
        assert!(decode(&[Change { offset: 8, data: b64(b"ab") }], 10).is_ok());
    }

    #[test]
    fn copies_with_changes() {
        let p = temp("copy");
        std::fs::write(&p, b"0123456789").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o444)).unwrap();
        let target = format!("{p}.copy");
        std::fs::write(&target, b"old and longer than the new one").unwrap();
        copy_local(&p, &target, &[(1, b"AB".to_vec())], &version(&p)).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"0AB3456789");
        assert_eq!(std::fs::read(&p).unwrap(), b"0123456789");
        assert!(!std::path::Path::new(&format!("{target}.neopad-part")).exists());
    }

    /// Needs the test server, see DEVELOPER.md.
    #[test]
    #[ignore]
    fn works_over_ssh() {
        let base = std::env::var("NEOPAD_TEST_SSH_URL").expect("NEOPAD_TEST_SSH_URL");
        let mut r = remote::parse(&base).unwrap();
        r.path = format!("{}/hex view 'test'.bin", r.path);
        let data: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
        r.write(&data).unwrap();
        let v = remote_version(&r).unwrap();
        assert_eq!(v.size, 100_000);
        assert_eq!(r.read_range(70_000, 5_000).unwrap(), data[70_000..75_000]);
        assert_eq!(r.read_range(99_999, 1).unwrap(), data[99_999..]);
        let changed = patched_remote(&r, &[Change { offset: 99_999, data: b64(&[7]) }], &v).unwrap();
        assert_eq!((changed.len(), changed[99_999], &changed[..99_999]), (100_000, 7, &data[..99_999]));
        assert!(patched_remote(&r, &[], &Version { size: 1, ..v }).is_err());
        r.run("rm -f \"$1\"", &[&r.path], None).unwrap();
    }
}
