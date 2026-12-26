//! The Files view: the store's tree as the web's Files panel shows it
//! (Files | Images | Videos, Search files, sort, folder crumbs, rows with
//! ⋯ and a selection bar, a grid of pictures), Import… from the app's
//! folder, files dropped on the window, and Export… back to the folder.

use std::collections::BTreeSet;
use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use anyhow::{Result, bail};
use cap_std::ambient_authority;
use cap_std::fs::Dir;
use egui::{Align, Layout, RichText, ScrollArea, Ui, vec2};

use super::{Session, widgets as w};
use crate::state::Store;
use crate::store::STORE_DIR;
use crate::theme;

/// Plain files under the app's folder, its store and the binary left out;
/// the folders that can't be read go to `unread`.
fn plain_files(folder: &Path, unread: &mut Vec<String>) -> Result<Vec<(String, u64)>> {
    let dir = Dir::open_ambient_dir(folder, ambient_authority())?;
    let me = std::env::current_exe().ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()));
    let mut out = Vec::new();
    walk(&dir, "", &mut out, me.as_deref(), &mut |path, _| {
        unread.push(path.to_string());
        Ok(())
    })?;
    out.sort();
    Ok(out)
}

/// Lists the files under `dir`; `unread` says whether to go on past a folder that can't be read.
fn walk(
    dir: &Dir,
    prefix: &str,
    out: &mut Vec<(String, u64)>,
    skip: Option<&str>,
    unread: &mut dyn FnMut(&str, anyhow::Error) -> Result<()>,
) -> Result<()> {
    for e in dir.entries()? {
        let e = e?;
        let name = e.file_name().to_string_lossy().into_owned();
        if prefix.is_empty() && (name == STORE_DIR || Some(name.as_str()) == skip) {
            continue;
        }
        let ft = e.file_type()?;
        let path = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        // Symlinks are never followed.
        if ft.is_dir() && out.len() < 10_000 {
            if let Err(e) = e.open_dir().map_err(Into::into).and_then(|d| walk(&d, &path, out, skip, unread)) {
                unread(&path, e)?;
            }
        } else if ft.is_file() {
            out.push((path, e.metadata()?.len()));
        }
    }
    Ok(())
}

/// A drop on Files, sealed.
pub fn dropped(s: &mut Session, r: Result<Vec<String>, String>) {
    s.files.notice = Some(r.map(|n| format!("{} imported.", n.len())).unwrap_or_else(|e| e));
}

pub fn exported(s: &mut Session, r: Result<Vec<String>, String>) {
    s.files.notice = Some(match r {
        Ok(names) => match names.as_slice() {
            [one] => format!("Exported as {one} (not encrypted)."),
            _ => format!("{} exported (not encrypted).", names.len()),
        },
        Err(e) => e,
    });
}

pub fn imported(s: &mut Session, r: Result<usize, String>) {
    s.files.notice = Some(match r {
        Ok(n) => format!("{n} imported."),
        Err(e) => e,
    });
}

/// Stops store work once Lock has closed the store.
fn open_store(store: &Store) -> Result<()> {
    if store.is_closed() {
        bail!("The store was locked.");
    }
    Ok(())
}

/// Seals the chosen plain files into the store under `into`.
fn import(store: &Store, folder: &Path, files: &[String], into: &str, delete: bool) -> Result<usize> {
    let dir = Dir::open_ambient_dir(folder, ambient_authority())?;
    let into = into.trim_matches('/');
    for f in files {
        open_store(store)?;
        let target = if into.is_empty() { f.clone() } else { format!("{into}/{f}") };
        // Never over a file already there, as a drop.
        store.check_file_path(&store.free_name(&target))?;
        // Sealed as it is read, never held whole.
        let (blob, size) = store.seal_blob(dir.open(f)?)?;
        store.add_new_file(&target, blob, size)?;
        if delete {
            dir.remove_file(f)?;
            // Folders the import emptied go too.
            let mut p = f.as_str();
            while let Some((parent, _)) = p.rsplit_once('/') {
                if dir.remove_dir(parent).is_err() {
                    break;
                }
                p = parent;
            }
        }
    }
    Ok(files.len())
}

/// Writes a plain copy of a file, or of a folder's files, into the app's
/// folder; returns the name it took.
pub fn export(store: &Store, folder: &Path, path: &str) -> Result<String> {
    let dir = Dir::open_ambient_dir(folder, ambient_authority())?;
    let base = path.rsplit('/').next().unwrap_or(path).to_string();
    let mut name = base.clone();
    let mut n = 2;
    while dir.exists(&name) {
        name = match base.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() => format!("{s}-{n}.{e}"),
            _ => format!("{base}-{n}"),
        };
        n += 1;
    }
    let files = store.list(path);
    if files.is_empty() {
        bail!("No file {path}");
    }
    for (p, _) in files {
        open_store(store)?;
        let rel = if p == path { name.clone() } else { format!("{name}{}", &p[path.len()..]) };
        if let Some((parent, _)) = rel.rsplit_once('/') {
            dir.create_dir_all(parent)?;
        }
        // A plain copy: only the user may read it, whatever the umask.
        store.copy_file(&p, &mut crate::store::create_private(&dir, &rel)?)?;
    }
    Ok(name)
}

/// An entry of the list: a file or a folder.
pub struct Entry {
    pub path: String,
    pub name: String,
    pub dir: bool,
    pub size: u64,
    pub modified: u64,
}

#[derive(Clone, Copy, PartialEq, Default)]
pub enum Sort {
    #[default]
    Newest,
    Oldest,
    Name,
}

impl Sort {
    /// The web's sort words (web/src/MediaTools.tsx `MEDIA_SORTS`).
    const ALL: [(Sort, &'static str); 3] = [(Sort::Newest, "newest"), (Sort::Oldest, "oldest"), (Sort::Name, "name")];
    fn label(self) -> &'static str {
        let key = Self::ALL.iter().find(|(s, _)| *s == self).map(|(_, k)| *k).unwrap_or("newest");
        crate::shared::files_in("sorts", key)
    }
}

/// Whether every word of `q` is in `path`, as the web's Search files.
fn found(q: &str, path: &str) -> bool {
    let hay = path.to_lowercase();
    q.to_lowercase().split_whitespace().all(|w| hay.contains(w))
}

fn order(list: &mut [Entry], sort: Sort) {
    list.sort_by(|a, b| {
        // Folders first, as the web's Files tab lists them.
        b.dir.cmp(&a.dir).then(match sort {
            Sort::Newest => b.modified.cmp(&a.modified).then(a.name.cmp(&b.name)),
            Sort::Oldest => a.modified.cmp(&b.modified).then(a.name.cmp(&b.name)),
            Sort::Name => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        })
    });
}

/// The entries directly in `folder`, or with a search every file whose
/// path has its words.
pub fn entries(store: &Store, folder: &str, search: &str, sort: Sort) -> Vec<Entry> {
    let prefix = if folder.is_empty() { String::new() } else { format!("{folder}/") };
    let st = store.state();
    let mut out: Vec<Entry> = Vec::new();
    if !search.trim().is_empty() {
        for (p, e) in st.files.iter().filter(|(p, _)| found(search, p)) {
            let name = p.rsplit('/').next().unwrap_or(p).to_string();
            out.push(Entry { path: p.clone(), name, dir: false, size: e.size, modified: e.modified });
        }
        order(&mut out, sort);
        return out;
    }
    for (p, e) in st.files.iter() {
        let Some(rest) = p.strip_prefix(&prefix) else { continue };
        match rest.split_once('/') {
            Some((dir, _)) => match out.iter_mut().find(|x| x.name == dir && x.dir) {
                Some(x) => {
                    x.size += e.size;
                    x.modified = x.modified.max(e.modified);
                }
                None => {
                    out.push(Entry { path: format!("{prefix}{dir}"), name: dir.to_string(), dir: true, size: e.size, modified: e.modified })
                }
            },
            None => out.push(Entry { path: p.clone(), name: rest.to_string(), dir: false, size: e.size, modified: e.modified }),
        }
    }
    for f in st.folders.iter() {
        let Some(rest) = f.strip_prefix(&prefix) else { continue };
        let dir = rest.split('/').next().unwrap_or(rest);
        if !dir.is_empty() && !out.iter().any(|x| x.name == dir && x.dir) {
            out.push(Entry { path: format!("{prefix}{dir}"), name: dir.to_string(), dir: true, size: 0, modified: 0 });
        }
    }
    order(&mut out, sort);
    out
}

/// Every picture (or clip) in the store, searched and sorted.
pub fn media(store: &Store, kind: &str, search: &str, sort: Sort) -> Vec<Entry> {
    let st = store.state();
    let mut out: Vec<Entry> = st
        .files
        .iter()
        .filter(|(p, _)| crate::tools::mime(p).starts_with(kind) && found(search, p))
        .map(|(p, e)| Entry {
            path: p.clone(),
            name: p.rsplit('/').next().unwrap_or(p).to_string(),
            dir: false,
            size: e.size,
            modified: e.modified,
        })
        .collect();
    order(&mut out, sort);
    out
}

#[derive(Default)]
pub struct FilesView {
    pub folder: String,
    /// Files, Images or Videos.
    pub tab: usize,
    pub search: String,
    pub sort: Sort,
    pub selected: BTreeSet<String>,
    /// Where a Shift-click range starts.
    anchor: Option<String>,
    pub notice: Option<String>,
    pub import: Option<Import>,
    /// The path being renamed and its new name.
    pub rename: Option<(String, String)>,
    /// The paths being moved and the folder picked for them ("" is the top).
    pub moving: Option<(Vec<String>, Option<String>)>,
    pub delete: Vec<String>,
    pub new_folder: Option<String>,
    /// The last rename that went through, for the viewer to follow.
    pub renamed: Option<(String, String)>,
    /// The list last drawn and what it was drawn from: rebuilt only when either changes.
    shown: Option<(ListKey, Arc<Vec<Entry>>)>,
}

type ListKey = (u64, usize, String, String, Sort);

pub struct Import {
    pub found: Vec<(String, u64, bool)>,
    /// What of the folder couldn't be read.
    pub error: Option<String>,
    pub into: String,
    pub delete_originals: bool,
}

/// What a click on an entry asked for.
enum Act {
    Open(String),
    Enter(String),
    Attach(Vec<String>),
    Export(Vec<String>),
    Copy(String),
    Rename(String),
    Move(Vec<String>),
    Delete(Vec<String>),
}

fn tabs() -> [&'static str; 3] {
    let t = |k| crate::shared::files_in("tabs", k);
    [t("files"), t("images"), t("videos")]
}

pub fn ui(s: &mut Session, ui: &mut Ui, folder: &Path) {
    let c = w::p(ui);
    let store = s.store.clone();
    let mut act: Option<Act> = None;
    {
        let v = &mut s.files;
        egui::Frame::new().inner_margin(egui::Margin::symmetric(24, 10)).show(ui, |ui| {
            ui.horizontal(|ui| {
                // Every view's header is one control tall, so titles line up.
                ui.set_min_height(theme::TAP.1);
                ui.label(RichText::new("Files").font(theme::semibold(theme::CHAT)));
                ui.add_space(8.0);
                if let Some(i) = w::segmented(ui, &tabs(), v.tab) {
                    v.tab = i;
                    v.selected.clear();
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if w::secondary(ui, Some("plus"), "Import…", true)
                        .on_hover_text("Seals files from the app's folder into the store.")
                        .clicked()
                    {
                        let mut unread = Vec::new();
                        let (found, error) = match plain_files(folder, &mut unread) {
                            Ok(found) => (found, (!unread.is_empty()).then(|| format!("Can't read {}.", unread.join(", ")))),
                            Err(e) => (vec![], Some(e.to_string())),
                        };
                        v.import = Some(Import {
                            found: found.into_iter().map(|(p, n)| (p, n, false)).collect(),
                            error,
                            into: if v.tab == 0 { v.folder.clone() } else { String::new() },
                            delete_originals: true,
                        });
                    }
                    if v.tab == 0 && w::secondary(ui, None, crate::shared::files("newFolder"), true).clicked() {
                        v.new_folder = Some(String::new());
                    }
                    w::combo("files-sort").selected_text(RichText::new(v.sort.label()).size(theme::META)).width(90.0).show_ui(ui, |ui| {
                        for (s, _) in Sort::ALL {
                            ui.selectable_value(&mut v.sort, s, s.label());
                        }
                    });
                    w::search(ui, "files-search", &mut v.search, crate::shared::files("search"), 260.0)
                        .on_hover_text("Finds files whose path has every word.");
                });
            });
            if v.tab == 0 && v.search.trim().is_empty() {
                ui.horizontal(|ui| {
                    if w::link(ui, "Store").clicked() {
                        v.folder.clear();
                        v.selected.clear();
                    }
                    let parts: Vec<String> = v.folder.split('/').filter(|p| !p.is_empty()).map(str::to_string).collect();
                    for (i, part) in parts.iter().enumerate() {
                        ui.label(w::muted(ui, "/"));
                        if i + 1 == parts.len() {
                            ui.label(part.as_str());
                        } else if w::link(ui, part).clicked() {
                            v.folder = parts[..=i].join("/");
                            v.selected.clear();
                        }
                    }
                });
            }
            if let Some(n) = &v.notice {
                ui.label(w::muted(ui, n.clone()));
            }
        });
        ui.separator();
        let bar = !v.selected.is_empty();
        let key = (store.generation(), v.tab, v.folder.clone(), v.search.clone(), v.sort);
        let list = match &v.shown {
            Some((k, list)) if *k == key => list.clone(),
            _ => {
                let list = Arc::new(match v.tab {
                    1 => media(&store, "image/", &v.search, v.sort),
                    2 => media(&store, "video/", &v.search, v.sort),
                    _ => entries(&store, &v.folder, &v.search, v.sort),
                });
                v.shown = Some((key, list.clone()));
                list
            }
        };
        // Escape clears the selection first.
        if bar && ui.input(|i| i.key_pressed(egui::Key::Escape)) && ui.ctx().memory(|m| m.top_modal_layer().is_none()) {
            v.selected.clear();
        }
        let bottom = if bar { 64.0 } else { 0.0 };
        let h = (ui.available_height() - bottom).max(80.0);
        ui.allocate_ui(vec2(ui.available_width(), h), |ui| {
            if list.is_empty() {
                ui.add_space(24.0);
                ui.horizontal(|ui| {
                    ui.add_space(24.0);
                    let empty = if !v.search.trim().is_empty() {
                        "Nothing matches."
                    } else {
                        ["No files. Drop files here, or use Import…", "No images.", "No videos."][v.tab]
                    };
                    ui.label(w::muted(ui, empty));
                });
            } else if v.tab == 0 {
                act = rows(ui, &store, v, &list);
            } else {
                let paths: Vec<String> = list.iter().map(|e| e.path.clone()).collect();
                if let Some(p) = grid(ui, &store, &paths, Some(&mut v.selected), 150.0, 24.0) {
                    act = Some(Act::Open(p));
                }
            }
        });
        if bar {
            act = act.or(selection_bar(ui, &c, v));
        }
    }
    if let Some(a) = act {
        run(s, a);
    }
    dialogs(s, ui);
    if let Some(drop) = super::dropped_here(ui) {
        let into = if s.files.tab == 0 && s.files.search.trim().is_empty() { s.files.folder.clone() } else { String::new() };
        let n = drop.len();
        s.in_background(
            "Importing",
            n,
            move |store, folder| import_dropped(store, folder, &drop, &into).map_err(|e| e.to_string()),
            |r| super::Msg::Dropped(super::Dropped::Files, r),
        );
    } else {
        let into = if s.files.tab == 0 && !s.files.folder.is_empty() {
            s.files.folder.rsplit('/').next().unwrap_or("").to_string()
        } else {
            "the store".into()
        };
        super::drop_hint(ui, &format!("Drop to import into {into}"), "will be sealed into the store");
    }
}

/// Export… on these paths, off the window's thread.
pub fn export_all(s: &mut Session, paths: Vec<String>) {
    let n = paths.len();
    s.in_background(
        "Exporting",
        n,
        move |store, folder| paths.iter().map(|p| export(store, folder, p)).collect::<Result<Vec<_>>>().map_err(|e| e.to_string()),
        super::Msg::Exported,
    );
}

fn run(s: &mut Session, a: Act) {
    let v = &mut s.files;
    match a {
        Act::Open(p) => super::viewer::open(s, &p),
        Act::Enter(p) => {
            v.folder = p;
            v.search.clear();
            v.selected.clear();
        }
        Act::Attach(paths) => {
            v.selected.clear();
            super::chat::attach(s, paths);
        }
        Act::Export(paths) => {
            export_all(s, paths);
        }
        Act::Copy(p) => {
            // Set by the menu, which has no Ui of its own once closed.
            v.notice = Some("Copied".into());
            s.copy_text = Some(p);
        }
        Act::Rename(p) => {
            let name = p.rsplit('/').next().unwrap_or(&p).to_string();
            v.rename = Some((p, name));
        }
        Act::Move(paths) => v.moving = Some((paths, None)),
        Act::Delete(paths) => v.delete = paths,
    }
}

/// The Files tab's rows: icon or thumbnail, name, time, size, and on hover
/// Rename and Delete before ⋯ (the web's Files rows). Ctrl-click picks a
/// row, Shift-click a run of them.
fn rows(ui: &mut Ui, store: &Arc<Store>, v: &mut FilesView, list: &[Entry]) -> Option<Act> {
    let c = w::p(ui);
    let mut act = None;
    let row_h = 40.0;
    // Before `show_rows`, which counts it into each row's place.
    ui.spacing_mut().item_spacing.y = 0.0;
    ScrollArea::vertical().auto_shrink([false, false]).show_rows(ui, row_h, list.len(), |ui, range| {
        egui::Frame::new().inner_margin(egui::Margin::symmetric(16, 0)).show(ui, |ui| {
            for i in range {
                let e = &list[i];
                // Ids from the path: hover-only icons would shift positional ones, and an open menu with them.
                ui.push_id(e.path.as_str(), |ui| {
                    let (rect, r) = ui.allocate_exact_size(vec2(ui.available_width(), row_h), egui::Sense::click());
                    let picked = v.selected.contains(&e.path);
                    let hovered = r.hovered() || ui.rect_contains_pointer(rect);
                    if picked {
                        ui.painter().rect_filled(rect, 8, c.selected);
                    } else if hovered {
                        ui.painter().rect_filled(rect, 8, c.hover);
                    }
                    let thumb = egui::Rect::from_min_size(rect.min + vec2(10.0, 8.0), vec2(24.0, 24.0));
                    let pic = !e.dir && crate::tools::mime(&e.path).starts_with("image/");
                    match pic.then(|| super::viewer::image(ui, store, &e.path)).flatten() {
                        Some(img) => cover(ui, img, thumb, 4),
                        None => crate::icons::paint(
                            ui,
                            egui::Rect::from_center_size(thumb.center(), vec2(16.0, 16.0)),
                            if e.dir { "folder" } else { "file" },
                            c.muted,
                        ),
                    }
                    let right = rect.right();
                    let name_w = (right - 230.0 - (rect.left() + 44.0)).max(40.0);
                    let mut job = egui::text::LayoutJob::simple_singleline(e.name.clone(), egui::FontId::proportional(theme::BODY), c.fg);
                    job.wrap = egui::text::TextWrapping::truncate_at_width(name_w);
                    let g = ui.fonts_mut(|f| f.layout_job(job));
                    ui.painter().galley(rect.min + vec2(44.0, (row_h - g.size().y) / 2.0), g, c.fg);
                    if e.modified > 0 {
                        ui.painter().text(
                            egui::pos2(right - 220.0, rect.center().y),
                            egui::Align2::RIGHT_CENTER,
                            w::when(e.modified),
                            egui::FontId::monospace(theme::META),
                            c.muted,
                        );
                    }
                    ui.painter().text(
                        egui::pos2(right - 134.0, rect.center().y),
                        egui::Align2::RIGHT_CENTER,
                        w::bytes(e.size),
                        egui::FontId::monospace(theme::META),
                        c.muted,
                    );
                    // ⋯ comes before the hover-only icons, so its id (and its open menu) holds.
                    let more = ui
                        .put(egui::Rect::from_center_size(egui::pos2(right - 24.0, rect.center().y), vec2(32.0, 32.0)), |ui: &mut Ui| {
                            w::icon_button(ui, "more", crate::shared::files("actions"))
                        });
                    egui::Popup::menu(&more).show(|ui| {
                        act = act.take().or(entry_menu(ui, e));
                    });
                    if hovered {
                        let at = |x: f32| egui::Rect::from_center_size(egui::pos2(right - x, rect.center().y), vec2(32.0, 32.0));
                        if ui.put(at(107.0), |ui: &mut Ui| w::quiet_icon(ui, "edit", "Rename…", true)).clicked() {
                            act = Some(Act::Rename(e.path.clone()));
                        }
                        if ui.put(at(70.0), |ui: &mut Ui| w::quiet_icon_in(ui, "trash", "Delete…", true, Some(c.danger))).clicked() {
                            act = Some(Act::Delete(vec![e.path.clone()]));
                        }
                    }
                    r.context_menu(|ui| {
                        act = act.take().or(entry_menu(ui, e));
                    });
                    if r.clicked() {
                        let m = ui.input(|i| i.modifiers);
                        if m.shift
                            && let Some(a) = v.anchor.clone()
                        {
                            let (from, to) = (list.iter().position(|x| x.path == a).unwrap_or(i), i);
                            for x in &list[from.min(to)..=from.max(to)] {
                                v.selected.insert(x.path.clone());
                            }
                        } else if m.command {
                            if !v.selected.remove(&e.path) {
                                v.selected.insert(e.path.clone());
                            }
                            v.anchor = Some(e.path.clone());
                        } else if e.dir {
                            act = Some(Act::Enter(e.path.clone()));
                        } else {
                            act = Some(Act::Open(e.path.clone()));
                        }
                    }
                });
            }
        });
    });
    act
}

/// An entry's ⋯ and right-click menu.
fn entry_menu(ui: &mut Ui, e: &Entry) -> Option<Act> {
    let c = w::p(ui);
    let mut act = None;
    let one = || vec![e.path.clone()];
    if !e.dir && crate::tools::mime(&e.path).starts_with("image/") && ui.button("Attach to chat").clicked() {
        act = Some(Act::Attach(one()));
    }
    if ui.button("Export…").clicked() {
        act = Some(Act::Export(one()));
    }
    if ui.button(crate::shared::files("copyPath")).clicked() {
        act = Some(Act::Copy(e.path.clone()));
    }
    ui.separator();
    if ui.button("Rename…").clicked() {
        act = Some(Act::Rename(e.path.clone()));
    }
    if ui.button(crate::shared::files("moveTo")).clicked() {
        act = Some(Act::Move(one()));
    }
    if ui.button(RichText::new("Delete…").color(c.danger)).clicked() {
        act = Some(Act::Delete(one()));
    }
    act
}

/// The bar under the list while rows are picked (the web's selection bar).
fn selection_bar(ui: &mut Ui, c: &crate::theme::Palette, v: &mut FilesView) -> Option<Act> {
    let mut act = None;
    let paths: Vec<String> = v.selected.iter().cloned().collect();
    let pictures = paths.iter().all(|p| crate::tools::mime(p).starts_with("image/"));
    egui::Frame::new().inner_margin(egui::Margin { left: 24, right: 24, top: 4, bottom: 12 }).show(ui, |ui| {
        egui::Frame::new()
            .fill(c.panel)
            .stroke(egui::Stroke::new(1.0, c.edge))
            .corner_radius(12)
            .inner_margin(egui::Margin::symmetric(16, 6))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.horizontal(|ui| {
                    ui.set_min_height(theme::TAP.1);
                    let mut job = egui::text::LayoutJob::default();
                    job.append(&paths.len().to_string(), 0.0, egui::TextFormat::simple(egui::FontId::monospace(theme::BODY), c.fg));
                    job.append(" selected", 0.0, egui::TextFormat::simple(egui::FontId::proportional(theme::BODY), c.fg));
                    ui.label(job);
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if w::icon_button_sm(ui, "close", "Clear the selection").clicked() {
                            v.selected.clear();
                        }
                        if w::danger_link(ui, &format!("Delete {}…", paths.len())).clicked() {
                            act = Some(Act::Delete(paths.clone()));
                        }
                        if w::secondary(ui, None, crate::shared::files("moveTo"), true).clicked() {
                            act = Some(Act::Move(paths.clone()));
                        }
                        if w::secondary(ui, None, "Export…", true).clicked() {
                            act = Some(Act::Export(paths.clone()));
                        }
                        if pictures && w::secondary(ui, None, &format!("Attach {}", paths.len()), true).clicked() {
                            act = Some(Act::Attach(paths.clone()));
                        }
                    });
                });
            });
    });
    act
}

/// Square tiles of pictures (or clips) on one grid, each cropped to fill
/// its tile, the name on hover (the web's `MediaGrid`). Ctrl-click picks a
/// tile when `selected` is given; a click returns the path to open.
pub fn grid(
    ui: &mut Ui,
    store: &Arc<Store>,
    paths: &[String],
    mut selected: Option<&mut BTreeSet<String>>,
    tile: f32,
    inset: f32,
) -> Option<String> {
    let c = w::p(ui);
    let mut open = None;
    let gap = 10.0;
    let width = ui.available_width() - 2.0 * inset;
    let per = ((width + gap) / (tile + gap)).floor().max(1.0) as usize;
    let rows = paths.len().div_ceil(per);
    // Between rows too; `show_rows` counts it into each row's place.
    ui.spacing_mut().item_spacing.y = gap;
    ScrollArea::vertical().auto_shrink([false, false]).show_rows(ui, tile, rows, |ui, range| {
        ui.add_space(if inset > 0.0 { 12.0 } else { 4.0 });
        for row in range {
            ui.horizontal(|ui| {
                ui.add_space(inset);
                ui.spacing_mut().item_spacing.x = gap;
                for p in paths.iter().skip(row * per).take(per) {
                    let (rect, r) = ui.allocate_exact_size(vec2(tile, tile), egui::Sense::click());
                    ui.painter().rect_filled(rect, 8.0, c.tool);
                    // A clip isn't read for its tile.
                    let pic = crate::tools::mime(p).starts_with("image/");
                    match pic.then(|| super::viewer::image(ui, store, p)).flatten() {
                        Some(img) => cover(ui, img, rect, 8),
                        _ => crate::icons::paint(ui, egui::Rect::from_center_size(rect.center(), vec2(24.0, 24.0)), "play", c.muted),
                    }
                    ui.painter().rect_stroke(rect, 8.0, egui::Stroke::new(1.0, c.line), egui::StrokeKind::Inside);
                    let picked = selected.as_ref().is_some_and(|s| s.contains(p));
                    if picked || r.has_focus() {
                        ui.painter().rect_stroke(rect.expand(3.0), 10.0, egui::Stroke::new(2.0, c.accent), egui::StrokeKind::Inside);
                    }
                    if r.hovered() {
                        let name = p.rsplit('/').next().unwrap_or(p).to_string();
                        let g = ui.painter().layout_no_wrap(name, egui::FontId::monospace(theme::META), egui::Color32::WHITE);
                        let at =
                            egui::Rect::from_min_size(rect.left_bottom() + vec2(6.0, -6.0 - g.size().y - 4.0), g.size() + vec2(6.0, 4.0));
                        ui.painter().rect_filled(at, 3.0, egui::Color32::from_black_alpha(190));
                        ui.painter().galley(at.min + vec2(3.0, 2.0), g, egui::Color32::WHITE);
                    }
                    if r.clicked() {
                        match selected.as_mut().filter(|_| ui.input(|i| i.modifiers.command)) {
                            Some(s) => {
                                if !s.remove(p) {
                                    s.insert(p.clone());
                                }
                            }
                            None => open = Some(p.clone()),
                        }
                    }
                }
            });
        }
    });
    open
}

/// Paints a picture filling `rect`, its middle cropped to the tile's
/// shape (the web's `object-fit: cover`).
fn cover(ui: &Ui, img: egui::Image<'static>, rect: egui::Rect, radius: u8) {
    let size = img.load_for_size(ui.ctx(), rect.size()).ok().and_then(|t| t.size());
    let Some(sz) = size.filter(|s| s.x > 0.0 && s.y > 0.0) else {
        // Still loading: the tile shows its fill until the next frame.
        return;
    };
    let (want, have) = (rect.width() / rect.height(), sz.x / sz.y);
    let uv = if have > want {
        let f = want / have;
        egui::Rect::from_min_max(egui::pos2((1.0 - f) / 2.0, 0.0), egui::pos2((1.0 + f) / 2.0, 1.0))
    } else {
        let f = have / want;
        egui::Rect::from_min_max(egui::pos2(0.0, (1.0 - f) / 2.0), egui::pos2(1.0, (1.0 + f) / 2.0))
    };
    img.uv(uv).corner_radius(radius).paint_at(ui, rect);
}

/// Seals what was dropped on the window into the store under `into`; the
/// paths it took. Paths in the app's folder are read here; the rest
/// by the helper (crate::dropped).
pub fn import_dropped(store: &Store, folder: &Path, dropped: &[std::path::PathBuf], into: &str) -> Result<Vec<String>> {
    let into = into.trim_matches('/');
    // Each file is sealed as it is read, never held whole; they join the
    // store's index only once the whole drop is read, so a refused drop
    // adds nothing.
    let mut sealed: Vec<(String, String, u64)> = Vec::new();
    let r = (|| -> Result<()> {
        let mut seal = |name: &str, _len: u64, r: &mut dyn Read| -> Result<()> {
            open_store(store)?;
            let (blob, size) = store.seal_blob(r)?;
            sealed.push((name.to_string(), blob, size));
            Ok(())
        };
        for p in dropped {
            match p.strip_prefix(folder) {
                Ok(rel) if !rel.as_os_str().is_empty() => {
                    let rel = rel.to_string_lossy().into_owned();
                    if rel.split('/').next() == Some(STORE_DIR) {
                        bail!("The store's own files can't be imported.");
                    }
                    let dir = Dir::open_ambient_dir(folder, ambient_authority())?;
                    let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
                    // A link is skipped, as a drop from outside skips it, and the
                    // same caps apply.
                    let meta = dir.symlink_metadata(&rel)?;
                    let found = if meta.is_dir() {
                        let mut found = Vec::new();
                        walk(&dir.open_dir(&rel)?, &name, &mut found, None, &mut |_, e| Err(e))?;
                        found
                    } else if meta.is_file() {
                        vec![(name, meta.len())]
                    } else {
                        vec![]
                    };
                    if found.len() > crate::dropped::MAX_FILES {
                        bail!("A drop takes at most {} files.", crate::dropped::MAX_FILES);
                    }
                    if found.iter().map(|(_, n)| n).sum::<u64>() > crate::dropped::MAX_BYTES {
                        bail!("A drop takes at most 2 GiB.");
                    }
                    let base = rel.rsplit_once('/').map(|(b, _)| format!("{b}/")).unwrap_or_default();
                    for (f, len) in found {
                        let mut file = dir.open(format!("{base}{f}"))?.take(len);
                        seal(&f, len, &mut file)?;
                    }
                }
                _ => crate::sandbox::read_dropped(p, &mut seal)?,
            }
        }
        Ok(())
    })();
    if let Err(e) = r {
        for (_, blob, _) in &sealed {
            let _ = store.vault.delete_blob(blob);
        }
        return Err(e);
    }
    let mut written = Vec::new();
    for (name, blob, size) in sealed {
        let target = if into.is_empty() { name } else { format!("{into}/{name}") };
        written.push(store.add_new_file(&target, blob, size)?);
    }
    if written.is_empty() {
        bail!("Nothing to import.");
    }
    Ok(written)
}

/// Every folder in the store, for Move to….
fn folders(store: &Store) -> Vec<String> {
    let st = store.state();
    let mut out: BTreeSet<String> = st.folders.iter().cloned().collect();
    for p in st.files.keys() {
        let mut at = p.as_str();
        while let Some((parent, _)) = at.rsplit_once('/') {
            out.insert(parent.to_string());
            at = parent;
        }
    }
    out.into_iter().collect()
}

pub fn dialogs(s: &mut Session, ui: &mut Ui) {
    let c = w::p(ui);
    let store = s.store.clone();
    let v = &mut s.files;
    if let Some(imp) = v.import.as_mut() {
        let mut done: Option<bool> = None;
        w::modal(ui, "import").show(ui.ctx(), |ui| {
            ui.set_width(520.0);
            w::heading(ui, "Import", theme::CHAT);
            ui.label(w::muted(ui, "Plain files in the app's folder, sealed into the store."));
            if imp.found.len() > 1 {
                // All: ticks or clears every file; dashed while some are ticked.
                let on = imp.found.iter().filter(|f| f.2).count();
                let mut all = on == imp.found.len();
                let some = on > 0 && !all;
                if ui.add(egui::Checkbox::new(&mut all, "All").indeterminate(some)).changed() {
                    imp.found.iter_mut().for_each(|f| f.2 = all);
                }
            }
            ScrollArea::vertical().max_height(280.0).auto_shrink([false, true]).show(ui, |ui| {
                if imp.found.is_empty() && imp.error.is_none() {
                    ui.label(w::muted(ui, "No plain files in the folder."));
                }
                for (p, n, on) in imp.found.iter_mut() {
                    ui.horizontal(|ui| {
                        ui.checkbox(on, RichText::new(p.as_str()).family(egui::FontFamily::Monospace).size(theme::META));
                        ui.label(w::muted(ui, w::bytes(*n)).family(egui::FontFamily::Monospace));
                    });
                }
            });
            if let Some(e) = &imp.error {
                w::error(ui, e);
            }
            w::row(ui, "Into folder", "", |ui| w::field(ui, &mut imp.into, "Top of the store", false, 300.0));
            ui.checkbox(&mut imp.delete_originals, "Delete originals")
                .on_hover_text("Removes the plain copies. An SSD may keep their data until the drive reuses the space.");
            w::actions(ui, |ui| {
                let n = imp.found.iter().filter(|f| f.2).count();
                if w::primary(ui, &format!("Import {n}"), n > 0).clicked() {
                    done = Some(true);
                }
                if w::cancel(ui) {
                    done = Some(false);
                }
            });
        });
        if let Some(ok) = done {
            if ok {
                let chosen: Vec<String> = imp.found.iter().filter(|f| f.2).map(|f| f.0.clone()).collect();
                let (into, delete) = (imp.into.clone(), imp.delete_originals);
                s.files.import = None;
                let n = chosen.len();
                s.in_background(
                    "Importing",
                    n,
                    move |store, folder| import(store, folder, &chosen, &into, delete).map_err(|e| e.to_string()),
                    super::Msg::Imported,
                );
                return;
            }
            v.import = None;
        }
    }
    if let Some(name) = v.new_folder.as_mut() {
        let mut done = None;
        w::modal(ui, "new-folder").show(ui.ctx(), |ui| {
            ui.set_width(380.0);
            w::heading(ui, "New folder", theme::CHAT);
            let f = w::field(ui, name, "Folder name", false, 380.0);
            w::autofocus(ui, &f);
            let ok = !name.trim().is_empty() && !name.contains('/');
            w::actions(ui, |ui| {
                if w::primary(ui, "Add", ok).clicked() || (ok && w::submitted(ui, &f)) {
                    done = Some(true);
                }
                if w::cancel(ui) {
                    done = Some(false);
                }
            });
        });
        if let Some(ok) = done {
            if ok {
                let path = if v.folder.is_empty() { name.trim().to_string() } else { format!("{}/{}", v.folder, name.trim()) };
                match store.make_folder(&path) {
                    Ok(()) => v.folder = path,
                    Err(e) => v.notice = Some(e.to_string()),
                }
            }
            v.new_folder = None;
        }
    }
    if let Some((from, to)) = v.rename.as_mut() {
        let mut done = None;
        w::modal(ui, "rename-file").show(ui.ctx(), |ui| {
            ui.set_width(420.0);
            w::heading(ui, "Rename", theme::CHAT);
            let f = w::field(ui, to, "New name", false, 420.0);
            w::autofocus(ui, &f);
            let old = from.rsplit('/').next().unwrap_or(from);
            let ok = !to.trim().is_empty() && !to.contains('/') && to.trim() != old;
            w::actions(ui, |ui| {
                if w::primary(ui, "Rename", ok).clicked() || (ok && w::submitted(ui, &f)) {
                    done = Some(true);
                }
                if w::cancel(ui) {
                    done = Some(false);
                }
            });
        });
        if let Some(ok) = done {
            if ok {
                let target = match from.rsplit_once('/') {
                    Some((parent, _)) => format!("{parent}/{}", to.trim()),
                    None => to.trim().to_string(),
                };
                match store.rename(from, &target) {
                    Ok(()) => v.renamed = Some((from.clone(), target)),
                    Err(e) => v.notice = Some(e.to_string()),
                }
                v.selected.clear();
            }
            v.rename = None;
        }
    }
    if let Some((paths, to)) = v.moving.as_mut() {
        let mut done = None;
        let parent = |p: &str| p.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default();
        // Where the items are now, when they share one folder.
        let here = paths.first().map(|p| parent(p)).filter(|h| paths.iter().all(|p| parent(p) == *h));
        let all: Vec<String> = std::iter::once(String::new())
            .chain(folders(&store))
            // Not where they already are, nor a folder into itself.
            .filter(|f| here.as_ref() != Some(f) && !paths.iter().any(|p| f == p || f.starts_with(&format!("{p}/"))))
            .collect();
        w::modal(ui, "move-files").show(ui.ctx(), |ui| {
            ui.set_width(420.0);
            let what = match paths.as_slice() {
                [one] => one.rsplit('/').next().unwrap_or(one).to_string(),
                _ => format!("{} items", paths.len()),
            };
            w::heading(ui, &format!("Move {what}"), theme::CHAT);
            if let Some(h) = &here {
                ui.label(w::muted(ui, format!("In {}", if h.is_empty() { "Store" } else { h })));
            }
            ScrollArea::vertical().max_height(260.0).auto_shrink([false, true]).show(ui, |ui| {
                if all.is_empty() {
                    ui.label(w::muted(ui, "No other folder. Make one with New folder…"));
                }
                for f in &all {
                    let label = if f.is_empty() {
                        RichText::new("Store")
                    } else {
                        RichText::new(f).family(egui::FontFamily::Monospace).size(theme::META)
                    };
                    if ui.selectable_label(to.as_ref() == Some(f), label).clicked() {
                        *to = Some(f.clone());
                    }
                }
            });
            w::actions(ui, |ui| {
                if w::primary(ui, "Move", to.is_some()).clicked() {
                    done = Some(true);
                }
                if w::cancel(ui) {
                    done = Some(false);
                }
            });
        });
        if let Some(ok) = done {
            if ok && let Some(to) = to.as_ref() {
                for p in paths.iter() {
                    let name = p.rsplit('/').next().unwrap_or(p);
                    let target = if to.is_empty() { name.to_string() } else { format!("{to}/{name}") };
                    if target != *p
                        && let Err(e) = store.rename(p, &target)
                    {
                        v.notice = Some(e.to_string());
                        break;
                    }
                }
                v.selected.clear();
            }
            v.moving = None;
        }
    }
    if !v.delete.is_empty() {
        let mut done = None;
        w::modal(ui, "delete-file").show(ui.ctx(), |ui| {
            ui.set_width(380.0);
            let st = store.state();
            let (title, sentence) = match v.delete.as_slice() {
                [p] => {
                    let name = p.rsplit('/').next().unwrap_or(p);
                    // The web's sentences (web/src/Files.tsx).
                    let sentence = if st.files.contains_key(p) {
                        format!("{name} is deleted for good. This can't be undone.")
                    } else {
                        format!("{name} and everything in it are deleted for good. This can't be undone.")
                    };
                    (format!("Delete {name}?"), sentence)
                }
                many => (
                    format!("Delete {} items?", many.len()),
                    format!("These {} items are deleted for good. This can't be undone.", many.len()),
                ),
            };
            drop(st);
            w::heading(ui, &title, theme::CHAT);
            ui.label(w::muted(ui, sentence));
            w::actions(ui, |ui| {
                let b = egui::Button::new(RichText::new("Delete").color(c.panel).font(theme::semibold(theme::BODY)))
                    .stroke(egui::Stroke::NONE)
                    .fill(c.danger)
                    .min_size(vec2(0.0, theme::TAP.1));
                if ui.add(b).clicked() {
                    done = Some(true);
                }
                if w::cancel(ui) {
                    done = Some(false);
                }
            });
        });
        if let Some(ok) = done {
            if ok {
                let mut n = 0;
                for p in &v.delete {
                    match store.delete(p) {
                        Ok(k) => n += k,
                        Err(e) => v.notice = Some(e.to_string()),
                    }
                    v.selected.remove(p);
                }
                if n > 0 {
                    v.notice = Some(format!("{n} deleted."));
                }
            }
            v.delete.clear();
        }
    }
}

/// What the picture picker keeps between frames: the store's change count
/// and the search, and the paths found for them.
type Found = ((u64, String), Arc<Vec<String>>);

/// Forgets the picture picker's paths and searches (on Lock): the next
/// unlocked store counts its changes from 0 again.
pub fn forget(ctx: &egui::Context) {
    ctx.data_mut(|d| {
        d.remove_by_type::<Found>();
        d.remove_by_type::<String>();
    });
}

/// A picture picker for a button: a search box over a grid of the store's
/// pictures, newest first (the web's image picker). The path picked.
pub fn pick_picture(button: &egui::Response, store: &Arc<Store>) -> Option<String> {
    let mut picked = None;
    egui::Popup::menu(button).close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside).show(|ui| {
        ui.set_width(440.0);
        let qid = ui.make_persistent_id((button.id, "pick-search"));
        let mut q = ui.data(|d| d.get_temp::<String>(qid)).unwrap_or_default();
        let f = w::search(ui, "pick-search", &mut q, "Search images", 440.0);
        if !ui.data(|d| d.get_temp::<bool>(qid.with("focused")).unwrap_or(false)) {
            f.request_focus();
            ui.data_mut(|d| d.insert_temp(qid.with("focused"), true));
        }
        let key = (store.generation(), q.clone());
        let list = match ui.data(|d| d.get_temp::<Found>(qid.with("list"))) {
            Some((k, list)) if k == key => list,
            _ => {
                let list: Arc<Vec<String>> = Arc::new(media(store, "image/", &q, Sort::Newest).into_iter().map(|e| e.path).collect());
                ui.data_mut(|d| d.insert_temp(qid.with("list"), (key, list.clone())));
                list
            }
        };
        ui.data_mut(|d| d.insert_temp(qid, q));
        if list.is_empty() {
            ui.label(w::muted(ui, "No images in the store. Drop one on the window to add it."));
            return;
        }
        let rows = list.len().div_ceil(4) as f32;
        ui.allocate_ui(vec2(440.0, (rows * 108.0 + 8.0).min(330.0)), |ui| {
            if let Some(p) = grid(ui, store, &list, None, 98.0, 0.0) {
                picked = Some(p);
            }
        });
        if picked.is_some() {
            ui.data_mut(|d| d.remove::<bool>(qid.with("focused")));
            ui.close();
        }
    });
    picked
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Vault;

    #[test]
    fn import_seals_and_export_copies_back() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("notes.txt"), "plain").unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/a.rs"), "fn a() {}").unwrap();
        let store = Store::open(Vault::create(Vault::folder(dir.path()).unwrap(), "correct horse battery").unwrap()).unwrap();
        let mut unread = Vec::new();
        let found = plain_files(dir.path(), &mut unread).unwrap();
        assert!(unread.is_empty());
        assert_eq!(found.iter().map(|f| f.0.as_str()).collect::<Vec<_>>(), ["notes.txt", "sub/a.rs"], "the store is left out");
        import(&store, dir.path(), &["notes.txt".into(), "sub/a.rs".into()], "in", true).unwrap();
        assert!(!dir.path().join("notes.txt").exists(), "originals deleted");
        assert!(!dir.path().join("sub").exists(), "emptied folders deleted");
        assert_eq!(&*store.read_file("in/sub/a.rs").unwrap(), b"fn a() {}");
        // Another file of the same name keeps both.
        std::fs::write(dir.path().join("notes.txt"), "newer").unwrap();
        import(&store, dir.path(), &["notes.txt".into()], "in", true).unwrap();
        assert_eq!(&*store.read_file("in/notes.txt").unwrap(), b"plain");
        assert_eq!(&*store.read_file("in/notes-2.txt").unwrap(), b"newer");
        store.delete("in/notes-2.txt").unwrap();
        let top: Vec<_> = entries(&store, "", "", Sort::Name).into_iter().map(|e| (e.name, e.dir, e.size)).collect();
        assert_eq!(top, vec![("in".to_string(), true, 14)]);
        assert_eq!(export(&store, dir.path(), "in").unwrap(), "in");
        assert_eq!(std::fs::read_to_string(dir.path().join("in/notes.txt")).unwrap(), "plain");
        assert_eq!(export(&store, dir.path(), "in/notes.txt").unwrap(), "notes.txt");
        assert_eq!(export(&store, dir.path(), "in/notes.txt").unwrap(), "notes-2.txt");
    }
    #[test]
    fn dropped_files_are_sealed_where_they_land_and_never_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::Builder::new().prefix("lyrica-drop-").tempdir_in("/tmp").unwrap();
        std::fs::write(dir.path().join("in-folder.txt"), "a").unwrap();
        std::fs::create_dir(outside.path().join("scans")).unwrap();
        std::fs::write(outside.path().join("scans/p1.png"), "png").unwrap();
        let store = Store::open(Vault::create(Vault::folder(dir.path()).unwrap(), "pass").unwrap()).unwrap();
        let dropped = [dir.path().join("in-folder.txt"), outside.path().join("scans")];
        let got = import_dropped(&store, dir.path(), &dropped, "inbox").unwrap();
        assert_eq!(got, ["inbox/in-folder.txt", "inbox/scans/p1.png"]);
        assert!(dir.path().join("in-folder.txt").exists(), "a drop leaves the original");
        // The same drop again takes new names.
        let again = import_dropped(&store, dir.path(), &dropped[..1], "inbox").unwrap();
        assert_eq!(again, ["inbox/in-folder-2.txt"]);
        assert_eq!(&*store.read_file("inbox/scans/p1.png").unwrap(), b"png");
        // The store's own files can't be dropped into it, but a file whose
        // name only starts like the store's can.
        assert!(import_dropped(&store, dir.path(), &[dir.path().join(STORE_DIR)], "").is_err());
        assert!(import_dropped(&store, dir.path(), &[dir.path().join(STORE_DIR).join("store")], "").is_err());
        std::fs::write(dir.path().join(".lyrica-local-notes.txt"), "n").unwrap();
        assert_eq!(
            import_dropped(&store, dir.path(), &[dir.path().join(".lyrica-local-notes.txt")], "").unwrap(),
            [".lyrica-local-notes.txt"]
        );
        // A link in the folder is skipped, as one from outside is.
        std::os::unix::fs::symlink(dir.path().join(STORE_DIR).join("store"), dir.path().join("link")).unwrap();
        assert!(import_dropped(&store, dir.path(), &[dir.path().join("link")], "").is_err(), "nothing to import");
    }

    /// A plain copy written out is the user's alone, whatever the umask.
    #[test]
    fn an_exported_copy_is_readable_only_by_the_user() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(Vault::create(Vault::folder(dir.path()).unwrap(), "pass").unwrap()).unwrap();
        store.write_file("a.txt", b"plain").unwrap();
        let name = export(&store, dir.path(), "a.txt").unwrap();
        assert_eq!(std::fs::metadata(dir.path().join(name)).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn an_empty_folder_stays_until_deleted_and_moves_with_rename() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(Vault::create(Vault::folder(dir.path()).unwrap(), "pass").unwrap()).unwrap();
        store.make_folder("comics").unwrap();
        assert!(store.make_folder("comics").is_err());
        let top: Vec<_> = entries(&store, "", "", Sort::Name).into_iter().map(|e| (e.name, e.dir)).collect();
        assert_eq!(top, [("comics".to_string(), true)]);
        store.rename("comics", "manga").unwrap();
        assert_eq!(folders(&store), ["manga"]);
        store.delete("manga").unwrap();
        assert!(entries(&store, "", "", Sort::Name).is_empty());
    }

    /// The store counts its changes from 0 at each unlock, so the picker's
    /// list from before Lock would pass for the new one's.
    #[test]
    fn the_picture_picker_starts_afresh_after_lock() {
        let ctx = egui::Context::default();
        crate::theme::install(&ctx);
        egui_extras::install_image_loaders(&ctx);
        let kept = || {
            let dir = tempfile::tempdir().unwrap();
            let store = Arc::new(Store::open(Vault::create(Vault::folder(dir.path()).unwrap(), "pass").unwrap()).unwrap());
            let mut id = None;
            ctx.run_ui(Default::default(), |ui| {
                let b = ui.button("Image…");
                egui::Popup::open_id(ui.ctx(), egui::Popup::default_response_id(&b));
                pick_picture(&b, &store);
                id = Some(b.id);
            })
            .textures_delta
            .clear();
            ctx.data_mut(|d| d.count::<Found>())
        };
        assert_eq!(kept(), 1);
        forget(&ctx);
        assert_eq!(ctx.data_mut(|d| (d.count::<Found>(), d.count::<String>())), (0, 0));
    }
}
