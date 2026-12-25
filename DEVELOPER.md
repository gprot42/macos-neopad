# NeoPad — Developer Notes

## Architecture Overview

| Layer | Technology |
|-------|-----------|
| Frontend | TypeScript, Vite, Monaco Editor |
| Backend | Rust, Tauri v2 |
| Build | Bun, `cargo tauri build` |
| Packaging | macOS `.app` bundle + DMG |

---

## Build & Run

```bash
# Development server
./start.sh

# Type-check only (no emit)
bunx tsc --noEmit

# Rust compile check
cargo check --manifest-path src-tauri/Cargo.toml
```

Version is the single source of truth in `version.md`. The `scripts/

---

## Production Build — Sign, Notarize & Install

Every production release goes through a single script that handles the full pipeline:

```
build → sign → notarize → install to /Applications → create DMG
```

### Quick start

Create a personal wrapper script (already in `.gitignore` to protect credentials):

```bash
# scripts/run-build-sign-install.sh
./scripts/02-build-sign-install.sh \
  --identity "Developer ID Application: Your Name (TEAMID)" \
  --apple-id "you@email.com" \
  --team-id "ABCD123456" \
  --password "xxxx-xxxx-xxxx-xxxx"
```

Then run:

```bash
./scripts/run-build-sign-install.sh
```

### `02-build-sign-install.sh` — full reference

```
Usage:
  ./scripts/02-build-sign-install.sh \
    --identity   "Developer ID Application: Your Name (TEAMID)"  # required
    --apple-id   "you@email.com"                                 # required for notarize
    --team-id    "ABCD123456"                                     # required for notarize
    --password   "xxxx-xxxx-xxxx-xxxx"                           # app-specific password
```

**Skip flags** for partial runs:

| Flag | Effect |
|------|--------|
| `--skip-build` | Sign/notarize/install an already-built bundle |
| `--skip-notarize` | Build + sign + install without notarizing |
| `--skip-install` | Build + sign + notarize but skip copying to /Applications |
| `--skip-dmg` | Skip DMG creation |

### Updates depend on the release

The in-app updater takes the newest GitHub release that is not a draft or prerelease, and installs the `.dmg` attached to it. It accepts only an app with the identifier `com.neopad.editor`, signed by team `8548LNB384` and notarized, whose version matches the tag (`vX.Y.Z`). If the signing team or identifier ever changes, installed copies will refuse the update; change `REQUIREMENT` in `src-tauri/src/update.rs` one release earlier.

### What each step does

| Step | Action |
|------|--------|
| 1 — Build | Runs `sync-version.sh`, `bun run build:vite`, `cargo tauri build` |
| 2 — Sign | Signs nested dylibs/frameworks then the main `.app` with Developer ID + `--options runtime` + `--timestamp` |
| 3 — Notarize | Submits a zip to Apple's Notary Service via `notarytool`, waits for approval, staples the ticket |
| 4 — Install | Removes old `/Applications/NeoPad.app`, copies new bundle, registers with Launch Services, restarts Finder |
| 5 — DMG | Creates a compressed DMG with `hdiutil`, signs it, notarizes it |

### Credentials

- `--identity` — full certificate name from Keychain (find with `security find-identity -v -p codesigning`)
- `--apple-id` — the Apple ID that owns the Developer Program membership
- `--team-id` — 10-character Team ID (visible in the certificate name in parentheses)
- `--password` — app-specific password generated at [appleid.apple.com](https://appleid.apple.com) → App-Specific Passwords

### First-time certificate setup

If you don't have a Developer ID certificate yet, run the interactive setup guide:

```bash
./scripts/01-setup-apple-signing.sh
```

This generates a private key + CSR, opens the Apple Developer Portal, imports the downloaded certificate, and installs the required Apple intermediate CA certificates.

---

## Key Source Files

```
src/
  main.ts                    # App entry point, menu action handler
  editor/
    themes.ts                # Monaco theme definitions (light, dark, tokyo-night, mariana)
    apply-theme.ts           # Applies a theme (built-in or plugin) to the whole window
    split-view.ts            # Second editor pane beside the main one
  plugins/                   # VS Code extension support — see "Plugins" below
  file/
    file-ops.ts              # Open/save/close, .docx conversion via mammoth
    session-recovery.ts      # Auto-save unsaved content to temp files
    disk-watch.ts            # Poll open files for outside changes; reload or show conflict banner
    encoding.ts              # Encoding list; read/write text in a given encoding (via Rust)
    encoding-picker.ts       # Status bar menu: Reopen / Save with Encoding
    window-state.ts          # Save/restore window position on quit/launch
  hex/                       # Hex view: a tab shows its file's bytes instead of its text
    hex-doc.ts               # Bytes read in pages, unsaved changes, undo, search
    hex-view.ts              # The pane: drawing the rows on screen, keyboard, mouse, find
    hex-ops.ts               # Open as hex, switch between hex and text, save
  remote/
    paths.ts                 # ssh:// path helpers
    remote.ts                # Open Remote Folder dialog, connecting and sign-in
    ports.ts                 # Port forwarding dialog
  project/
    project.ts               # Open folder state, persistence, opening files in tabs
    sidebar.ts               # File tree (with file management and Git marks) and Find in Files sidebar
  git/
    git.ts                   # Git status of the open folder: changed files, branch
    gutter.ts                # Change markers beside lines that differ from the last commit
    diff.ts                  # Line diff (Myers) behind the change markers
    diff-view.ts             # Show Changes: last commit beside the current text
    panel.ts                 # Git view of the sidebar: stage, commit, discard, branches
    history.ts               # History window: commits, their files, and the diff of each
    blame.ts                 # Line authors
  lsp/                       # Language servers (the processes are run by src-tauri/src/lsp.rs)
    client.ts                # JSON-RPC connection to one server
    lsp.ts                   # Sessions, document sync, editor features, commands, status
    glob.ts                  # File patterns: which changes on disk a server wants to hear of (src-tauri/src/lsp_watch.rs)
    edits.ts                 # Applies a rename to open tabs and to files on disk
    results.ts               # Code view of the sidebar: problems and references
    trust.ts                 # Folders in which servers may run
  update/
    update.ts                # Update check, notices (src-tauri/src/update.rs downloads and verifies)
  commands/
    palette.ts               # Command palette
    shortcuts.ts             # Menu commands and their shortcuts; the Keyboard Shortcuts dialog
    quick-open.ts            # Go to File palette
  markdown/
    preview.ts               # Live Markdown preview pane
    formatting.ts            # Bold/italic/heading shortcuts
    lists.ts                 # Auto-continue lists, checkbox toggle
    tables.ts                # Table insertion, tab navigation
    outline.ts               # Heading outline sidebar
    export.ts                # Export to HTML / PDF
    stats.ts                 # Word count, reading time
    lint.ts                  # Markdown linting (duplicate headings, broken refs)
    content-assist.ts        # Emoji shortcodes, paste-URL-as-link
  settings/
    settings-store.ts        # Persist settings to localStorage
    sync.ts                  # Settings and plugin sync through a cloud-synced folder
    settings-panel.ts        # Settings UI
  styles/
    main.css                 # App chrome styles
    markdown.css             # Preview pane + toolbar styles
    themes.css               # CSS variable definitions per theme

src-tauri/
  src/lib.rs                 # Rust entry point, Tauri commands, native menu
  src/plugins.rs             # Plugins folder: list, confined reads, .vsix install, Open VSX download
  src/encoding.rs            # Encoding detection, decode and encode for text files
  src/hex.rs                 # Hex view: read part of a file, write changed bytes in place
  src/project.rs             # Folder support: directory listing, .gitignore-aware file list and search, create/rename/delete
  src/git.rs                 # Read-only Git: status, branch, a file at the last commit (local and over SSH)
  src/remote.rs              # Files on other machines over SSH (ssh:// paths), via the system ssh
  src/web.rs                 # Open URL: https download via curl, GitHub/GitLab link rewriting
  src/sync.rs                # Finds cloud folders; reads and writes the synced settings file
  Info.plist                 # Custom plist keys (CFBundleDocumentTypes, UTImportedTypeDeclarations)
  tauri.conf.json            # Tauri config (bundle ID, fileAssociations, window defaults)
  Cargo.toml                 # Rust dependencies
```

---

## .docx / .doc Support

Files are converted to Markdown for editing using [mammoth](https://github.com/mwilliamson/mammoth.js).

### Reading pipeline

1. Rust command `read_file_bytes` returns the file as a base64 string (bypasses Tauri FS scope restrictions for files opened outside the dialog).
2. Frontend decodes base64 with `atob()` → `Uint8Array`.
3. `mammoth.convertToHtml()` produces HTML.
4. `extractEmbeddedImages()` saves any base64-embedded images to `{docDir}/images/image_N.ext` and replaces data-URI `<img>` tags with relative file references.
5. `htmlToMarkdownLike()` converts HTML to Markdown for display in Monaco.

### Why `read_file_bytes` instead of the FS plugin

Tauri's `@tauri-apps/plugin-fs` `readFile()` / `readTextFile()` only works on paths that were opened through the Tauri file-dialog picker (FS scope restriction). Files received via "Open With" / deep-link land outside that scope and silently fail. The Rust command bypasses scope entirely.

### Saving

Saving back to `.docx` uses the `docx` npm package to reconstruct a Word document from the edited Markdown content.

---

## File Association & "Open With" (macOS)

### How it is configured

- `src-tauri/tauri.conf.json` → `bundle.fileAssociations` declares extensions (`.docx`, `.doc`, `.md`, `.txt`, etc.) using the native Tauri v2 mechanism, which generates `CFBundleDocumentTypes` entries in the app's `Info.plist`.
- `src-tauri/Info.plist` (custom template merged by Tauri bundler) adds `UTImportedTypeDeclarations` for `.docx` and `.doc` UTIs, which are required by modern macOS for the "Open With" menu.

### "Open With" not appearing in Finder — known limitation

**Root cause:** macOS Gatekeeper blocks ad-hoc signed apps (signed with `codesign --sign -`) from appearing in Finder's "Open With" submenu. `spctl --assess` returns `rejected` for ad-hoc signatures.

**What works:**
- `open -a "NeoPad" /path/to/file.docx` (terminal)  
- Finder → right-click file → "Open With" → "Other…" → select `/Applications/NeoPad.app`  
- Finder right-click → **Quick Actions** → **"Open with NeoPad"** (Automator service installed at `~/Library/Services/Open with NeoPad.workflow`)
- The deep-link plugin receives the file path correctly once the app is launched via any of the above methods

**Permanent fix:** Sign the app with a valid Apple Developer ID certificate:

```bash
# In scripts/build-dmg.sh, set SIGNING_IDENTITY to your cert name, e.g.:
SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"

# Then build:
bun run build
```

After proper signing, the app will pass `spctl --assess` and appear in Finder's "Open With" submenu automatically.

### File-open routing (single-instance)

1. `tauri-plugin-single-instance` prevents a second process from launching.
2. `tauri-plugin-deep-link` registers `application:openURLs:` and `application:openFile:` Apple Event handlers.
3. `on_open_url` converts file URLs to paths, adds them to the Tauri FS scope, and emits an `open-files` event to the frontend.
4. The frontend `main.ts` listener calls `openFileByPath()` for each path.
5. `RunEvent::Opened` arm is intentionally empty (would cause double-open if active).

---

## Code Signing

The app is signed with a **Developer ID Application** certificate and notarized via Apple's Notary Service. This is handled automatically by `scripts/02-build-sign-install.sh` — see the **Production Build** section above.

A notarized app:
- Passes `spctl --assess` with `source=Notarized Developer ID`
- Appears in Finder's "Open With" submenu
- Launches without Gatekeeper prompts

---

## Bundle Identifier

The bundle identifier is `com.neopad.editor`.

> **Note:** An earlier version used `com.neopad.editor`. This caused Tauri build warnings because `.app` is reserved as a macOS bundle extension, and also confused Launch Services. If you see stale entries for `com.neopad.editor` in the LS database, unregister them:
>
> ```bash
> /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister \
>   -u "/path/to/old/NeoPad.app"
> ```

---

## Hex View

A file has one tab. While `tab.hex` is set, the tab shows bytes: the `HexDoc` is what is edited and saved, and
`tab.model` is out of date or empty. Code that reads or writes `tab.model` must leave such tabs alone. Two things
do most of that: `tab.language` is `'hex'`, so nothing meant for a language applies, and `setEditorModel` gives the
text editor no model. Unsaved changes are settled before a tab switches between text and bytes.

Bytes are replaced, never inserted or removed. Every read and write names the version of the file (size and
modification time) it is about, and Rust refuses if the file is another one by now. Over SSH, saving sends the
whole file, so there files over 32 MB are read-only.

---

## Session Recovery

Unsaved tabs are auto-saved every 30 seconds to:

```
~/Library/Application Support/com.neopad.editor/recovery/
```

On next launch, any recovery files are offered for restoration. This prevents data loss if the app crashes or is force-quit.

## Window State

Window position and size are saved to `localStorage` on every move/resize and on close (with a 1-second timeout to prevent blocking quit). Restored on next launch. The feature can be disabled in Settings → General → "Restore window position on launch".

---

## Printing

Printing uses `window.print()` targeting a hidden iframe containing the rendered preview HTML. Requires the `core:webview:allow-print` capability, which is declared in `src-tauri/capabilities/default.json`.

Print CSS (`@media print`) strips tab headers, forces black text, and shows only the editor content.

---

## Themes

| Theme | Description |
|-------|-------------|
| Light | Clean light theme with good contrast |
| Dark | VS Code-style dark theme |
| Tokyo Night | Official Tokyo Night palette |
| Mariana | Sublime Text Mariana palette |

Themes are defined as CSS variables in `src/styles/themes.css` and as Monaco token rules in `src/editor/themes.ts`.
Plugins can add more (see below); `settings.theme` then holds a plugin theme id such as `neopad.sample-themes/Nebula`.

---

## Plugins

NeoPad installs **VS Code extensions** but only uses their data — it never runs extension code.
Open with **NeoPad → Plugins…** (⌘⇧X).

| Contribution point | What NeoPad does with it | Module |
|---|---|---|
| `themes` | Converts to a Monaco theme, plus CSS variables for the chrome, the xterm palette and the Markdown preview | `plugins/vscode-theme.ts` |
| `grammars` | TextMate grammars via `vscode-textmate` + `vscode-oniguruma` (WASM) | `plugins/textmate.ts` |
| `languages` | Language ids, file extensions/filenames, `language-configuration.json` | `plugins/language-config.ts`, `editor/languages.ts` |
| `snippets` | VS Code snippet files → completion items | `plugins/snippets.ts` |

Anything else (`commands`, `keybindings`, `iconThemes`, `main`/`browser` code…) is listed as unused in the panel.
An install that contributes nothing usable is removed again straight away.

- **Storage:** `~/Library/Application Support/com.neopad.editor/plugins/<publisher>.<name>-<version>/`, the same
  layout as VS Code. Disabled plugins are listed in `settings.disabledPlugins`.
- **Sources:** a `.vsix` file, or Open VSX (searched from the webview; downloaded by Rust with `curl`, https-only,
  checked against the published SHA-256).
- **Built-in sample:** `src/plugins/builtin/neopad.sample-themes/` is bundled and copied into the plugins folder
  on first launch only (`.seeded.json` records it), so uninstalling it sticks. Add more in `builtin/index.ts`.
- **Untrusted input:** Rust confines every read to the plugin's folder (symlinks included) and caps `.vsix`
  extraction; every colour is parsed and re-serialised as hex before reaching CSS; plugin text is rendered
  with `textContent`; grammars get a per-line time limit.
- **Startup:** the active plugin theme is snapshotted to localStorage so it paints before plugins finish loading.
- **Testing in a browser:** `bun run dev:vite` serves the built-in plugin read-only, so the panel and themes work
  without Tauri (installing doesn't). Rust tests: `cd src-tauri && cargo test --lib plugins`.

---

## Known Issues

| Issue | Status | Notes |
|-------|--------|-------|
| "Open With" not in Finder menu | Open | Requires Developer ID signing — see above |
| App quit may hang briefly | Mitigated | `onCloseRequested` has 1s timeout on `captureState()` |
| Large .docx files slow to open | Open | mammoth conversion is synchronous; large files block UI briefly |
| Embedded images in .docx shown as paths | By design | Images extracted to `{docDir}/images/` folder; preview pane renders them |
| Print output may show grey text | Partial | `@media print` forces black but WKWebView quirks may persist |

## Testing the SSH support

The tests that need a server are ignored by default. Point them at any host you
can reach without a prompt, and at a scratch folder on it containing
`readme.md`, `sub/main.rs` (both mentioning "needle" as in the test), a link
`linkdir` to `sub`, and `node_modules/x/i.js`:

```bash
NEOPAD_TEST_SSH_URL=ssh://myhost/tmp/neopad-test cargo test --lib -- --include-ignored --test-threads=1
```

`NEOPAD_SSH_CONFIG` makes NeoPad (and the tests) use that file instead of
`~/.ssh/config`.
