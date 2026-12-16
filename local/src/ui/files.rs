//! The Files view: the store's tree as the web's Files panel shows it
//! (Files | Images, folder crumbs, a row per entry with ⋯), Import… from
//! the app's folder and Export… back to it.

use std::path::Path;

use anyhow::{Result, anyhow, bail};
use cap_std::ambient_authority;
use cap_std::fs::Dir;
use egui::{Align, Layout, RichText, ScrollArea, Ui, vec2};

use super::{Session, widgets as w};
use crate::state::Store;
use crate::store::STORE_DIR;
use crate::theme;

#[derive(Default)]
pub struct FilesView {
    pub folder: String,
    pub images: bool,
    pub notice: Option<String>,
    pub import: Option<Import>,
    pub rename: Option<(String, String)>,
    pub delete: Option<String>,
}

pub struct Import {
    pub found: Vec<(String, u64, bool)>,
    pub into: String,
    pub delete_originals: bool,
}

/// Plain files under the app's folder, its store and the binary left out.
pub fn plain_files(folder: &Path) -> Result<Vec<(String, u64)>> {
    let dir = Dir::open_ambient_dir(folder, ambient_authority())?;
    let me = std::env::current_exe().ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()));
    let mut out = Vec::new();
    walk(&dir, "", &mut out, me.as_deref())?;
    out.sort();
    Ok(out)
}

fn walk(dir: &Dir, prefix: &str, out: &mut Vec<(String, u64)>, skip: Option<&str>) -> Result<()> {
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
            walk(&e.open_dir()?, &path, out, skip)?;
        } else if ft.is_file() {
            out.push((path, e.metadata()?.len()));
        }
    }
    Ok(())
}

/// Seals the chosen plain files into the store under `into`.
fn import(store: &Store, folder: &Path, files: &[String], into: &str, delete: bool) -> Result<usize> {
    let dir = Dir::open_ambient_dir(folder, ambient_authority())?;
    let into = into.trim_matches('/');
    for f in files {
        let bytes = zeroize::Zeroizing::new(dir.read(f)?);
        let target = if into.is_empty() { f.clone() } else { format!("{into}/{f}") };
        store.write_file(&target, &bytes)?;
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
        let rel = if p == path { name.clone() } else { format!("{name}{}", &p[path.len()..]) };
        if let Some((parent, _)) = rel.rsplit_once('/') {
            dir.create_dir_all(parent)?;
        }
        dir.write(&rel, &*store.read_file(&p)?)?;
    }
    Ok(name)
}

/// The entries directly in `folder`: (name, is folder, size).
fn entries(store: &Store, folder: &str, images: bool) -> Vec<(String, bool, u64)> {
    let prefix = if folder.is_empty() { String::new() } else { format!("{folder}/") };
    let mut out: Vec<(String, bool, u64)> = Vec::new();
    for (p, size) in store.list(folder) {
        let Some(rest) = p.strip_prefix(&prefix) else {
            continue;
        };
        if images && !crate::tools::mime(&p).starts_with("image/") {
            continue;
        }
        match rest.split_once('/') {
            Some((dir, _)) => match out.iter_mut().find(|e| e.0 == dir && e.1) {
                Some(e) => e.2 += size,
                None => out.push((dir.to_string(), true, size)),
            },
            None => out.push((rest.to_string(), false, size)),
        }
    }
    out.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    out
}

pub fn ui(s: &mut Session, ui: &mut Ui, folder: &Path) {
    let c = w::p(ui);
    let store = s.store.clone();
    let v = &mut s.files;
    let mut open = None;
    egui::Frame::new().inner_margin(egui::Margin::symmetric(24, 10)).show(ui, |ui| {
        ui.horizontal(|ui| {
            // Every view's header is one control tall, so titles line up.
            ui.set_min_height(theme::TAP.1);
            ui.label(RichText::new("Files").font(theme::semibold(theme::CHAT)));
            ui.add_space(8.0);
            if let Some(i) = w::segmented(ui, &["Files", "Images"], usize::from(v.images)) {
                v.images = i == 1;
                v.folder.clear();
            }
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if w::secondary(ui, Some("plus"), "Import…", true).on_hover_text("Seal files from the app's folder").clicked() {
                    v.import = Some(Import {
                        found: plain_files(folder).unwrap_or_default().into_iter().map(|(p, n)| (p, n, false)).collect(),
                        into: v.folder.clone(),
                        delete_originals: true,
                    });
                }
            });
        });
        // Crumbs.
        ui.horizontal(|ui| {
            if w::link(ui, "Store").clicked() {
                v.folder.clear();
            }
            let parts: Vec<String> = v.folder.split('/').filter(|p| !p.is_empty()).map(str::to_string).collect();
            for (i, part) in parts.iter().enumerate() {
                ui.label(w::muted(ui, "/"));
                if w::link(ui, part).clicked() {
                    v.folder = parts[..=i].join("/");
                }
            }
        });
        if let Some(n) = &v.notice {
            ui.label(w::muted(ui, n.clone()));
        }
    });
    ui.separator();
    let list = entries(&store, &v.folder, v.images);
    ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
        egui::Frame::new().inner_margin(egui::Margin::symmetric(16, 4)).show(ui, |ui| {
            if list.is_empty() {
                ui.add_space(24.0);
                ui.label(w::muted(ui, if v.images { "No images." } else { "No files." }));
            }
            for (name, dir, size) in &list {
                let path = if v.folder.is_empty() { name.clone() } else { format!("{}/{name}", v.folder) };
                let (rect, r) = ui.allocate_exact_size(vec2(ui.available_width(), theme::TAP.1), egui::Sense::click());
                if r.hovered() {
                    ui.painter().rect_filled(rect, 8, c.hover);
                }
                crate::icons::paint(
                    ui,
                    egui::Rect::from_min_size(rect.min + vec2(8.0, 10.0), vec2(16.0, 16.0)),
                    if *dir { "folder" } else { "file" },
                    c.muted,
                );
                ui.painter().text(
                    rect.min + vec2(32.0, 18.0),
                    egui::Align2::LEFT_CENTER,
                    name,
                    egui::FontId::proportional(theme::BODY),
                    c.fg,
                );
                ui.painter().text(
                    rect.right_center() - vec2(44.0, 0.0),
                    egui::Align2::RIGHT_CENTER,
                    w::bytes(*size),
                    egui::FontId::monospace(theme::META),
                    c.muted,
                );
                if r.clicked() {
                    if *dir {
                        v.folder = path.clone();
                    } else {
                        open = Some(path.clone());
                    }
                }
                let more = ui.put(egui::Rect::from_min_size(rect.right_top() - vec2(36.0, 0.0), vec2(36.0, 36.0)), |ui: &mut Ui| {
                    w::icon_button(ui, "more", "More")
                });
                egui::Popup::menu(&more).show(|ui| {
                    if ui.button("Export…").clicked() {
                        v.notice = Some(
                            export(&store, folder, &path)
                                .map(|n| format!("Exported as {n} (not encrypted)."))
                                .unwrap_or_else(|e| e.to_string()),
                        );
                    }
                    if ui.button("Rename…").clicked() {
                        v.rename = Some((path.clone(), path.clone()));
                    }
                    if ui.button(RichText::new("Delete…").color(c.danger)).clicked() {
                        v.delete = Some(path.clone());
                    }
                });
            }
        });
    });
    dialogs(s, ui, folder);
    if let Some(p) = open {
        super::viewer::open(s, &p);
    }
}

fn dialogs(s: &mut Session, ui: &mut Ui, folder: &Path) {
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
                if imp.found.is_empty() {
                    ui.label(w::muted(ui, "No plain files in the folder."));
                }
                for (p, n, on) in imp.found.iter_mut() {
                    ui.horizontal(|ui| {
                        ui.checkbox(on, RichText::new(p.as_str()).family(egui::FontFamily::Monospace).size(theme::META));
                        ui.label(w::muted(ui, w::bytes(*n)).family(egui::FontFamily::Monospace));
                    });
                }
            });
            w::row(ui, "Into folder", "", |ui| w::field(ui, &mut imp.into, "Top of the store", false, 300.0));
            ui.checkbox(&mut imp.delete_originals, "Delete originals")
                .on_hover_text("Removes the plain copies; an SSD may keep their data until the drive reuses the space");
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
                let r = import(&store, folder, &chosen, &imp.into, imp.delete_originals);
                v.notice = Some(match r {
                    Ok(n) => format!("{n} imported."),
                    Err(e) => e.to_string(),
                });
            }
            v.import = None;
        }
    }
    if let Some((from, to)) = v.rename.as_mut() {
        let mut done = None;
        w::modal(ui, "rename-file").show(ui.ctx(), |ui| {
            ui.set_width(420.0);
            w::heading(ui, "Rename or move", theme::CHAT);
            w::field(ui, to, "", false, 420.0);
            w::actions(ui, |ui| {
                if w::primary(ui, "Rename", !to.trim().is_empty() && to != from).clicked() {
                    done = Some(true);
                }
                if w::cancel(ui) {
                    done = Some(false);
                }
            });
        });
        if let Some(ok) = done {
            if ok && let Err(e) = store.rename(from, to.trim().trim_matches('/')) {
                v.notice = Some(e.to_string());
            }
            v.rename = None;
        }
    }
    if let Some(p) = v.delete.clone() {
        let mut done = None;
        w::modal(ui, "delete-file").show(ui.ctx(), |ui| {
            ui.set_width(380.0);
            let name = p.rsplit('/').next().unwrap_or(&p);
            let folder = !store.state().files.contains_key(&p);
            w::heading(ui, &format!("Delete {name}?"), theme::CHAT);
            // The web's sentence (web/src/Files.tsx).
            ui.label(w::muted(
                ui,
                if folder {
                    format!("{name} and everything in it are deleted for good. This can't be undone.")
                } else {
                    format!("{name} is deleted for good. This can't be undone.")
                },
            ));
            w::actions(ui, |ui| {
                let b = egui::Button::new(RichText::new("Delete").color(egui::Color32::WHITE).font(theme::semibold(theme::BODY)))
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
                v.notice = Some(store.delete(&p).map(|n| format!("{n} deleted.")).unwrap_or_else(|e| e.to_string()));
            }
            v.delete = None;
        }
    }
    let _ = anyhow!("");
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
        let found = plain_files(dir.path()).unwrap();
        assert_eq!(found.iter().map(|f| f.0.as_str()).collect::<Vec<_>>(), ["notes.txt", "sub/a.rs"], "the store is left out");
        import(&store, dir.path(), &["notes.txt".into(), "sub/a.rs".into()], "in", true).unwrap();
        assert!(!dir.path().join("notes.txt").exists(), "originals deleted");
        assert!(!dir.path().join("sub").exists(), "emptied folders deleted");
        assert_eq!(&*store.read_file("in/sub/a.rs").unwrap(), b"fn a() {}");
        assert_eq!(entries(&store, "", false), vec![("in".to_string(), true, 14)]);
        assert_eq!(export(&store, dir.path(), "in").unwrap(), "in");
        assert_eq!(std::fs::read_to_string(dir.path().join("in/notes.txt")).unwrap(), "plain");
        assert_eq!(export(&store, dir.path(), "in/notes.txt").unwrap(), "notes.txt");
        assert_eq!(export(&store, dir.path(), "in/notes.txt").unwrap(), "notes-2.txt");
    }
}
