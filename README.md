<p align="center">
  <img src="icons/icon.png" width="96" alt="Hebdo icon">
</p>

<h1 align="center">Hebdo</h1>

<p align="center">
  A fast, open source note-taking app for macOS, built with Rust and Tauri.<br>
  Your notes are plain Markdown files on disk — no servers, no logins.
</p>

<p align="center">
  <a href="https://hebdo.app"><strong>hebdo.app</strong></a>
</p>

<p align="center">
  <a href="https://github.com/dominik-hurcik/hebdo/releases/latest"><img src="https://img.shields.io/github/v/release/dominik-hurcik/hebdo?label=download&cacheSeconds=3600" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/platform-macOS%2011%2B-lightgrey" alt="macOS 11+">
  <img src="https://img.shields.io/badge/built%20with-Rust%20%2B%20Tauri-orange" alt="Built with Rust and Tauri">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#features">Features</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#use-it-with-ai-agents">AI agents</a> ·
  <a href="#build-from-source">Build from source</a>
</p>

<p align="center">
  <img src="docs/light.png" alt="Hebdo showing a page with to-dos, a table, a callout and a code block">
</p>

## Why Hebdo

Most note apps ship a full browser engine, sync servers and a database. Hebdo doesn't.

- **12 MB download.** Tauri uses WebKit, the web engine already in macOS, so there is no bundled Chromium.
- **Rust for the app, plain JavaScript for the editor.** Rust runs the native window and all file access: saving, renaming, moving, Trash and search. The note editor is plain JavaScript and CSS with no framework. Sketches use Excalidraw, which loads only when you open one.
- **No database, no account, no tracking.** Hebdo goes online only if you ask it to check for updates, or if you embed a web page in a sketch. Every page is a `.md` file in `~/Documents/Hebdo` (or any folder you choose in Settings). Folders in the sidebar are real folders on disk.
- **Your files stay readable.** Open them in any editor, put them in Git, or sync them with iCloud Drive or Dropbox.

## Features

- Type `/` for headings, bulleted, numbered and to-do lists, tables, code blocks, quotes, callouts and dividers.
- Markdown shortcuts as you type: `# `, `- `, `1. `, `[] `, `> `, three backticks, `---`. `**bold**`, `*italic*`, `` `code` ``, `~~strike~~` and `[text](address)` turn into formatting when you type the next space.
- Images. Paste one, drop it on the page, or type `/image`. Hebdo stores it in `Attachments` in your notes folder and links it with normal Markdown. Images on the web show as a link, so opening a page never loads anything from the internet.
- Links between pages. Type `[[` and pick a page. ⌘+Click opens it, or creates it if it does not exist yet. Renaming a page does not change the links to it.
- Syntax highlighting for 36 languages, with automatic language detection.
- Paste formatted text from Claude, web pages and other apps. Tables, headings, lists and code keep their structure.
- Paste Markdown and it turns into formatting, also when you copy it from a code editor such as VS Code. Paste into a code block to keep it as written.
- Folders and pages in a sidebar. Drag to move, right-click to rename, deleted items go to the Trash.
- Built-in mini-calendar pinned to the bottom-left of the sidebar. Press ⌘T or click any day to open a daily note in `Journal/`, or click a week number for a weekly note. Today's new note starts with the to-dos you left open in the last one. You can turn that off in Settings. Empty days stay in-memory drafts until you type, so browsing never creates clutter.
- Search across titles and page text with ⌘K, which lists your recent pages first, and find inside the open page with ⌘F.
- ⌘+Click any link or web address to open it in your browser. Paste an address over selected text to link it.
- Sketches: a whiteboard for brainstorming and presenting, powered by [Excalidraw](https://github.com/excalidraw/excalidraw). Shapes, arrows, freehand drawing, text and images, saved as `.excalidraw` files you can also open on excalidraw.com.
- Present mode with ⇧⌘F: full screen without the sidebar, for a page or a sketch.
- Export a page as PDF with ⇧⌘E, or right-click it and choose **Export as PDF**. The PDF is always in light colors.
- Drag across blocks to select several, then copy them as Markdown, cut or delete.
- A top-right View menu with full width and 100%, 90%, 80%, or 70% page zoom, remembered per note on this computer.
- Light and dark themes, custom notes folder picker, and a choice of fonts for the menus, the page and code.
- Autosave on every change, written atomically so a crash can't corrupt a note. If a save fails, Hebdo keeps your text and tries again.
- Optional update check, off by default. It asks GitHub for the latest version number and sends nothing about you or your notes.
- Undo and redo for every change on a page, including deleted blocks, table edits and changes made by an AI agent.
- Page history. Right-click a page and choose **Page history** to restore an older version. A copy is kept every 10 minutes while you edit, in `.hebdo/history` inside your notes folder. If an agent changes a page in the same moment you type, the agent's version is kept there too.
- Linked folders. Right-click the sidebar and choose **Link folder from disk** to show a folder from anywhere on your computer. Its pages open, save and search like your own. Hebdo adds a symlink in your notes folder and never moves the files. It skips `node_modules` and build folders marked with `CACHEDIR.TAG`. **Unlink folder** removes only the link.

<table>
  <tr>
    <td><img src="docs/slash.png" alt="Slash menu with block types"></td>
    <td><img src="docs/dark.png" alt="Dark theme"></td>
  </tr>
  <tr>
    <td align="center">Slash menu</td>
    <td align="center">Dark theme</td>
  </tr>
</table>

## Install

Hebdo runs on **macOS 11+** (Apple Silicon and Intel).

### macOS

#### Option 1: Install script (recommended)

Paste this into Terminal:

```sh
curl -fsSL https://hebdo.app/install.sh | bash
```

The script downloads the latest signed & notarized release, copies `Hebdo.app` into `/Applications` and opens it. Run the same command again to update.

#### Option 2: Download the .dmg

1. Download `Hebdo.dmg` from the [latest release](https://github.com/dominik-hurcik/hebdo/releases/latest).
2. Open it and drag Hebdo into Applications.
3. Open Hebdo — it is signed and notarized by Apple, so it opens without any Gatekeeper warning.

### Build from source

See [Build from source](#build-from-source).

## Keyboard shortcuts

| Action | Shortcut |
| --- | --- |
| Today's note (or This week) | ⌘T |
| New page | ⌘N |
| New folder | ⇧⌘N |
| New sketch | ⌥⌘N |
| Find in page | ⌘F |
| Present (full screen) | ⇧⌘F |
| Export page as PDF | ⇧⌘E |
| Search | ⌘K |
| Settings | ⌘, |
| Toggle sidebar | ⌘\ |
| Bold, italic, inline code | ⌘B, ⌘I, ⌘E |
| Strikethrough | ⇧⌘X |
| Open link | ⌘+Click |
| Indent or outdent a list item | Tab, ⇧Tab |
| Move a block up or down | ⇧⌘↑, ⇧⌘↓ |
| New line in a callout | Enter. Enter on an empty line leaves it |
| Move in the sidebar or calendar | Tab to it, then the arrow keys and Enter |
| Rename in the sidebar | F2 |
| Weekly note from a calendar day | ⇧Enter |
| Undo, redo | ⌘Z, ⇧⌘Z |
| Select all blocks | ⌘A twice |
| Leave a code block or table | Esc or ⌘Enter |

## Use it with AI agents

Hebdo has no plugin API because it doesn't need one. Point Claude Code, Codex, Cursor or any other agent at your notes folder:

```
~/Documents/Hebdo
```

The agent reads and writes `.md` files with its normal file tools. Hebdo checks the open page and the sidebar every 2 seconds, so the agent's edits show up while you watch. Right-click any page and choose **Copy path** to hand it a single file.

To keep notes somewhere else — such as an iCloud Drive or Dropbox folder — open **Settings (⌘,)** and click **Change…** next to **Notes folder**.

### File format

Sketches are Excalidraw JSON files in the `Sketches` folder. An agent can draw by adding elements to the `elements` array, and the open sketch updates within 2 seconds.

Pages are GitHub-flavored Markdown. The page title is the file name.

| Block | Markdown |
| --- | --- |
| Headings | `#`, `##`, `###` |
| Lists | `- item`, `1. item`, indented by 2 spaces per level |
| To-dos | `- [ ] open`, `- [x] done` |
| Quote | `> text` |
| Callout | `> [!NOTE]` (`TIP`, `IMPORTANT`, `WARNING`, `CAUTION`) followed by `> text` |
| Divider | `---` |
| Code | Fenced with three backticks and an optional language |
| Table | GitHub-style pipe table |
| Image | `![description](../Attachments/image.png)` on its own line |
| Page link | `[[Page]]` or `[[Page\|label]]` |
| Inline | `**bold**`, `*italic*`, `` `code` ``, `~~strike~~`, `[link](https://…)` |

## Build from source

You need [Rust](https://rustup.rs) and [Node.js](https://nodejs.org) (only for the Tauri build tool).

```sh
git clone https://github.com/dominik-hurcik/hebdo.git
cd hebdo
cargo run                                  # run in development
npx @tauri-apps/cli@2 build                # Hebdo.app and a .dmg
cp -R target/release/bundle/macos/Hebdo.app /Applications/
```

An app you build yourself opens without any Gatekeeper warning.

### Project layout

```
src/main.rs     Rust backend: file tree, read, write, rename, move, trash, search, history
ui/app.js       Editor, sidebar, slash menu, search, settings
ui/md.js        Markdown parser and serializer
ui/style.css    Themes and layout
sketch/         Excalidraw wrapper, bundled into ui/sketch
tests/          Markdown, calendar and view tests, and editor tests in tests/ui
docs/           GitHub Pages site for hebdo.app
```

The built whiteboard bundle in `ui/sketch` is checked in, so a normal build needs no extra steps. After changing `sketch/main.jsx` or the Excalidraw version, rebuild it:

```sh
cd sketch && npm ci && npm run build
```

### Tests

```sh
cargo test
node tests/md.test.js
node tests/view.test.js
node tests/cal.test.js
(cd tests/ui && npm ci && npx playwright install webkit && npm test)   # the editor in WebKit
```

GitHub runs the same tests on every pull request.

### Releases

Push a version tag and GitHub Actions builds, signs and notarizes a universal macOS release and publishes it:

```sh
git tag v0.9.0 && git push origin v0.9.0
```

## Contributing

Bug reports and pull requests are welcome. Hebdo aims to stay small, so open an issue to discuss a larger feature before you build it.

## License

[MIT](LICENSE)
