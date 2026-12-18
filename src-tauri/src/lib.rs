use std::process::Command;
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_fs::FsExt;

mod encoding;
mod git;
mod plugins;
mod project;
mod pty;
mod remote;
mod sync;
mod web;

struct PendingFiles(Mutex<Vec<String>>);

/// Register the app bundle with macOS Launch Services so file type
/// handlers (.doc, .docx, .txt, .csv, etc.) are available in "Open With".
fn register_with_launch_services() {
    // Get the path to our .app bundle
    let exe = std::env::current_exe().unwrap_or_default();
    // Executable is at <Bundle>/Contents/MacOS/<name>, so .app is 3 levels up
    if let Some(app_bundle) = exe
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
    {
        if app_bundle.extension().map_or(false, |ext| ext == "app") {
            let _ = Command::new("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister")
                .arg("-f")
                .arg(app_bundle)
                .output();
        }
    }
}

#[tauri::command]
fn get_pending_files(state: tauri::State<PendingFiles>, app: tauri::AppHandle) -> Vec<String> {
    let mut pending = state.0.lock().unwrap();
    let files: Vec<String> = pending.drain(..).collect();
    let fs_scope = app.fs_scope();
    for path in &files {
        let _ = fs_scope.allow_file(path);
    }
    files
}

use base64::Engine;

#[tauri::command]
fn append_log(lines: String) {
    let log_dir = dirs::home_dir()
        .unwrap_or_default()
        .join("Library/Logs/NeoPad");
    let _ = std::fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("neopad.log");
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true).append(true).open(&log_path)
    {
        let _ = f.write_all(lines.as_bytes());
    }
}

#[tauri::command]
async fn read_file_bytes(path: String) -> Result<String, String> {
    let data = remote::read_any(path).await?;
    Ok(base64::engine::general_purpose::STANDARD.encode(&data))
}

/// Write a file from base64. Used for binary formats (.docx) on remote hosts;
/// local files are written through the fs plugin.
#[tauri::command]
async fn write_file_bytes(path: String, data: String) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| e.to_string())?;
    remote::write_any(path, bytes).await
}

#[tauri::command]
async fn read_file_text(path: String) -> Result<String, String> {
    let label = path.clone();
    let data = remote::read_any(path).await?;
    String::from_utf8(data).map_err(|_| format!("Failed to read {label}: it is not UTF-8 text"))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FileStat {
    /// Negative when the file could not be looked at (its host is unreachable).
    mtime_ms: f64,
    size: u64,
}

fn local_stat(path: &str) -> Option<FileStat> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    Some(FileStat {
        mtime_ms: mtime.as_secs_f64() * 1000.0,
        size: meta.len(),
    })
}

/// Modification time and size of each path, or `None` where there is no such
/// file. The frontend polls this to notice files changed outside NeoPad.
/// Paths may be `ssh://` URLs; those of one host are looked at in one go.
#[tauri::command]
async fn file_stats(paths: Vec<String>) -> Vec<Option<FileStat>> {
    if !paths.iter().any(|p| remote::is_remote(p)) {
        return paths.iter().map(|p| local_stat(p)).collect();
    }
    tauri::async_runtime::spawn_blocking(move || {
        const UNKNOWN: FileStat = FileStat { mtime_ms: -1.0, size: 0 };
        let mut out: Vec<Option<FileStat>> = Vec::with_capacity(paths.len());
        // host -> (remote, indexes into `paths`)
        let mut hosts: Vec<(remote::Remote, Vec<usize>, Vec<String>)> = Vec::new();
        for (i, path) in paths.iter().enumerate() {
            match remote::Remote::parse(path) {
                None => out.push(local_stat(path)),
                Some(Err(_)) => out.push(None),
                Some(Ok(r)) => {
                    out.push(Some(UNKNOWN));
                    let base = r.base();
                    match hosts.iter_mut().find(|(h, _, _)| h.base() == base) {
                        Some((_, idx, files)) => {
                            idx.push(i);
                            files.push(r.path);
                        }
                        None => hosts.push((r.clone(), vec![i], vec![r.path])),
                    }
                }
            }
        }
        for (host, idx, files) in hosts {
            let refs: Vec<&str> = files.iter().map(String::as_str).collect();
            if let Ok(stats) = host.stat(&refs) {
                for (slot, stat) in idx.into_iter().zip(stats) {
                    out[slot] = stat.map(|(mtime_ms, size)| FileStat { mtime_ms, size });
                }
            }
        }
        out
    })
    .await
    .unwrap_or_default()
}

/// The View → Stay on Top menu item, kept so its checkmark can follow the window.
struct StayOnTopItem(CheckMenuItem<tauri::Wry>);

/// Keep the main window above other apps' windows (or stop), and tick the
/// menu item to match.
fn apply_stay_on_top(app: &tauri::AppHandle, on: bool) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_always_on_top(on);
    }
    if let Some(item) = app.try_state::<StayOnTopItem>() {
        let _ = item.0.set_checked(on);
    }
}

/// Called by the frontend at startup to restore the saved Stay on Top setting.
#[tauri::command]
fn set_stay_on_top(app: tauri::AppHandle, on: bool) {
    apply_stay_on_top(&app, on);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_single_instance::init(|_app, _args, _cwd| {
            // Second instance detected — handled by deep-link plugin instead
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(PendingFiles(Mutex::new(Vec::new())))
        .manage(pty::PtyState::default())
        .invoke_handler(tauri::generate_handler![
            get_pending_files,
            read_file_bytes,
            read_file_text,
            write_file_bytes,
            file_stats,
            remote::remote_connect,
            remote::remote_hosts,
            remote::remote_is_connected,
            remote::remote_forward,
            remote::remote_unforward,
            remote::open_localhost,
            web::fetch_url,
            sync::sync_locations,
            sync::sync_read,
            sync::sync_write,
            set_stay_on_top,
            encoding::read_text_file,
            encoding::write_text_file,
            append_log,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            plugins::plugins_list,
            plugins::plugins_read_text,
            plugins::plugins_read_base64,
            plugins::plugins_install_vsix,
            plugins::plugins_install_openvsx,
            plugins::plugins_uninstall,
            plugins::plugins_reveal,
            plugins::plugins_seed,
            project::project_open,
            project::project_read_dir,
            project::project_list_files,
            project::project_search,
            project::project_create,
            project::project_rename,
            project::project_delete,
            project::project_reveal,
            git::git_status,
            git::git_head_file,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_commit,
            git::git_branches,
            git::git_switch,
            project::project_replace
        ])
        .setup(|app| {
            // Register file type handlers with macOS on every launch
            register_with_launch_services();

            // Handle files opened via macOS "Open With" / file associations
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let urls = event.urls();
                eprintln!("[NeoPad] on_open_url fired: {:?}", urls);
                let paths: Vec<String> = urls
                    .iter()
                    .filter_map(|url| {
                        if url.scheme() == "file" {
                            let p = url.to_file_path()
                                .ok()
                                .map(|p| p.to_string_lossy().into_owned());
                            eprintln!("[NeoPad] resolved path: {:?}", p);
                            p
                        } else {
                            eprintln!("[NeoPad] skipping non-file URL: {}", url);
                            None
                        }
                    })
                    .collect();

                if paths.is_empty() {
                    return;
                }

                // Add files to FS scope
                let fs_scope = handle.fs_scope();
                for path in &paths {
                    let _ = fs_scope.allow_file(path);
                    eprintln!("[NeoPad] added to FS scope: {}", path);
                }

                // ALWAYS store as pending first (so get_pending_files can retrieve them)
                if let Some(state) = handle.try_state::<PendingFiles>() {
                    eprintln!("[NeoPad] storing {} file(s) as pending", paths.len());
                    state.0.lock().unwrap().extend(paths.clone());
                }

                // If window exists, also emit a signal to check pending files
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.set_focus();
                    let handle_clone = handle.clone();
                    std::thread::spawn(move || {
                        // Wait for the webview to be ready
                        std::thread::sleep(std::time::Duration::from_millis(500));
                        eprintln!("[NeoPad] emitting check-pending-files signal");
                        if let Some(w) = handle_clone.get_webview_window("main") {
                            let _ = w.emit("check-pending-files", ());
                        }
                    });
                }
            });

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            let handle = app.handle();

            let new_tab = MenuItemBuilder::with_id("new_tab", "New Tab")
                .accelerator("CmdOrCtrl+N")
                .build(handle)?;
            let open = MenuItemBuilder::with_id("open_file", "Open...")
                .accelerator("CmdOrCtrl+O")
                .build(handle)?;
            let open_url = MenuItemBuilder::with_id("open_url", "Open URL...")
                .accelerator("CmdOrCtrl+Shift+U")
                .build(handle)?;
            let forward_port =
                MenuItemBuilder::with_id("forward_port", "Forward Remote Port...").build(handle)?;
            let open_folder = MenuItemBuilder::with_id("open_folder", "Open Folder...")
                .accelerator("CmdOrCtrl+Alt+O")
                .build(handle)?;
            let open_remote = MenuItemBuilder::with_id("open_remote", "Open Remote Folder (SSH)...")
                .accelerator("CmdOrCtrl+Alt+Shift+O")
                .build(handle)?;
            let close_folder =
                MenuItemBuilder::with_id("close_folder", "Close Folder").build(handle)?;
            let go_to_file = MenuItemBuilder::with_id("go_to_file", "Go to File...")
                .accelerator("CmdOrCtrl+T")
                .build(handle)?;
            let find_in_files = MenuItemBuilder::with_id("find_in_files", "Find in Files...")
                .accelerator("CmdOrCtrl+Shift+F")
                .build(handle)?;
            let toggle_files = MenuItemBuilder::with_id("toggle_files", "Toggle Files Sidebar")
                .accelerator("CmdOrCtrl+Shift+B")
                .build(handle)?;
            let reopen_closed = MenuItemBuilder::with_id("reopen_closed", "Reopen Closed Tab")
                .accelerator("CmdOrCtrl+Shift+T")
                .build(handle)?;
            let save = MenuItemBuilder::with_id("save", "Save")
                .accelerator("CmdOrCtrl+S")
                .build(handle)?;
            let save_as = MenuItemBuilder::with_id("save_as", "Save As...")
                .accelerator("CmdOrCtrl+Shift+S")
                .build(handle)?;
            let close_tab = MenuItemBuilder::with_id("close_tab", "Close Tab")
                .accelerator("CmdOrCtrl+W")
                .build(handle)?;
            let close_all = MenuItemBuilder::with_id("close_all", "Close All")
                .accelerator("CmdOrCtrl+Shift+W")
                .build(handle)?;

            let print = MenuItemBuilder::with_id("print", "Print...")
                .accelerator("CmdOrCtrl+P")
                .build(handle)?;

            let settings = MenuItemBuilder::with_id("settings", "Settings...")
                .accelerator("CmdOrCtrl+,")
                .build(handle)?;
            let plugins = MenuItemBuilder::with_id("plugins", "Plugins...")
                .accelerator("CmdOrCtrl+Shift+X")
                .build(handle)?;

            let find = MenuItemBuilder::with_id("find", "Find...")
                .accelerator("CmdOrCtrl+F")
                .build(handle)?;
            let replace = MenuItemBuilder::with_id("replace", "Replace...")
                .accelerator("CmdOrCtrl+H")
                .build(handle)?;

            let about = MenuItemBuilder::with_id("about", "About NeoPad").build(handle)?;

            let quit = MenuItemBuilder::with_id("quit", "Quit NeoPad")
                .accelerator("CmdOrCtrl+Q")
                .build(handle)?;

            let command_palette = MenuItemBuilder::with_id("command_palette", "Command Palette...")
                .accelerator("CmdOrCtrl+Shift+P")
                .build(handle)?;
            let source_control = MenuItemBuilder::with_id("source_control", "Source Control (Git)")
                .accelerator("Ctrl+Shift+G")
                .build(handle)?;
            let toggle_preview = MenuItemBuilder::with_id("toggle_preview", "Toggle Preview")
                .accelerator("CmdOrCtrl+Shift+V")
                .build(handle)?;
            let toggle_outline = MenuItemBuilder::with_id("toggle_outline", "Toggle Outline")
                .accelerator("CmdOrCtrl+Shift+O")
                .build(handle)?;
            let toggle_terminal = MenuItemBuilder::with_id("toggle_terminal", "Toggle Terminal")
                .accelerator("Ctrl+`")
                .build(handle)?;
            let split_editor = MenuItemBuilder::with_id("split_editor", "Split Editor")
                .accelerator("CmdOrCtrl+\\")
                .build(handle)?;
            let show_changes = MenuItemBuilder::with_id("show_changes", "Show Changes (Git)")
                .accelerator("CmdOrCtrl+Alt+D")
                .build(handle)?;
            let stay_on_top = CheckMenuItemBuilder::with_id("stay_on_top", "Stay on Top")
                .accelerator("Cmd+Ctrl+T")
                .build(handle)?;
            app.manage(StayOnTopItem(stay_on_top.clone()));
            let select_language =
                MenuItemBuilder::with_id("select_language", "Language...").build(handle)?;
            let wrap_70 = MenuItemBuilder::with_id("wrap_70", "70 Columns").build(handle)?;
            let wrap_72 = MenuItemBuilder::with_id("wrap_72", "72 Columns").build(handle)?;
            let wrap_80 = MenuItemBuilder::with_id("wrap_80", "80 Columns").build(handle)?;
            let wrap_off = MenuItemBuilder::with_id("wrap_off", "Off").build(handle)?;
            let wrap_menu = SubmenuBuilder::new(handle, "Word Wrap")
                .item(&wrap_70)
                .item(&wrap_72)
                .item(&wrap_80)
                .separator()
                .item(&wrap_off)
                .build()?;
            let insert_table = MenuItemBuilder::with_id("insert_table", "Insert Table...")
                .accelerator("CmdOrCtrl+Alt+T")
                .build(handle)?;
            let export_html = MenuItemBuilder::with_id("export_html", "Export to HTML...")
                .accelerator("CmdOrCtrl+Shift+E")
                .build(handle)?;
            let export_pdf =
                MenuItemBuilder::with_id("export_pdf", "Export to PDF...").build(handle)?;

            // === App menu (NeoPad) — file operations + settings + quit ===
            let app_menu = SubmenuBuilder::new(handle, "NeoPad")
                .item(&new_tab)
                .separator()
                .item(&open)
                .item(&open_url)
                .item(&open_folder)
                .item(&open_remote)
                .item(&forward_port)
                .item(&close_folder)
                .item(&go_to_file)
                .item(&reopen_closed)
                .separator()
                .item(&save)
                .item(&save_as)
                .separator()
                .item(&close_tab)
                .item(&close_all)
                .separator()
                .item(&print)
                .separator()
                .item(&settings)
                .item(&plugins)
                .separator()
                .item(&quit)
                .build()?;

            // === Edit menu: standard editing + find/replace ===
            let edit_menu = SubmenuBuilder::new(handle, "Edit")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .separator()
                .item(&find)
                .item(&replace)
                .item(&find_in_files)
                .build()?;

            // === View menu: pane toggles ===
            let view_menu = SubmenuBuilder::new(handle, "View")
                .item(&command_palette)
                .separator()
                .item(&toggle_files)
                .item(&source_control)
                .item(&toggle_preview)
                .item(&toggle_outline)
                .item(&split_editor)
                .item(&show_changes)
                .separator()
                .item(&stay_on_top)
                .separator()
                .item(&toggle_terminal)
                .separator()
                .item(&select_language)
                .item(&wrap_menu)
                .build()?;

            // === Markdown menu: markdown-specific insert & export ===
            let markdown_menu = SubmenuBuilder::new(handle, "Markdown")
                .item(&insert_table)
                .separator()
                .item(&export_html)
                .item(&export_pdf)
                .build()?;

            // === Help menu ===
            let help_menu = SubmenuBuilder::new(handle, "Help")
                .item(&about)
                .build()?;

            let menu = MenuBuilder::new(handle)
                .item(&app_menu)
                .item(&edit_menu)
                .item(&view_menu)
                .item(&markdown_menu)
                .item(&help_menu)
                .build()?;

            app.set_menu(menu)?;

            app.on_menu_event(move |app_handle, event| {
                let id = event.id().0.as_str();
                if id == "quit" {
                    // Force quit — std::process::exit ensures immediate shutdown
                    std::process::exit(0);
                }
                if id == "about" {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let version = env!("CARGO_PKG_VERSION");
                        let _ = window.eval(&format!(
                            "window.__menuAction && window.__menuAction('about', '{}')",
                            version
                        ));
                    }
                    return;
                }
                if id == "stay_on_top" {
                    // The checkmark has already flipped; make the window follow
                    // it and let the frontend remember the choice.
                    let on = app_handle
                        .try_state::<StayOnTopItem>()
                        .and_then(|item| item.0.is_checked().ok())
                        .unwrap_or(false);
                    apply_stay_on_top(app_handle, on);
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.eval(&format!(
                            "window.__menuAction && window.__menuAction('stay_on_top', '{}')",
                            on
                        ));
                    }
                    return;
                }
                if let Some(window) = app_handle.get_webview_window("main") {
                    let _ = window.eval(&format!(
                        "window.__menuAction && window.__menuAction('{}')",
                        id
                    ));
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            match event {
                // Handle files opened via macOS "Open With" on cold start
                tauri::RunEvent::Opened { urls } => {
                    eprintln!("[NeoPad] RunEvent::Opened fired: {:?}", urls);
                    let paths: Vec<String> = urls
                        .iter()
                        .filter_map(|url| {
                            if url.scheme() == "file" {
                                url.to_file_path()
                                    .ok()
                                    .map(|p| p.to_string_lossy().into_owned())
                            } else {
                                None
                            }
                        })
                        .collect();

                    if paths.is_empty() {
                        return;
                    }

                    // Add files to FS scope
                    let fs_scope = app_handle.fs_scope();
                    for path in &paths {
                        let _ = fs_scope.allow_file(path);
                        eprintln!("[NeoPad] Opened: added to FS scope: {}", path);
                    }

                    // Store as pending
                    if let Some(state) = app_handle.try_state::<PendingFiles>() {
                        eprintln!("[NeoPad] Opened: storing {} file(s) as pending", paths.len());
                        state.0.lock().unwrap().extend(paths);
                    }

                    // Signal the frontend to check pending files
                    if app_handle.get_webview_window("main").is_some() {
                        let handle = app_handle.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(500));
                            if let Some(w) = handle.get_webview_window("main") {
                                let _ = w.emit("check-pending-files", ());
                            }
                        });
                    }
                }
                tauri::RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::CloseRequested { .. },
                    ..
                } => {
                    // Only exit when the main window is closed.
                    // Tauri may create other internal/short-lived windows whose
                    // CloseRequested should not terminate the application.
                    if label == "main" {
                        eprintln!("[NeoPad] main window CloseRequested — exiting");
                        std::process::exit(0);
                    }
                }
                _ => {}
            }
        });
}
