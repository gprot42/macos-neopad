# NeoPad

A fast, tabbed text and code editor for macOS. NeoPad is built on the Monaco editor (the engine inside VS Code) with a native Rust back end, and adds the things a plain editor usually lacks: project folders, Git, remote editing over SSH, a terminal, Markdown preview and encrypted notes.

## Install

1. Download the latest `NeoPad-x.y.z-signed.dmg` from the [Releases page](https://github.com/gprot42/macos-neopad/releases).
2. Open it and drag NeoPad to Applications.

The app is signed and notarized by Apple. It is built for Apple Silicon Macs.

## Features

### Editing

- Monaco editor with multi-cursor editing and syntax highlighting for 50+ languages
- Unlimited tabs, reorderable by dragging, with Reopen Closed Tab (⇧⌘T)
- **Split view** (⌘\\): a second pane showing the same file or another tab
- Find and replace with regular expressions (⌘F / ⌘H)
- Word wrap at 70, 72 or 80 columns, or a custom width
- Text encodings: files that are not UTF-8 are detected, shown in the status bar and saved back the way they were found; reopen or save with a different encoding from the status bar
- **Hex view** (⇧⌘H): the bytes of any file, whatever its size, beside their characters. Type over bytes, find text or bytes, go to an offset. Bytes are replaced, never added or removed. Files that are not text open this way by themselves
- **Command Palette** (⇧⌘P): every command in one searchable list, with its shortcut

### Folders and projects

- **Open Folder** (⌥⌘O) for a file-tree sidebar (⇧⌘B)
- **File management in the tree**: right-click for New File, New Folder, Rename, Copy Path, Reveal in Finder and Move to Trash
- **Drag and drop** in the tree to move files and folders; open tabs follow
- **Go to File** (⌘T): jump to any file in the folder by typing part of its name
- **Find in Files** (⇧⌘F), with match-case and regular-expression options, skipping anything in `.gitignore`
- **Replace in Files**: replace every match across the listed files, or in one file at a time. It asks first and keeps each file's encoding and line endings

### Code intelligence

- **Go to Definition** (F12 or ⌘-click), **Find References** (⇧F12), **Rename Symbol** across the project (F2) and **Go Back** (⌃-)
- Hover information, completion and parameter hints
- Errors and warnings underlined as you type, and a **Problems** list for the whole folder (⇧⌘M)
- For Rust, Python, Go, C, C++ and Swift, through the language server installed on your Mac (`rust-analyzer`, `pyright`, `gopls`, `clangd`, `sourcekit-lsp`). NeoPad does not install them, and asks before starting one in a folder, since a server can run the project's own code. Local folders only

### Git

- The file tree marks modified, added, untracked, deleted and conflicted files; the status bar shows the branch
- Coloured bars beside lines that differ from the last commit, updated as you type
- **Show Changes** (⌥⌘D): the last commit beside the current text
- **Source Control view** (⌃⇧G): stage and unstage files, commit, discard a file's changes, switch branch and create a branch. Anything destructive asks first
- **Push, pull and fetch**, with the number of commits waiting each way; **stash** to put changes aside and bring them back

- **History** of the repository or of one file (followed through renames), with what each commit changed
- **Line authors**: who last changed the current line, at the end of the line (View → Toggle Line Authors)

### Remote work over SSH

- **Open Remote Folder** (⌥⇧⌘O): browse, open, edit and save files on another machine. The tree, Go to File, Find and Replace in Files, file management and Git all work there too
- Uses the Mac's own `ssh`, so `~/.ssh/config`, keys, the agent and jump hosts all apply
- **Remote terminal**: with a remote folder open, the terminal panel is a shell on that host
- **Port forwarding**: make a port on the remote host reachable as `localhost` on your Mac
- **Open URL** (⇧⌘U): open a text file from an https address; links to a file's page on GitHub, GitLab or a gist are followed to the file itself

### Terminal

- Integrated terminal panel (⌃\`), opening in the current folder

### Markdown and documents

- Live preview (⇧⌘V) with scroll sync and Mermaid diagrams
- Formatting toolbar, list and table editing, and a document outline (⇧⌘O)
- Word count and reading time in the status bar
- Open and save Word documents (`.docx`), edited as Markdown
- Export to HTML (⇧⌘E) and PDF; Print (⌘P)

### Safety

- **External change detection**: a file changed by another program reloads on its own, or offers a choice if you have unsaved edits
- **Auto Save** (Settings): off, after you stop typing, or when you switch tab or app
- **Session recovery**: every open tab, including unsaved text, is restored on the next launch, and quitting saves the very latest text first
- **Encrypted notes**: save a tab as a password-protected `.neo` file, lock tabs, and auto-lock after inactivity

### Customising

- Four built-in themes: Light, Dark, Tokyo Night and Mariana
- **Plugins** (⇧⌘X): install VS Code extensions from a `.vsix` file or Open VSX. NeoPad uses their themes, syntax grammars, snippets and language settings, and never runs extension code
- **Settings sync between Macs**: preferences and plugins kept in step through iCloud Drive, Google Drive, Dropbox, OneDrive or any folder you choose
- **Editor settings**: font and size, line height, line numbers, minimap, visible whitespace, indent guides, indentation and wrap column
- **On save**: optionally trim trailing whitespace and end the file with a line break
- **Keyboard shortcuts**: rebind any menu command (Settings → Change Keyboard Shortcuts…)
- **Stay on Top** (⌃⌘T)

### macOS integration

- Native menu bar and shortcuts
- **Updates** from inside the app (NeoPad → Check for Updates…), accepted only if signed by NeoPad's developer and notarized by Apple
- "Open With" for text, Markdown, Word, CSV and common source files; files opened from Finder load as tabs in the running app
- Window position and size restored on launch

## Privacy

NeoPad has no telemetry and no account. It contacts the network only for things you set in motion: checking for updates (daily only if you agree to it; it asks GitHub for the newest version and sends nothing about you), opening a URL, searching or installing plugins from Open VSX (including plugins brought over by settings sync), connecting to your own SSH hosts, and showing web images that a Markdown document links to in the preview.

## Building from source

See [DEVELOPER.md](DEVELOPER.md) for the architecture, the development server and the build, sign and notarize pipeline. The full change history is in [version.md](version.md).
