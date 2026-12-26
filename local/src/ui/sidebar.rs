//! The sidebar, as the web's (docs/ux.md, the Workspace rows): New chat
//! and the views, Search over titles and messages, the chats with a
//! double-click rename and a menu with letter shortcuts, a pulsing dot on
//! a chat at work, the hosts' state at the foot, and a right edge dragged
//! from 200 to 440 px.

use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use egui::text::{LayoutJob, TextFormat};
use egui::{Align, Key, Layout, RichText, Ui, vec2};
use regex::Regex;

use super::{Msg, Session, View, Waker, chat, nav, settings, widgets as w};
use crate::agent::Record;
use crate::state::{ChatMeta, Store};
use crate::{shared, theme};

pub const MIN_WIDTH: f32 = 200.0;
pub const MAX_WIDTH: f32 = 440.0;
pub const DEFAULT_WIDTH: f32 = 248.0;
/// Hits shown under a chat before "<n> more in this chat".
const SHOWN: usize = 3;

#[derive(Default)]
pub struct Sidebar {
    /// The width while its edge is dragged.
    dragging: Option<f32>,
    /// Search is open under its row, as the web's disclosure.
    open: bool,
    /// Frames left to give the field the focus: the click that opened it
    /// takes the focus away on the frame it lands.
    focus: u8,
    pub query: String,
    /// When the query last changed, so messages are searched once typing pauses.
    typed: Option<Instant>,
    /// The query messages were last searched for, and what was found.
    asked: String,
    hits: Vec<Hit>,
    /// A chat whose name is being edited in its row: its ID and the text.
    renaming: Option<(String, String)>,
}

/// A chat whose messages match, with up to a few of the matches.
#[derive(Clone, Debug, PartialEq)]
pub struct Hit {
    pub chat: String,
    /// A line of the message around the match, and where the match is in it.
    pub lines: Vec<(String, std::ops::Range<usize>)>,
    /// Matches past the ones shown.
    pub more: usize,
}

impl Drop for Hit {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.lines.iter_mut().for_each(|(l, _)| l.zeroize());
    }
}

/// Whether `q` is long enough to search messages, as the web's `searchable`: 2 characters, or one of a script written
/// without spaces, where a character is often a word.
fn searchable(q: &str) -> bool {
    static UNSPACED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]")
            .unwrap()
    });
    q.chars().count() >= 2 || UNSPACED.is_match(q)
}

/// The messages of `chats` that hold `query`, ignoring case, newest chat first.
pub fn find(store: &Store, chats: &[ChatMeta], query: &str) -> Vec<Hit> {
    let q = query.trim().to_lowercase();
    if !searchable(&q) {
        return vec![];
    }
    let mut out = Vec::new();
    for meta in chats {
        if store.is_closed() {
            return vec![];
        }
        let Ok(records) = store.vault.read_chat::<Record>(&meta.id) else { continue };
        let mut lines = Vec::new();
        let mut count = 0;
        for r in records.iter().filter(|r| matches!(r.role(), "user" | "assistant")) {
            if let Some(line) = around(r.text(), &q) {
                count += 1;
                if lines.len() < SHOWN {
                    lines.push(line);
                }
            }
        }
        if count > 0 {
            out.push(Hit { chat: meta.id.clone(), more: count - lines.len(), lines });
        }
    }
    out
}

/// Up to about 90 characters of `text` around the first match of `q`
/// (already lower case), on one line.
fn around(text: &str, q: &str) -> Option<(String, std::ops::Range<usize>)> {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = flat.to_lowercase();
    // Lower case can change a character's length (İ grows, ẞ shrinks); then
    // the match is found but not marked, since its place in `flat` is unknown.
    let at = lower.find(q)?;
    let same = flat.chars().all(|c| c.to_lowercase().map(char::len_utf8).sum::<usize>() == c.len_utf8());
    if !same {
        let line: String = flat.chars().take(90).collect();
        return Some((line, 0..0));
    }
    let start = flat[..at].char_indices().rev().nth(30).map(|(i, _)| i).unwrap_or(0);
    let end = flat[at..].char_indices().nth(q.chars().count() + 60).map(|(i, _)| at + i).unwrap_or(flat.len());
    let lead = if start > 0 { "…" } else { "" };
    let tail = if end < flat.len() { "…" } else { "" };
    let line = format!("{lead}{}{tail}", &flat[start..end]);
    let m = lead.len() + at - start;
    Some((line, m..m + q.len()))
}

/// The Settings drawer's width (`settings::drawer`), which the sidebar gives way to.
const DRAWER: f32 = 440.0;
/// What the chat keeps beside the sidebar and the drawer: its header's
/// pickers and about 140 px of title.
const CENTRE: f32 = 570.0;

pub fn show(s: &mut Session, ui: &mut Ui, folder: &str, waker: &Waker) {
    let c = w::p(ui);
    let kept = s.store.state().settings.sidebar_width.unwrap_or(DEFAULT_WIDTH).clamp(MIN_WIDTH, MAX_WIDTH);
    // As the web's: a narrow window holds it to 40 % of its width (never
    // under 248 px), and beside the drawer it gives way before the chat does.
    let win = ui.ctx().content_rect().width();
    let drawer = if s.settings.open { DRAWER } else { 0.0 };
    let cap = (win * 0.4).max(DEFAULT_WIDTH).min(win - drawer - CENTRE).clamp(MIN_WIDTH, MAX_WIDTH);
    let width = s.sidebar.dragging.unwrap_or(kept).min(cap);
    let shown = egui::Panel::left("sidebar")
        .exact_size(width)
        .resizable(false)
        .frame(egui::Frame::new().fill(c.side).inner_margin(egui::Margin::symmetric(8, 12)).stroke(egui::Stroke::new(1.0, c.line)))
        .show(ui, |ui| body(s, ui, folder, waker));
    // The right edge drags, as the web's Sidebar width separator; the width is kept once the drag ends.
    let edge =
        egui::Rect::from_x_y_ranges(shown.response.rect.right() - 3.0..=shown.response.rect.right() + 3.0, shown.response.rect.y_range());
    let r = ui.interact(edge, egui::Id::unique("sidebar-width"), egui::Sense::drag()).on_hover_cursor(egui::CursorIcon::ResizeHorizontal);
    if r.hovered() || r.dragged() {
        ui.painter().vline(shown.response.rect.right(), shown.response.rect.y_range(), egui::Stroke::new(2.0, c.edge));
    }
    if r.dragged()
        && let Some(x) = r.interact_pointer_pos()
    {
        s.sidebar.dragging = Some((x.x - shown.response.rect.left()).clamp(MIN_WIDTH, MAX_WIDTH).round());
    }
    if r.drag_stopped()
        && let Some(now) = s.sidebar.dragging.take()
    {
        let _ = s.store.update(|st| st.settings.sidebar_width = Some(now));
    }
}

fn body(s: &mut Session, ui: &mut Ui, folder: &str, waker: &Waker) {
    let c = w::p(ui);
    ui.spacing_mut().item_spacing.y = 2.0;
    ui.horizontal(|ui| {
        ui.add_space(10.0);
        ui.label(RichText::new("Lyrica Local").font(theme::semibold(theme::CHAT)));
    });
    ui.add_space(10.0);
    if nav(ui, Some("plus"), "New chat", false).clicked() {
        chat::new_chat(s);
        close_search(s);
    }
    for (v, icon, label) in
        [(View::Images, "image", "Images"), (View::Translate, "translate", "Translate"), (View::Files, "folder", "Files")]
    {
        if nav(ui, Some(icon), label, s.view == v && s.viewer.is_none()).clicked() {
            s.view = v;
            s.viewer = None;
            // Going to a page that isn't a chat closes the search, as the web's does.
            close_search(s);
        }
    }
    if nav(ui, Some("search"), shared::sidebar("search"), s.sidebar.open).clicked() {
        if s.sidebar.open {
            close_search(s);
        } else {
            s.sidebar.open = true;
            s.sidebar.focus = 2;
        }
    }
    if s.sidebar.open {
        ui.add_space(2.0);
        let before = s.sidebar.query.clone();
        let r = w::search(ui, "sidebar-search", &mut s.sidebar.query, shared::sidebar("searchHint"), ui.available_width());
        if s.sidebar.focus > 0 {
            r.request_focus();
            s.sidebar.focus -= 1;
            ui.ctx().request_repaint();
        }
        if s.sidebar.query != before {
            s.sidebar.typed = Some(Instant::now());
        }
        ask(s, ui, waker);
    }
    ui.add_space(10.0);
    ui.horizontal(|ui| {
        ui.add_space(10.0);
        w::eyebrow(ui, "Chats");
    });
    let hosts = foot_hosts(s);
    let foot = 52.0 + if hosts.is_empty() { 0.0 } else { 30.0 } + if s.busy.is_empty() { 0.0 } else { 30.0 };
    let chats = s.store.state().chats.clone();
    let q = s.sidebar.query.trim().to_lowercase();
    // Chats with matching messages first, in hit order, then those whose title alone matches.
    let hits: Vec<Hit> = if searchable(&q) && s.sidebar.asked.trim().to_lowercase() == q { s.sidebar.hits.clone() } else { vec![] };
    let mut rows: Vec<(&ChatMeta, Option<&Hit>)> = Vec::new();
    for h in &hits {
        if let Some(m) = chats.iter().find(|m| m.id == h.chat) {
            rows.push((m, Some(h)));
        }
    }
    for m in &chats {
        if (q.is_empty() || m.title.to_lowercase().contains(&q)) && !hits.iter().any(|h| h.chat == m.id) {
            rows.push((m, None));
        }
    }
    egui::ScrollArea::vertical().max_height(ui.available_height() - foot).auto_shrink([false, false]).show(ui, |ui| {
        if rows.is_empty() && !q.is_empty() {
            ui.horizontal(|ui| {
                ui.add_space(10.0);
                ui.label(w::muted(ui, shared::sidebar("nothing")));
            });
        }
        for (meta, hit) in rows {
            ui.push_id(&meta.id, |ui| row(s, ui, meta, hit));
        }
    });
    ui.with_layout(Layout::bottom_up(Align::Min), |ui| {
        ui.horizontal(|ui| {
            ui.add_space(10.0);
            ui.add(egui::Label::new(w::mono(ui, folder).color(c.muted).size(theme::CAPTION)).truncate()).on_hover_text(folder);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if w::icon_button(ui, "gear", "Settings").clicked() {
                    s.settings.open = !s.settings.open || s.settings.thread.is_some();
                    s.settings.thread = None;
                }
            });
        });
        ui.separator();
        if !hosts.is_empty() {
            ui.horizontal(|ui| {
                ui.add_space(10.0);
                let each = (ui.available_width() - 10.0) / hosts.len() as f32;
                for (name, dot, word, tip) in hosts {
                    ui.allocate_ui_with_layout(vec2(each, 22.0), Layout::left_to_right(Align::Center), |ui| {
                        ui.spacing_mut().item_spacing.x = 6.0;
                        let color = match dot {
                            w::Dot::Up => c.ok,
                            w::Dot::Away => c.warn,
                            w::Dot::Info => c.info,
                            w::Dot::Down => c.danger,
                            w::Dot::Idle => c.muted,
                        };
                        let (d, _) = ui.allocate_exact_size(vec2(8.0, 8.0), egui::Sense::hover());
                        ui.painter().circle_filled(d.center(), 4.0, color);
                        let line = if word.is_empty() { name.clone() } else { format!("{name} · {word}") };
                        let r = ui.add(egui::Label::new(RichText::new(line.clone()).size(theme::META)).truncate());
                        let full = if tip.is_empty() { line } else { format!("{line}: {tip}") };
                        r.on_hover_text(full);
                    });
                }
            });
            ui.separator();
        }
        if !s.busy.is_empty() {
            super::busy_row(ui, &s.busy);
            ui.separator();
        }
    });
}

/// Searches messages once typing has paused 300 ms, off the window's thread.
fn ask(s: &mut Session, ui: &Ui, waker: &Waker) {
    let q = s.sidebar.query.trim().to_string();
    if !searchable(&q) || q == s.sidebar.asked {
        return;
    }
    let waited = s.sidebar.typed.map(|t| t.elapsed()).unwrap_or(Duration::MAX);
    if waited < Duration::from_millis(300) {
        ui.ctx().request_repaint_after(Duration::from_millis(300) - waited);
        return;
    }
    s.sidebar.asked = q.clone();
    let (store, chats, waker) = (Arc::clone(&s.store), s.store.state().chats.clone(), waker.clone());
    std::thread::spawn(move || {
        let hits = find(&store, &chats, &q);
        waker.send(Msg::Search(q, hits));
    });
}

fn close_search(s: &mut Session) {
    s.sidebar.open = false;
    s.sidebar.query.clear();
    s.sidebar.typed = None;
    s.sidebar.asked.clear();
    s.sidebar.hits.clear();
}

pub fn found(s: &mut Session, query: String, hits: Vec<Hit>) {
    if query == s.sidebar.asked {
        s.sidebar.hits = hits;
    }
}

/// Up to two hosts for the foot: name, dot, a state word unless online, and why.
fn foot_hosts(s: &Session) -> Vec<(String, w::Dot, String, String)> {
    let mut v: Vec<_> = s
        .hosts
        .values()
        .map(|h| {
            let (dot, word, tip) = settings::host_state(&h.status);
            let word = if matches!(dot, w::Dot::Up) { String::new() } else { word.to_lowercase() };
            (h.host.pin.name.clone(), dot, word, tip)
        })
        .collect();
    v.sort_by(|a, b| a.0.cmp(&b.0));
    v.truncate(2);
    v
}

fn row(s: &mut Session, ui: &mut Ui, meta: &ChatMeta, hit: Option<&Hit>) {
    let c = w::p(ui);
    if let Some((id, text)) = s.sidebar.renaming.as_mut().filter(|(id, _)| *id == meta.id) {
        let r = ui.add(
            egui::TextEdit::singleline(text)
                .id_salt("rename")
                .desired_width(ui.available_width())
                .min_size(vec2(0.0, theme::TAP.1))
                .font(egui::FontId::proportional(theme::BODY)),
        );
        if !r.has_focus() && !r.lost_focus() {
            // Starts with the name selected, as the web's does.
            r.request_focus();
            if let Some(mut st) = egui::TextEdit::load_state(ui.ctx(), r.id) {
                let all = egui::text::CCursorRange::two(egui::text::CCursor::new(0), egui::text::CCursor::new(text.chars().count()));
                st.cursor.set_char_range(Some(all));
                st.store(ui.ctx(), r.id);
            }
        }
        let escape = ui.input(|i| i.key_pressed(Key::Escape));
        if escape {
            s.sidebar.renaming = None;
        } else if r.lost_focus() {
            let (id, title) = (id.clone(), text.trim().chars().take(120).collect::<String>());
            if !title.is_empty() && title != meta.title {
                let _ = s.store.update(|st| {
                    if let Some(m) = st.chats.iter_mut().find(|m| m.id == id) {
                        m.title = title;
                    }
                });
            }
            s.sidebar.renaming = None;
        }
        return;
    }
    let on = s.view == View::Chat(meta.id.clone()) && s.viewer.is_none();
    let working = s.chats.get(&meta.id).map(|v| v.live.is_some()).unwrap_or(false);
    let r = nav(ui, None, &meta.title, on);
    if r.clicked() {
        s.view = View::Chat(meta.id.clone());
        s.viewer = None;
    }
    if r.double_clicked() {
        s.sidebar.renaming = Some((meta.id.clone(), meta.title.clone()));
    }
    let r = if working {
        // Pulses as the web's working dot does (app.css `pulse`, 1.4 s).
        let t = ui.input(|i| i.time);
        let a = 0.65 + 0.35 * (t * std::f64::consts::TAU / 1.4).cos() as f32;
        ui.painter().circle_filled(egui::pos2(r.rect.right() - 12.0, r.rect.center().y), 4.0, c.info.gamma_multiply(a));
        ui.ctx().request_repaint_after(Duration::from_millis(50));
        r.on_hover_text("Working")
    } else {
        r
    };
    r.context_menu(|ui| {
        let key = ui.input(|i| {
            if i.key_pressed(Key::R) {
                Some('r')
            } else if i.key_pressed(Key::D) {
                Some('d')
            } else {
                None
            }
        });
        if ui.add(egui::Button::new("Rename…").shortcut_text("R")).clicked() || key == Some('r') {
            s.sidebar.renaming = Some((meta.id.clone(), meta.title.clone()));
            ui.close();
        }
        if ui.add(egui::Button::new(RichText::new("Delete…").color(c.danger)).shortcut_text("D")).clicked() || key == Some('d') {
            s.delete_chat = Some(meta.id.clone());
            ui.close();
        }
    });
    let Some(hit) = hit else { return };
    for (line, m) in &hit.lines {
        let mut job = LayoutJob::default();
        let font = egui::FontId::proportional(theme::META);
        let plain = TextFormat { font_id: font.clone(), color: c.muted, ..Default::default() };
        let mark = TextFormat { font_id: font, color: c.fg, background: c.selected, ..Default::default() };
        job.append(&line[..m.start], 0.0, plain.clone());
        job.append(&line[m.clone()], 0.0, mark);
        job.append(&line[m.end..], 0.0, plain);
        job.wrap.max_rows = 2;
        job.wrap.max_width = ui.available_width() - 20.0;
        ui.horizontal(|ui| {
            ui.add_space(14.0);
            if ui.add(egui::Label::new(job).selectable(false).sense(egui::Sense::click())).clicked() {
                s.view = View::Chat(meta.id.clone());
                s.viewer = None;
            }
        });
    }
    if hit.more > 0 {
        ui.horizontal(|ui| {
            ui.add_space(14.0);
            let word = if hit.more == 1 { "1 more in this chat".to_string() } else { format!("{} more in this chat", hit.more) };
            if ui.add(egui::Label::new(w::muted(ui, word)).selectable(false).sense(egui::Sense::click())).clicked() {
                s.view = View::Chat(meta.id.clone());
                s.viewer = None;
            }
        });
    }
    ui.add_space(4.0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_match_is_marked_in_a_short_line() {
        let (line, m) = around("We met at the\n  harbour café before noon, then walked on.", "harbour").unwrap();
        assert_eq!(&line[m], "harbour");
        assert!(!line.contains('\n'));
        assert!(around("nothing here", "harbour").is_none());
        // One character grows and one shrinks: the lengths balance, the places don't.
        let (_, m) = around("İẞ harbour", "harbour").unwrap();
        assert_eq!(m, 0..0);
        let long = format!("{} harbour {}", "a ".repeat(100), "b ".repeat(100));
        let (line, m) = around(&long, "harbour").unwrap();
        assert!(line.starts_with('…') && line.ends_with('…'));
        assert_eq!(&line[m], "harbour");
    }

    #[test]
    fn search_reads_the_sealed_chats_and_counts_past_three() {
        use crate::store::Vault;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(Vault::create(Vault::folder(dir.path()).unwrap(), "pass").unwrap()).unwrap();
        let meta = |id: &str| ChatMeta {
            id: id.into(),
            title: "t".into(),
            model: None,
            system: String::new(),
            effort: None,
            ablate: None,
            loras: None,
            updated: 0,
        };
        let (a, b) = (crate::store::Vault::new_id(), crate::store::Vault::new_id());
        for n in 0..5 {
            store.vault.append_chat(&a, &Record::user(&format!("Harbour walk {n}"), vec![])).unwrap();
        }
        store.vault.append_chat(&b, &Record::user("Nothing to see", vec![])).unwrap();
        let hits = find(&store, &[meta(&a), meta(&b)], "HARBOUR");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].chat, a);
        assert_eq!((hits[0].lines.len(), hits[0].more), (3, 2));
        assert!(find(&store, &[meta(&a)], "h").is_empty());
        assert!(searchable("猫") && !searchable("h"));
    }
}
