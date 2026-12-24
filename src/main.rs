// Hebdo: notes are plain Markdown files in folders under one root directory.
// That root is the whole "database", so AI agents and other tools can read and edit it directly.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, MutexGuard, PoisonError};

fn config_file() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join("Library/Application Support/app.hebdo/root.txt")
}

fn legacy_config_file() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join("Library/Application Support/com.dominote.app/root.txt")
}

fn root() -> PathBuf {
    let dir = std::env::var("HEBDO_DIR")
        .or_else(|_| std::env::var("DOMINOTE_DIR"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            fs::read_to_string(config_file())
                .or_else(|_| fs::read_to_string(legacy_config_file()))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| {
            let home = PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()));
            // Automatically share the iCloud Drive container with Hebdo iOS if present.
            let icloud = home.join("Library/Mobile Documents/iCloud~app~hebdo/Documents");
            if icloud.is_dir() {
                return icloud;
            }
            let docs = home.join("Documents");
            let hebdo = docs.join("Hebdo");
            let legacy = docs.join("Dominote");
            if !hebdo.exists() && legacy.exists() { legacy } else { hebdo }
        });
    let _ = fs::create_dir_all(&dir);
    dir
}

/// Resolve a path relative to the notes root. Rejects anything that could escape it.
fn resolve(rel: &str) -> Result<PathBuf, String> {
    let p = Path::new(rel);
    if !p.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir)) {
        return Err(format!("invalid path: {rel}"));
    }
    Ok(root().join(p))
}

fn rel(p: &Path) -> String {
    rel_to(&root(), p)
}

fn rel_to(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

fn clean_name(name: &str) -> Result<String, String> {
    // Also drop characters Windows can't use in file names, so notes sync between Mac and Windows.
    let n = name.trim().replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "-");
    if n.is_empty() || n.starts_with('.') {
        return Err("invalid name".into());
    }
    Ok(n)
}

/// First free path like "Untitled.md", "Untitled 2.md", ...
fn unique(dir: &Path, base: &str, ext: &str) -> PathBuf {
    let mut p = dir.join(format!("{base}{ext}"));
    let mut i = 2;
    while p.exists() {
        p = dir.join(format!("{base} {i}{ext}"));
        i += 1;
    }
    p
}

#[derive(Serialize)]
struct Node {
    name: String,
    path: String,
    dir: bool,
    /// A linked folder: a symlink to a folder elsewhere on disk, shown like any other folder.
    link: bool,
    children: Vec<Node>,
}

const MAX_DEPTH: usize = 12;
const ATTACHMENTS: &str = "Attachments";

fn is_generated(dir: &Path, name: &str) -> bool {
    name == "node_modules" || dir.join("CACHEDIR.TAG").exists()
}

fn list_notes(root: &Path) -> Vec<Node> {
    walk(root, root, &mut vec![root.canonicalize().unwrap_or_else(|_| root.into())])
}

fn walk(root: &Path, dir: &Path, open_folders: &mut Vec<PathBuf>) -> Vec<Node> {
    if open_folders.len() > MAX_DEPTH + 1 {
        return vec![];
    }
    let Ok(rd) = fs::read_dir(dir) else { return vec![] };
    let mut out: Vec<Node> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                return None;
            }
            let p = e.path();
            let kind = e.file_type().ok()?;
            let link = kind.is_symlink();
            if kind.is_dir() || (link && p.is_dir()) {
                if is_generated(&p, &name) {
                    return None;
                }
                let real = if link { p.canonicalize().ok()? } else { open_folders.last()?.join(&name) };
                let children = if open_folders.contains(&real) {
                    vec![]
                } else {
                    open_folders.push(real);
                    let children = walk(root, &p, open_folders);
                    open_folders.pop();
                    children
                };
                if name == ATTACHMENTS && children.is_empty() {
                    return None;
                }
                Some(Node { name, path: rel_to(root, &p), dir: true, link, children })
            } else {
                let title = name.strip_suffix(".md").or_else(|| name.strip_suffix(SKETCH))?.to_string();
                Some(Node { name: title, path: rel_to(root, &p), dir: false, link: false, children: vec![] })
            }
        })
        .collect();
    out.sort_by_cached_key(|n| (!n.dir, n.name.to_lowercase()));
    out
}

#[tauri::command]
fn root_dir() -> String {
    root().to_string_lossy().to_string()
}

#[tauri::command]
async fn pick_root_dir(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = window
        .dialog()
        .file()
        .set_title("Choose your Hebdo notes folder")
        .set_parent(&window)
        .blocking_pick_folder();
    let Some(picked) = picked else { return Ok(None) };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    if !path.is_dir() {
        return Err("invalid folder".into());
    }
    let shown = path.to_string_lossy().to_string();
    *lock(&PICKED_ROOT) = Some(shown.clone());
    Ok(Some(shown))
}

static PICKED_ROOT: Mutex<Option<String>> = Mutex::new(None);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

#[tauri::command]
fn use_picked_root_dir() -> Result<(), String> {
    let picked = lock(&PICKED_ROOT).take().ok_or("no folder was picked")?;
    let cfg = config_file();
    if let Some(parent) = cfg.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&cfg, picked).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let lower = trimmed.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
        return Err("unsupported link scheme".into());
    }
    let status = Command::new("open").arg(trimmed).status().map_err(|e| e.to_string())?;
    if status.success() { Ok(()) } else { Err("could not open link".into()) }
}

/// Whiteboards are Excalidraw files. They live in the Sketches folder, shown as its own sidebar section.
const SKETCH: &str = ".excalidraw";
const EMPTY_SKETCH: &str = r#"{"type":"excalidraw","version":2,"source":"hebdo","elements":[],"appState":{},"files":{}}"#;

#[tauri::command(async)]
fn tree() -> Vec<Node> {
    let root = root();
    let _ = fs::create_dir_all(root.join("Sketches"));
    list_notes(&root)
}

#[tauri::command]
fn read_note(path: String) -> Result<String, String> {
    fs::read_to_string(resolve(&path)?).map_err(|e| e.to_string())
}

/// `base` is the text the editor last saw on disk. Returns true when the file held something
/// else by now, so the caller can say that an outside edit was replaced (and kept in history).
#[tauri::command]
fn write_note(path: String, content: String, base: Option<String>) -> Result<bool, String> {
    let p = resolve(&path)?;
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // Write to a temp file then rename, so a crash mid-write never corrupts a note.
    let is_link = fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_symlink());
    let p = if is_link { p.canonicalize().map_err(|e| e.to_string())? } else { p };
    let tmp = p.with_file_name(format!(".{}.tmp", p.file_name().unwrap().to_string_lossy()));
    fs::write(&tmp, &content).map_err(|e| e.to_string())?;
    let outside = base.is_some_and(|seen| fs::read_to_string(&p).is_ok_and(|now| now != seen));
    backup(&path, &p, &content, outside);
    fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    settle_unsaved(&path, &content);
    Ok(outside)
}

#[derive(Default)]
struct Unsaved {
    page: Option<UnsavedPage>,
    title: Option<(String, String)>,
}

struct UnsavedPage {
    path: String,
    content: String,
    base: Option<String>,
}

static UNSAVED: Mutex<Unsaved> = Mutex::new(Unsaved { page: None, title: None });

fn settle_unsaved(path: &str, saved: &str) {
    let mut unsaved = lock(&UNSAVED);
    let Some(u) = unsaved.page.as_mut().filter(|u| u.path == path) else { return };
    if u.content == saved {
        unsaved.page = None;
    } else {
        u.base = Some(saved.into());
    }
}

#[tauri::command]
fn hold_unsaved_page(path: String, content: Option<String>, base: Option<String>) {
    lock(&UNSAVED).page = content.map(|content| UnsavedPage { path, content, base });
}

#[tauri::command]
fn hold_unsaved_title(path: String, name: Option<String>) {
    lock(&UNSAVED).title = name.map(|n| (path, n));
}

#[tauri::command]
fn drop_unsaved() {
    *lock(&UNSAVED) = Unsaved::default();
}

fn save_unsaved_on_exit() {
    let Unsaved { page, title } = std::mem::take(&mut *lock(&UNSAVED));
    if let Some(u) = page {
        let _ = write_note(u.path, u.content, u.base);
    }
    if let Some((path, name)) = title {
        let _ = rename(path, name);
    }
}

const IMAGE_TYPES: [&str; 11] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "heic", "bmp", "tif", "tiff"];

fn image_type(name: &str) -> Result<String, String> {
    let ext = name.rsplit_once('.').map_or(String::new(), |(_, e)| e.to_lowercase());
    if IMAGE_TYPES.contains(&ext.as_str()) { Ok(ext) } else { Err("not an image".into()) }
}

#[tauri::command(async)]
fn read_image(path: String) -> Result<tauri::ipc::Response, String> {
    image_type(&path)?;
    fs::read(resolve(&path)?).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

fn store_image(ext: &str, bytes: &[u8]) -> Result<String, String> {
    let ext = image_type(&format!(".{ext}"))?;
    let dir = root().join(ATTACHMENTS);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut id = now();
    let mut p = dir.join(format!("image-{id}.{ext}"));
    while p.exists() {
        id += 1;
        p.set_file_name(format!("image-{id}.{ext}"));
    }
    fs::write(&p, bytes).map_err(|e| e.to_string())?;
    Ok(rel(&p))
}

#[tauri::command]
fn save_image(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("no image data".into()) };
    let ext = request.headers().get("image-type").and_then(|v| v.to_str().ok()).unwrap_or_default();
    store_image(ext, bytes)
}

// ---------- page history ----------
// Before a save overwrites a page, its previous text is copied to
// <root>/.hebdo/history/<page path>/<unix seconds>.md, at most once every 10 minutes.
// A version written by someone else (an agent, a sync) is always kept: the editor never showed it.
// That keeps a version from before each editing session, so a bad edit can be rolled back
// even after the app restarts. Hidden from the sidebar and search like any dot folder.
const BACKUP_EVERY: u64 = 10 * 60;
const KEEP_VERSIONS: usize = 100;

fn history_dir(rel_path: &str) -> PathBuf {
    let cur = root().join(".hebdo/history").join(rel_path);
    if !cur.exists() {
        let legacy = root().join(".dominote/history").join(rel_path);
        if legacy.exists() {
            return legacy;
        }
    }
    cur
}

fn history_ext(rel_path: &str) -> &'static str {
    if rel_path.ends_with(SKETCH) { SKETCH } else { ".md" }
}

fn version_file(dir: &Path, id: u64, ext: &str) -> PathBuf {
    let p = dir.join(format!("{id}{ext}"));
    if !p.exists() && ext != ".md" {
        let legacy = dir.join(format!("{id}.md"));
        if legacy.exists() {
            return legacy;
        }
    }
    p
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Version ids (unix seconds), newest first.
fn version_ids(dir: &Path) -> Vec<u64> {
    let mut ids: Vec<u64> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.strip_suffix(SKETCH).or_else(|| name.strip_suffix(".md"))?.parse().ok()
        })
        .collect();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    ids.dedup();
    ids
}

fn backup(rel_path: &str, p: &Path, new: &str, always: bool) {
    let Ok(old) = fs::read_to_string(p) else { return };
    if old.trim().is_empty() || old == new {
        return;
    }
    let dir = history_dir(rel_path);
    let ext = history_ext(rel_path);
    let ids = version_ids(&dir);
    let mut t = now();
    if !always && ids.first().is_some_and(|&last| t.saturating_sub(last) < BACKUP_EVERY) {
        return;
    }
    // Versions are named by the second. Never write over one made in this same second.
    while ids.contains(&t) {
        t += 1;
    }
    if fs::create_dir_all(&dir).is_err() || fs::write(dir.join(format!("{t}{ext}")), old).is_err() {
        return;
    }
    for id in ids.iter().skip(KEEP_VERSIONS - 1) {
        let _ = fs::remove_file(version_file(&dir, *id, ext));
    }
}

/// Keep a page's or folder's history attached to it after a rename or move.
fn move_history(from: &str, to: &str) {
    let (a, b) = (history_dir(from), history_dir(to));
    if a.exists() && !b.exists() {
        if let Some(parent) = b.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::rename(a, b);
    }
}

#[derive(Serialize)]
struct Version {
    id: String,
    words: usize,
}

fn count_sketch_elements(json: &str) -> usize {
    serde_json::from_str::<serde_json::Value>(json)
        .ok()
        .and_then(|v| v.get("elements")?.as_array().cloned())
        .map_or(0, |els| els.into_iter().filter(|e| e.get("isDeleted") != Some(&serde_json::Value::Bool(true))).count())
}

#[tauri::command]
fn history(path: String) -> Result<Vec<Version>, String> {
    resolve(&path)?;
    let dir = history_dir(&path);
    let ext = history_ext(&path);
    let is_sketch = ext == SKETCH;
    Ok(version_ids(&dir)
        .into_iter()
        .map(|id| {
            let text = fs::read_to_string(version_file(&dir, id, ext)).unwrap_or_default();
            Version {
                id: id.to_string(),
                words: if is_sketch { count_sketch_elements(&text) } else { text.split_whitespace().count() },
            }
        })
        .collect())
}

#[tauri::command]
fn read_version(path: String, id: String) -> Result<String, String> {
    resolve(&path)?;
    let id: u64 = id.parse().map_err(|_| "invalid version")?;
    let ext = history_ext(&path);
    fs::read_to_string(version_file(&history_dir(&path), id, ext)).map_err(|e| e.to_string())
}

#[tauri::command]
fn create_note(dir: String, sketch: Option<bool>) -> Result<String, String> {
    let d = resolve(&dir)?;
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let sketch = sketch.unwrap_or(false);
    let p = unique(&d, "Untitled", if sketch { SKETCH } else { ".md" });
    fs::write(&p, if sketch { EMPTY_SKETCH } else { "" }).map_err(|e| e.to_string())?;
    Ok(rel(&p))
}

/// Open an existing note or create it with `template` if it does not exist yet (used by Weekly/Daily calendar notes).
#[tauri::command]
fn open_or_create_note(path: String, template: String) -> Result<String, String> {
    if !path.ends_with(".md") {
        return Err("calendar notes must be .md files".into());
    }
    let p = resolve(&path)?;
    if !p.exists() {
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&p, template).map_err(|e| e.to_string())?;
    }
    Ok(rel(&p))
}

#[tauri::command]
fn create_folder(dir: String) -> Result<String, String> {
    let p = unique(&resolve(&dir)?, "New folder", "");
    fs::create_dir_all(&p).map_err(|e| e.to_string())?;
    Ok(rel(&p))
}

#[tauri::command]
fn rename(path: String, name: String) -> Result<String, String> {
    let from = resolve(&path)?;
    let mut name = clean_name(&name)?;
    if from.is_file() {
        name.push_str(if path.ends_with(SKETCH) { SKETCH } else { ".md" });
    }
    let to = from.with_file_name(name);
    if to == from {
        return Ok(path);
    }
    // Case-only renames are fine on macOS's case-insensitive disk; any other clash is not.
    if to.exists() && to.to_string_lossy().to_lowercase() != from.to_string_lossy().to_lowercase() {
        return Err("a page or folder with that name already exists".into());
    }
    fs::rename(&from, &to).map_err(|e| e.to_string())?;
    move_history(&path, &rel(&to));
    Ok(rel(&to))
}

#[tauri::command]
fn move_item(path: String, dir: String) -> Result<String, String> {
    let from = resolve(&path)?;
    let d = resolve(&dir)?;
    if d.starts_with(&from) {
        return Err("cannot move a folder into itself".into());
    }
    let to = d.join(from.file_name().ok_or("invalid path")?);
    if to == from {
        return Ok(path);
    }
    if to.exists() {
        return Err("an item with that name already exists there".into());
    }
    fs::rename(&from, &to).map_err(|e| e.to_string())?;
    let moved = rel(&to);
    move_history(&path, &moved);
    repoint_images(&to, &moved, path.matches('/').count(), moved.matches('/').count());
    Ok(moved)
}

fn repoint_images(at: &Path, path: &str, old_depth: usize, new_depth: usize) {
    if old_depth == new_depth || fs::symlink_metadata(at).map_or(true, |m| m.file_type().is_symlink()) {
        return;
    }
    if at.is_dir() {
        for e in fs::read_dir(at).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.starts_with('.') {
                repoint_images(&e.path(), &format!("{path}/{name}"), old_depth + 1, new_depth + 1);
            }
        }
        return;
    }
    if !path.ends_with(".md") {
        return;
    }
    let Ok(text) = fs::read_to_string(at) else { return };
    let link = |depth: usize| format!("]({}{ATTACHMENTS}/", "../".repeat(depth));
    let (old, new) = (link(old_depth), link(new_depth));
    let repointed: String = text
        .split_inclusive('\n')
        .map(|l| if l.trim_start().starts_with("![") { l.replace(&old, &new) } else { l.into() })
        .collect();
    if repointed != text {
        let _ = write_note(path.into(), repointed, Some(text));
    }
}

#[tauri::command]
fn delete(path: String) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("refusing to delete the notes root".into());
    }
    let p = resolve(&path)?;
    // A linked folder is only unlinked. The real folder and its files stay where they are.
    if fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_symlink()) {
        return unlink(&p).map_err(|e| e.to_string());
    }
    trash::delete(p).map_err(|e| e.to_string())
}

// ---------- linked folders ----------
// A folder elsewhere on disk shows up in the sidebar through a symlink inside the notes root.
// On Windows it is a directory junction, which works without admin rights.
// Its pages open, save and search like any other, and agents reading the root see it too.

fn link_into(dir: &str, target: &Path) -> Result<String, String> {
    let target = target.canonicalize().map_err(|e| e.to_string())?;
    let root = root().canonicalize().map_err(|e| e.to_string())?;
    if !target.is_dir() {
        return Err("not a folder".into());
    }
    if target.starts_with(&root) || root.starts_with(&target) {
        return Err("that folder is already part of your notes".into());
    }
    let name = target.file_name().map_or("Linked".into(), |n| n.to_string_lossy().to_string());
    let at = unique(&resolve(dir)?, &name, "");
    make_link(&target, &at).map_err(|e| e.to_string())?;
    Ok(rel(&at))
}

fn make_link(target: &Path, at: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, at)
}

/// Removes only the link, never the folder it points to.
fn unlink(p: &Path) -> std::io::Result<()> {
    fs::remove_file(p)
}

/// Ask for a folder with the system picker, then link it into `dir`. None when the picker is cancelled.
#[tauri::command]
async fn link_folder(window: tauri::WebviewWindow, dir: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = window.dialog().file().set_title("Link a folder into Hebdo").set_parent(&window).blocking_pick_folder();
    let Some(picked) = picked else { return Ok(None) };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    link_into(&dir, &path).map(Some)
}

#[derive(Serialize)]
struct Hit {
    path: String,
    title: String,
    snippet: String,
}

fn pages(nodes: Vec<Node>, out: &mut Vec<Node>) {
    for mut n in nodes {
        if n.dir {
            pages(std::mem::take(&mut n.children), out);
        } else {
            out.push(n);
        }
    }
}

#[tauri::command(async)]
fn search(query: String) -> Vec<Hit> {
    let root = root();
    let mut files = vec![];
    pages(list_notes(&root), &mut files);
    let q = query.to_lowercase();
    let mut title_hits = vec![];
    let mut body_hits = vec![];
    for Node { name: title, path, .. } in files {
        if title.to_lowercase().contains(&q) {
            title_hits.push(Hit { snippet: path.clone(), path, title });
        } else if !q.is_empty() && path.ends_with(".md") {
            let body = fs::read_to_string(root.join(&path)).unwrap_or_default();
            if let Some(line) = body.lines().find(|l| l.to_lowercase().contains(&q)) {
                body_hits.push(Hit { path, title, snippet: line.chars().take(90).collect() });
            }
        }
    }
    title_hits.sort_by_key(|h| h.title.to_lowercase());
    title_hits.extend(body_hits);
    title_hits.truncate(50);
    title_hits
}

/// Export as PDF: open the print dialog, which has a PDF option.
/// On macOS, Tauri's own print uses zero page margins, so long pages ran to the top edge of page 2 and on.
#[cfg(target_os = "macos")]
#[tauri::command]
fn print_page(window: tauri::WebviewWindow, title: String) -> Result<(), String> {
    window
        .with_webview(move |wv| unsafe {
            use objc2_app_kit::NSPrintInfo;
            use objc2_web_kit::WKWebView;
            let view = &*(wv.inner() as *const WKWebView);
            let info = NSPrintInfo::sharedPrintInfo();
            info.setTopMargin(43.0); // 0.6 inch
            info.setBottomMargin(43.0);
            info.setLeftMargin(50.0); // 0.7 inch
            info.setRightMargin(50.0);
            let op = view.printOperationWithPrintInfo(&info);
            op.setJobTitle(Some(&objc2_foundation::NSString::from_str(&title))); // the PDF's default file name
            op.setCanSpawnSeparateThread(true);
            if let Some(w) = view.window() {
                op.runOperationModalForWindow_delegate_didRunSelector_contextInfo(&w, None, None, std::ptr::null_mut());
            }
        })
        .map_err(|e| e.to_string())
}

/// Windows: the WebView2 print dialog has "Microsoft Print to PDF" and sets its own margins.
#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn print_page(window: tauri::WebviewWindow, title: String) -> Result<(), String> {
    let _ = title;
    window.print().map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            root_dir, pick_root_dir, use_picked_root_dir, open_url, tree, read_note, write_note, create_note, open_or_create_note,
            create_folder, rename, move_item, delete, search, history, read_version, link_folder, print_page,
            hold_unsaved_page, hold_unsaved_title, drop_unsaved, read_image, save_image
        ])
        .build(tauri::generate_context!())
        .expect("error while running Hebdo")
        .run(|_, event| {
            if let tauri::RunEvent::Exit = event {
                save_unsaved_on_exit();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    // Tests that point DOMINOTE_DIR at a temp folder must not run at the same time.
    static ROOT: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn with_root(name: &str, test: impl FnOnce(&Path)) {
        let _lock = lock(&ROOT);
        let base = std::env::temp_dir().join(format!("hebdo-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let notes = base.join("notes");
        fs::create_dir_all(&notes).unwrap();
        std::env::set_var("HEBDO_DIR", &notes);
        test(&notes);
        std::env::remove_var("HEBDO_DIR");
        let _ = fs::remove_dir_all(&base);
    }

    fn all_paths() -> Vec<String> {
        let mut out = vec![];
        pages(tree(), &mut out);
        out.into_iter().map(|n| n.path).collect()
    }

    #[test]
    fn links_that_loop_are_listed_once() {
        with_root("loop", |notes| {
            let (a, b) = (notes.join("a"), notes.join("b"));
            fs::create_dir_all(&a).unwrap();
            fs::create_dir_all(&b).unwrap();
            fs::write(a.join("one.md"), "x").unwrap();
            for link in [a.join("self1"), a.join("self2"), b.join("to-a")] {
                make_link(&a, &link).unwrap();
            }
            make_link(&b, &a.join("to-b")).unwrap();
            assert_eq!(all_paths(), ["a/one.md", "b/to-a/one.md"]);
        });
    }

    #[test]
    fn generated_folders_are_not_listed_or_searched() {
        with_root("generated", |notes| {
            for d in ["node_modules/pkg", "target/doc", "docs"] {
                fs::create_dir_all(notes.join(d)).unwrap();
                fs::write(notes.join(d).join("README.md"), "needle").unwrap();
            }
            fs::write(notes.join("target/CACHEDIR.TAG"), "").unwrap();
            assert_eq!(all_paths(), ["docs/README.md"]);
            assert_eq!(search("needle".into()).len(), 1);
        });
    }

    #[test]
    fn saving_a_linked_page_updates_the_real_file() {
        with_root("linked-page", |notes| {
            let real = notes.parent().unwrap().join("real.md");
            fs::write(&real, "old").unwrap();
            make_link(&real, &notes.join("page.md")).unwrap();
            write_note("page.md".into(), "new".into(), Some("old".into())).unwrap();
            assert_eq!(fs::read_to_string(&real).unwrap(), "new");
            assert!(fs::symlink_metadata(notes.join("page.md")).unwrap().file_type().is_symlink());
        });
    }

    #[test]
    fn exit_saves_what_the_editor_had_not_saved_yet() {
        with_root("exit", |notes| {
            drop_unsaved();
            fs::write(notes.join("a.md"), "one").unwrap();
            hold_unsaved_page("a.md".into(), Some("two".into()), Some("one".into()));
            hold_unsaved_title("a.md".into(), Some("b".into()));
            save_unsaved_on_exit();
            assert_eq!(fs::read_to_string(notes.join("b.md")).unwrap(), "two");
            assert!(!notes.join("a.md").exists());

            hold_unsaved_page("b.md".into(), Some("three".into()), Some("two".into()));
            write_note("b.md".into(), "three".into(), Some("two".into())).unwrap();
            fs::write(notes.join("b.md"), "from an agent").unwrap();
            save_unsaved_on_exit();
            assert_eq!(fs::read_to_string(notes.join("b.md")).unwrap(), "from an agent");
        });
    }

    #[test]
    fn saving_one_page_keeps_another_pages_unsaved_text() {
        with_root("two-pages", |notes| {
            hold_unsaved_page("b.md".into(), Some("same".into()), None);
            write_note("a.md".into(), "same".into(), None).unwrap();
            save_unsaved_on_exit();
            assert_eq!(fs::read_to_string(notes.join("b.md")).unwrap(), "same");
        });
    }

    #[test]
    fn moving_pages_keeps_their_image_links_right() {
        with_root("move-images", |notes| {
            fs::create_dir_all(notes.join("Work/Deep")).unwrap();
            fs::create_dir_all(notes.join("Old")).unwrap();
            let page = "![](../Attachments/a.png)\r\ntext ](../Attachments/a.png)\n";
            fs::write(notes.join("Work/Plan.md"), page).unwrap();
            assert_eq!(move_item("Work/Plan.md".into(), "Old".into()).unwrap(), "Old/Plan.md");
            assert_eq!(read_note("Old/Plan.md".into()).unwrap(), page);
            move_item("Old/Plan.md".into(), "Work/Deep".into()).unwrap();
            assert_eq!(read_note("Work/Deep/Plan.md".into()).unwrap(), page.replacen("](../", "](../../", 1));
            move_item("Work/Deep".into(), "".into()).unwrap();
            assert_eq!(read_note("Deep/Plan.md".into()).unwrap(), page);
        });
    }

    #[test]
    fn images_are_stored_in_attachments_and_hidden_from_the_sidebar() {
        with_root("images", |notes| {
            let saved: Vec<String> = ["a", "b", "c"].iter().map(|t| store_image("PNG", t.as_bytes()).unwrap()).collect();
            for (p, text) in saved.iter().zip(["a", "b", "c"]) {
                assert_eq!(fs::read_to_string(notes.join(p)).unwrap(), text);
            }
            assert!(store_image("sh", b"x").is_err());
            assert!(read_image("a.md".into()).is_err());
            assert!(read_image("../a.png".into()).is_err());
            assert!(read_image(saved[0].clone()).is_ok());
            assert!(tree().iter().all(|n| n.name != ATTACHMENTS));
            fs::write(notes.join("Attachments/list.md"), "").unwrap();
            assert!(tree().iter().any(|n| n.name == ATTACHMENTS));
        });
    }

    #[test]
    fn resolve_rejects_escapes() {
        assert!(resolve("../etc/passwd").is_err());
        assert!(resolve("/etc/passwd").is_err());
        assert!(resolve("a/../../b").is_err());
        assert!(resolve("Work/Ideas.md").is_ok());
    }

    #[test]
    fn sketch_rename_keeps_extension() {
        let _lock = ROOT.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("dominote-sketch-{}", std::process::id()));
        std::env::set_var("DOMINOTE_DIR", &dir);
        let _ = fs::remove_dir_all(&dir);
        let p = create_note("Sketches".into(), Some(true)).unwrap();
        assert_eq!(p, "Sketches/Untitled.excalidraw");
        assert_eq!(rename(p, "Plan".into()).unwrap(), "Sketches/Plan.excalidraw");
        let t = tree();
        assert_eq!(t[0].name, "Sketches");
        assert_eq!(t[0].children[0].name, "Plan");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn linked_folder_shows_and_unlinks_without_touching_files() {
        let _lock = ROOT.lock().unwrap();
        let base = std::env::temp_dir().join(format!("dominote-link-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (dir, ext) = (base.join("notes"), base.join("Context"));
        fs::create_dir_all(ext.join("deep")).unwrap();
        fs::write(ext.join("deep/spec.md"), "hello").unwrap();
        make_link(&ext, &ext.join("deep/loop")).unwrap();
        std::env::set_var("DOMINOTE_DIR", &dir);
        let _ = root();
        assert!(link_into("", &dir).is_err(), "root can't link itself");
        assert_eq!(link_into("", &ext).unwrap(), "Context");
        let t = tree();
        let c = t.iter().find(|n| n.name == "Context").unwrap();
        assert!(c.link);
        assert_eq!(read_note("Context/deep/spec.md".into()).unwrap(), "hello");
        write_note("Context/deep/spec.md".into(), "edited".into(), None).unwrap();
        assert_eq!(fs::read_to_string(ext.join("deep/spec.md")).unwrap(), "edited");
        assert!(search("edited".into()).iter().any(|h| h.path == "Context/deep/spec.md"));
        delete("Context".into()).unwrap();
        assert!(!dir.join("Context").exists());
        assert!(ext.join("deep/spec.md").exists(), "unlinking keeps the real files");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn clean_name_strips_separators() {
        assert_eq!(clean_name(" a/b ").unwrap(), "a-b");
        assert!(clean_name("  ").is_err());
        assert!(clean_name(".hidden").is_err());
    }

    #[test]
    fn backup_keeps_old_text_once_per_interval() {
        let _lock = ROOT.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("dominote-test-{}", std::process::id()));
        std::env::set_var("DOMINOTE_DIR", &dir);
        let _ = fs::remove_dir_all(&dir);
        write_note("a.md".into(), "one".into(), None).unwrap();
        write_note("a.md".into(), "two".into(), None).unwrap();
        write_note("a.md".into(), "three".into(), None).unwrap();
        let v = history("a.md".into()).unwrap();
        assert_eq!(v.len(), 1, "second change within 10 minutes is not backed up");
        assert_eq!(read_version("a.md".into(), v[0].id.clone()).unwrap(), "one");
        // Someone else wrote the file since the editor read "three": that text is always kept.
        fs::write(dir.join("a.md"), "from an agent").unwrap();
        assert!(write_note("a.md".into(), "four".into(), Some("three".into())).unwrap());
        assert!(!write_note("a.md".into(), "five".into(), Some("four".into())).unwrap());
        let v = history("a.md".into()).unwrap();
        assert_eq!(v.len(), 2, "the earlier version stays too");
        assert_eq!(read_version("a.md".into(), v[0].id.clone()).unwrap(), "from an agent");
        rename("a.md".into(), "b".into()).unwrap();
        assert_eq!(history("b.md".into()).unwrap().len(), 2);
        assert!(read_version("b.md".into(), "../../x".into()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sketch_history_uses_excalidraw_and_counts_elements() {
        let _lock = ROOT.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("dominote-skhist-{}", std::process::id()));
        std::env::set_var("DOMINOTE_DIR", &dir);
        let _ = fs::remove_dir_all(&dir);
        let p = create_note("Sketches".into(), Some(true)).unwrap();
        let s1 = r#"{"type":"excalidraw","elements":[{"id":"1","isDeleted":false},{"id":"2","isDeleted":true}]}"#;
        let s2 = r#"{"type":"excalidraw","elements":[{"id":"1","isDeleted":false},{"id":"3","isDeleted":false}]}"#;
        write_note(p.clone(), s1.into(), None).unwrap();
        let v = history(p.clone()).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].words, 0);
        assert_eq!(count_sketch_elements(s1), 1);
        assert_eq!(count_sketch_elements(s2), 2);
        assert!(open_url("javascript:alert(1)".into()).is_err());
        assert!(open_url("file:///etc/passwd".into()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_or_create_note_creates_once_and_preserves_existing() {
        let _lock = ROOT.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("hebdo-cal-{}", std::process::id()));
        std::env::set_var("HEBDO_DIR", &dir);
        let _ = fs::remove_dir_all(&dir);
        let p = open_or_create_note("Journal/2026-W48.md".into(), "initial".into()).unwrap();
        assert_eq!(p, "Journal/2026-W48.md");
        assert_eq!(read_note(p.clone()).unwrap(), "initial");
        let p2 = open_or_create_note("Journal/2026-W48.md".into(), "should not overwrite".into()).unwrap();
        assert_eq!(p2, p);
        assert_eq!(read_note(p).unwrap(), "initial");
        assert!(open_or_create_note("../escape.md".into(), "x".into()).is_err());
        assert!(open_or_create_note("Journal/not-md.txt".into(), "x".into()).is_err());
        std::env::remove_var("HEBDO_DIR");
        let _ = fs::remove_dir_all(&dir);
    }
}
