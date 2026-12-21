//! The web's three looks of action (docs/ux.md §3: primary, borderless
//! secondary, link), its fields and its small parts (eyebrow, status dot,
//! muted facts), drawn with the theme's tokens.

use egui::{Align, Color32, CornerRadius, Layout, Response, RichText, Sense, Stroke, Ui, Vec2, vec2};

use crate::icons;
use crate::theme::{self, Palette, palette};

pub fn p(ui: &Ui) -> Palette {
    palette(ui.ctx())
}

/// The filled accent button: one per view, for its main action.
pub fn primary(ui: &mut Ui, text: &str, enabled: bool) -> Response {
    let c = p(ui);
    let b = egui::Button::new(RichText::new(text).font(theme::semibold(theme::BODY)).color(c.accent_fg))
        .stroke(egui::Stroke::NONE)
        .fill(c.accent)
        .corner_radius(CornerRadius::same(theme::CONTROL_RADIUS as u8))
        .min_size(vec2(0.0, theme::TAP.1));
    ui.add_enabled(enabled, b)
}

/// A borderless secondary button, optionally with an icon before its text.
pub fn secondary(ui: &mut Ui, icon: Option<&str>, text: &str, small: bool) -> Response {
    let fg = p(ui).fg;
    secondary_in(ui, icon, text, small, fg)
}

/// A borderless secondary action in the danger colour (a Delete…).
pub fn danger_link(ui: &mut Ui, text: &str) -> Response {
    let danger = p(ui).danger;
    secondary_in(ui, None, text, true, danger)
}

fn secondary_in(ui: &mut Ui, icon: Option<&str>, text: &str, small: bool, fg: Color32) -> Response {
    let c = p(ui);
    let h = if small { 30.0 } else { theme::TAP.1 };
    let size = if small { theme::META } else { theme::BODY };
    let galley = ui.painter().layout_no_wrap(text.to_string(), egui::FontId::proportional(size), fg);
    let icon_w = if icon.is_some() { 16.0 + if text.is_empty() { 0.0 } else { 6.0 } } else { 0.0 };
    let pad = if text.is_empty() {
        (h - 16.0) / 2.0
    } else if small {
        9.0
    } else {
        12.0
    };
    let w = pad * 2.0 + icon_w + galley.size().x;
    let (rect, resp) = ui.allocate_exact_size(vec2(w, h), Sense::click());
    let fill = if resp.is_pointer_button_down_on() {
        c.selected
    } else if resp.hovered() {
        c.hover
    } else {
        Color32::TRANSPARENT
    };
    ui.painter().rect_filled(rect, CornerRadius::same(if small { 7 } else { 8 }), fill);
    let mut x = rect.min.x + pad;
    if let Some(name) = icon {
        icons::paint(ui, egui::Rect::from_min_size(egui::pos2(x, rect.center().y - 8.0), Vec2::splat(16.0)), name, fg);
        x += icon_w;
    }
    ui.painter().galley(egui::pos2(x, rect.center().y - galley.size().y / 2.0), galley, fg);
    if resp.has_focus() {
        ui.painter().rect_stroke(rect.expand(2.0), 8, Stroke::new(2.0, c.accent), egui::StrokeKind::Outside);
    }
    resp
}

/// An icon-only button; its tooltip names it.
pub fn icon_button(ui: &mut Ui, icon: &str, tip: &str) -> Response {
    secondary(ui, Some(icon), "", false).on_hover_text(tip)
}

pub fn icon_button_sm(ui: &mut Ui, icon: &str, tip: &str) -> Response {
    secondary(ui, Some(icon), "", true).on_hover_text(tip)
}

/// Accent text that acts as a link.
pub fn link(ui: &mut Ui, text: &str) -> Response {
    let c = p(ui);
    ui.add(egui::Label::new(RichText::new(text).color(c.accent)).sense(Sense::click())).on_hover_cursor(egui::CursorIcon::PointingHand)
}

/// The 11 px upper-case section label.
pub fn eyebrow(ui: &mut Ui, text: &str) {
    let c = p(ui);
    ui.label(RichText::new(text.to_uppercase()).font(theme::semibold(theme::EYEBROW)).color(c.muted).extra_letter_spacing(0.66));
}

/// Muted text with its numbers (sizes, times, counts, "640×400") in Plex
/// Mono, as docs/ux.md §2 sets numbers.
pub fn muted_facts(ui: &Ui, text: &str, size: f32) -> egui::text::LayoutJob {
    let c = p(ui);
    let mut job = egui::text::LayoutJob::default();
    let numeric = |ch: char| ch.is_ascii_digit() || "×:.,".contains(ch);
    let mut rest = text;
    while !rest.is_empty() {
        // The next run: a number with its joiners, or everything up to one.
        let start_num = rest.starts_with(|ch: char| ch.is_ascii_digit());
        let end = if start_num {
            let e = rest.find(|ch: char| !numeric(ch)).unwrap_or(rest.len());
            // A trailing "." or "," ends the sentence, not the number.
            rest[..e].trim_end_matches(['.', ',', ':']).len()
        } else {
            rest.find(|ch: char| ch.is_ascii_digit()).unwrap_or(rest.len())
        };
        let font = if start_num { egui::FontId::monospace(size - 1.0) } else { egui::FontId::proportional(size) };
        job.append(&rest[..end], 0.0, egui::TextFormat::simple(font, c.muted));
        rest = &rest[end..];
    }
    job
}

pub fn muted(ui: &Ui, text: impl Into<String>) -> RichText {
    RichText::new(text.into()).color(p(ui).muted).size(theme::META)
}

pub fn mono(ui: &Ui, text: impl Into<String>) -> RichText {
    RichText::new(text.into()).family(egui::FontFamily::Monospace).size(theme::META).color(p(ui).fg)
}

pub fn heading(ui: &mut Ui, text: &str, size: f32) {
    ui.label(RichText::new(text).font(theme::semibold(size)));
}

pub fn error(ui: &mut Ui, text: &str) {
    let c = p(ui);
    ui.add(egui::Label::new(RichText::new(text).color(c.danger)).wrap());
}

/// A warn line under a passphrase's Repeat field while the two differ.
pub fn mismatch(ui: &mut Ui, pass: &str, repeat: &str) {
    if !repeat.is_empty() && pass != repeat {
        let c = p(ui);
        ui.label(RichText::new("The two passphrases differ.").color(c.warn).size(theme::META));
    }
}

#[derive(Clone, Copy)]
pub enum Dot {
    Up,
    Away,
    Info,
    Down,
    Idle,
}

/// A status dot and its word.
pub fn status(ui: &mut Ui, dot: Dot, word: &str) {
    let c = p(ui);
    let color = match dot {
        Dot::Up => c.ok,
        Dot::Away => c.warn,
        Dot::Info => c.info,
        Dot::Down => c.danger,
        Dot::Idle => c.muted,
    };
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        let (r, _) = ui.allocate_exact_size(vec2(8.0, 8.0), Sense::hover());
        ui.painter().circle_filled(r.center(), 4.0, color);
        ui.label(RichText::new(word).size(theme::META));
    });
}

/// A single-line field with the web's edge.
pub fn field(ui: &mut Ui, text: &mut String, hint: &str, password: bool, width: f32) -> Response {
    let c = p(ui);
    let frame = egui::Frame::new()
        .fill(c.bg)
        .stroke(Stroke::new(1.0, c.edge))
        .corner_radius(CornerRadius::same(8))
        .inner_margin(egui::Margin::symmetric(10, 8));
    ui.add(
        egui::TextEdit::singleline(text)
            .hint_text(hint)
            .password(password)
            .frame(frame)
            .desired_width(width - 20.0)
            .font(egui::FontId::proportional(theme::BODY)),
    )
}

/// A dialog: the panel colour, the 12 px radius and room inside.
pub fn modal(ui: &Ui, id: &str) -> egui::Modal {
    let c = p(ui);
    let frame = egui::Frame::new()
        .fill(c.panel)
        .stroke(Stroke::new(1.0, c.line))
        .inner_margin(20)
        .corner_radius(theme::RADIUS.1 as u8)
        .shadow(egui::epaint::Shadow { offset: [0, 8], blur: 30, spread: 0, color: Color32::from_black_alpha(50) });
    egui::Modal::new(egui::Id::unique(id)).frame(frame)
}

/// A select as the web draws it: truncated text and the caret icon.
pub fn combo<'a>(id: impl egui::AsIdSalt) -> egui::ComboBox<'a> {
    egui::ComboBox::from_id_salt(id).truncate().icon(|ui, rect, _v, _open| {
        let c = p(ui);
        icons::paint(ui, egui::Rect::from_center_size(rect.center(), Vec2::splat(16.0)), "down", c.muted);
    })
}

/// Whether every word of a search is in a choice's name, id or host, as
/// the web's `matchesModel`.
fn matches(q: &str, c: &super::Choice) -> bool {
    let hay = format!("{} {} {}", c.label, c.r.model, c.host).to_lowercase();
    q.to_lowercase().split_whitespace().all(|w| hay.contains(w))
}

/// A model select as the web's picker: a search box (Enter takes the first
/// match), None, then each choice as "model · host". Returns the pick:
/// `Some(None)` for None, `Some(Some(i))` for `choices[i]`.
pub fn model_select(
    ui: &mut Ui,
    salt: impl std::hash::Hash + std::fmt::Debug,
    shown: RichText,
    width: f32,
    choices: &[super::Choice],
    current: Option<&crate::state::ModelRef>,
    empty: &str,
) -> Option<Option<usize>> {
    let qid = ui.make_persistent_id((&salt, "search"));
    let (placeholder, none) = crate::shared::model_search(choices.len());
    let mut picked = None;
    let open = combo(egui::IdSalt::new(&salt))
        .selected_text(shown)
        .width(width)
        // A click in the search box keeps the list open.
        .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside)
        .show_ui(ui, |ui| {
            let kept = ui.data(|d| d.get_temp::<String>(qid));
            let mut q = kept.clone().unwrap_or_default();
            if !choices.is_empty() {
                let f = field(ui, &mut q, &placeholder, false, ui.available_width());
                if kept.is_none() {
                    f.request_focus();
                }
                if submitted(ui, &f) {
                    picked = choices.iter().position(|c| matches(&q, c)).map(Some);
                }
            }
            if ui.selectable_label(current.is_none(), RichText::new("None").size(theme::META)).clicked() {
                picked = Some(None);
            }
            let mut any = false;
            for (i, c) in choices.iter().enumerate().filter(|(_, c)| matches(&q, c)) {
                any = true;
                let text = RichText::new(format!("{}  ·  {}", c.label, c.host)).size(theme::META);
                if ui.selectable_label(current == Some(&c.r), text).on_hover_text(&c.tip).clicked() {
                    picked = Some(Some(i));
                }
            }
            if choices.is_empty() {
                ui.label(muted(ui, empty));
            } else if !any {
                ui.label(muted(ui, none));
            }
            ui.data_mut(|d| d.insert_temp(qid, q));
            if picked.is_some() {
                ui.close();
            }
        })
        .inner
        .is_some();
    // The search starts empty each time the list opens.
    if !open {
        ui.data_mut(|d| d.remove::<String>(qid));
    }
    picked
}

/// A disclosure's icon from the one set: right while closed, down while open.
pub fn chevron(ui: &mut Ui, openness: f32, r: &Response) {
    let c = p(ui);
    let rect = egui::Rect::from_center_size(r.rect.center(), Vec2::splat(14.0));
    icons::paint(ui, rect, if openness > 0.5 { "down" } else { "right" }, c.muted);
}

/// A dialog's Cancel: clicked, or Escape pressed while the dialog is open.
pub fn cancel(ui: &mut Ui) -> bool {
    secondary(ui, None, "Cancel", false).clicked() || ui.input(|i| i.key_pressed(egui::Key::Escape))
}

/// Enter in a single-line field: pressed while it had focus.
pub fn submitted(ui: &Ui, r: &Response) -> bool {
    (r.has_focus() || r.lost_focus()) && ui.input(|i| i.key_pressed(egui::Key::Enter))
}

/// Focuses a field when nothing else has focus.
pub fn autofocus(ui: &Ui, r: &Response) {
    if ui.memory(|m| m.focused().is_none()) {
        r.request_focus();
    }
}

/// A dialog's row of actions, right-aligned, one control high.
pub fn actions<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    let width = ui.available_width();
    ui.allocate_ui_with_layout(vec2(width, theme::TAP.1), Layout::right_to_left(Align::Center), add).inner
}

/// A labelled row of a drawer: label on the left, control on the right.
pub fn row<R>(ui: &mut Ui, label: &str, tip: &str, add: impl FnOnce(&mut Ui) -> R) -> R {
    ui.horizontal(|ui| {
        let l = ui
            .allocate_ui_with_layout(vec2(150.0, theme::TAP.1), Layout::left_to_right(Align::Center), |ui| {
                ui.set_min_width(150.0);
                ui.label(RichText::new(label).size(theme::BODY))
            })
            .inner;
        if !tip.is_empty() {
            l.on_hover_text(tip);
        }
        ui.with_layout(Layout::left_to_right(Align::Center), add).inner
    })
    .inner
}

/// A bar to drag along, as the web's range input: a thin rail, the part
/// before the knob in the accent. Returns true while the value changes.
pub fn scrub(ui: &mut Ui, value: &mut f64, max: f64, width: f32, label: &str) -> Response {
    let c = p(ui);
    let (rect, mut r) = ui.allocate_exact_size(vec2(width, 24.0), egui::Sense::click_and_drag());
    let max = max.max(1e-6);
    if let Some(pos) = r.interact_pointer_pos()
        && (r.dragged() || r.clicked())
    {
        let f = ((pos.x - rect.left()) / rect.width()).clamp(0.0, 1.0);
        *value = f64::from(f) * max;
        r.mark_changed();
    }
    let f = (*value / max).clamp(0.0, 1.0) as f32;
    let y = rect.center().y;
    let x = rect.left() + rect.width() * f;
    let painter = ui.painter();
    painter.line_segment([egui::pos2(rect.left(), y), egui::pos2(rect.right(), y)], egui::Stroke::new(4.0, c.line));
    painter.line_segment([egui::pos2(rect.left(), y), egui::pos2(x, y)], egui::Stroke::new(4.0, c.accent));
    let knob = if r.hovered() || r.dragged() { 7.0 } else { 6.0 };
    painter.circle_filled(egui::pos2(x, y), knob, c.accent);
    r.widget_info(|| egui::WidgetInfo::slider(ui.is_enabled(), f64::from(f), label));
    r.on_hover_text(label)
}

/// The web's segmented control; returns the index chosen this frame.
pub fn segmented(ui: &mut Ui, options: &[&str], current: usize) -> Option<usize> {
    let c = p(ui);
    let mut picked = None;
    egui::Frame::new().fill(c.tool).corner_radius(CornerRadius::same(8)).inner_margin(2).show(ui, |ui| {
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 2.0;
            // In a right-to-left row the first option still comes first.
            let mut order: Vec<(usize, &&str)> = options.iter().enumerate().collect();
            if ui.layout().main_dir() == egui::Direction::RightToLeft {
                order.reverse();
            }
            for (i, o) in order {
                let on = i == current;
                let text = if on {
                    RichText::new(*o).font(theme::semibold(theme::META)).color(c.accent)
                } else {
                    RichText::new(*o).size(theme::META)
                };
                let b = egui::Button::new(text)
                    .stroke(egui::Stroke::NONE)
                    .fill(if on { c.panel } else { Color32::TRANSPARENT })
                    .corner_radius(CornerRadius::same(6))
                    .min_size(vec2(0.0, 32.0));
                if ui.add(b).clicked() && !on {
                    picked = Some(i);
                }
            }
        });
    });
    picked
}

/// A card: the panel colour, a line edge and the 12 px radius.
pub fn card<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    let c = p(ui);
    egui::Frame::new()
        .fill(c.panel)
        .stroke(Stroke::new(1.0, c.line))
        .corner_radius(CornerRadius::same(theme::RADIUS.1 as u8))
        .inner_margin(14)
        .show(ui, add)
        .inner
}

/// A moment in local time.
pub fn when(secs: u64) -> String {
    // The user's own clock, as the web shows a time: "23:27" today, else "15 Dec 23:27".
    let tz = jiff::tz::TimeZone::system();
    let Ok(t) = jiff::Timestamp::from_second(secs as i64) else { return String::new() };
    let at = t.to_zoned_datetime(tz.clone());
    let hm = at.strftime("%H:%M").to_string();
    if at.date() == jiff::Timestamp::now().to_zoned_datetime(tz).date() { hm } else { format!("{} {} {hm}", at.day(), at.strftime("%b")) }
}

/// Bytes as the web writes them (`size` in web/src/Transfer.tsx): binary
/// units, one decimal below 10.
pub fn bytes(n: u64) -> String {
    if n < 1024 {
        return format!("{n} B");
    }
    let mut v = n as f64 / 1024.0;
    let mut unit = 0;
    const UNITS: [&str; 4] = ["KiB", "MiB", "GiB", "TiB"];
    while v >= 1024.0 && unit < UNITS.len() - 1 {
        v /= 1024.0;
        unit += 1;
    }
    if v < 10.0 { format!("{v:.1} {}", UNITS[unit]) } else { format!("{} {}", v.round(), UNITS[unit]) }
}

/// A quiet icon button, as the web's `.msg-actions .icon-btn`: the icon
/// muted, the fill and the foreground colour on hover.
pub fn quiet_icon(ui: &mut Ui, icon: &str, tip: &str, enabled: bool) -> Response {
    quiet_icon_in(ui, icon, tip, enabled, None)
}

pub fn quiet_icon_in(ui: &mut Ui, icon: &str, tip: &str, enabled: bool, color: Option<Color32>) -> Response {
    let c = p(ui);
    let (rect, resp) = ui.allocate_exact_size(vec2(30.0, 30.0), if enabled { Sense::click() } else { Sense::hover() });
    let hot = enabled && (resp.hovered() || resp.has_focus());
    if hot {
        ui.painter().rect_filled(rect, CornerRadius::same(7), c.hover);
    }
    let fg = color.unwrap_or(if hot { c.fg } else { c.muted });
    let fg = if enabled { fg } else { fg.gamma_multiply(0.5) };
    icons::paint(ui, egui::Rect::from_center_size(rect.center(), Vec2::splat(16.0)), icon, fg);
    if resp.has_focus() {
        ui.painter().rect_stroke(rect.expand(2.0), 8, Stroke::new(2.0, c.accent), egui::StrokeKind::Outside);
    }
    resp.on_hover_text(tip)
}

/// How long Copy reads Copied (web/src/CopyButton.tsx `RESULT_MS`).
const COPIED_FOR: f64 = 2.0;

/// Whether the copy button `id` was pressed in the last two seconds; asks
/// for a repaint when it runs out.
fn copied(ui: &Ui, id: egui::Id) -> bool {
    let at: Option<f64> = ui.data(|d| d.get_temp(id));
    let now = ui.input(|i| i.time);
    match at {
        Some(t) if now - t < COPIED_FOR => {
            ui.ctx().request_repaint_after(std::time::Duration::from_secs_f64(COPIED_FOR - (now - t)));
            true
        }
        _ => false,
    }
}

fn mark_copied(ui: &Ui, id: egui::Id, text: &str) {
    ui.ctx().copy_text(text.to_string());
    let now = ui.input(|i| i.time);
    ui.data_mut(|d| d.insert_temp(id, now));
}

/// Copy as an icon (the web's `CopyIconButton`): a check and the tooltip
/// Copied for two seconds.
pub fn copy_icon(ui: &mut Ui, salt: impl std::hash::Hash + std::fmt::Debug, text: &str) -> Response {
    let id = ui.make_persistent_id(("copy", salt));
    let done = copied(ui, id);
    let c = p(ui);
    let r = if done {
        quiet_icon_in(ui, "check", crate::shared::message("copied"), true, Some(c.ok))
    } else {
        quiet_icon(ui, "copy", crate::shared::message("copy"), true)
    };
    if r.clicked() {
        mark_copied(ui, id, text);
    }
    r
}

/// Copy as a small text button (the web's `CopyButton`): it reads Copied
/// for two seconds.
pub fn copy_button(ui: &mut Ui, salt: impl std::hash::Hash + std::fmt::Debug, text: &str, label: &str) -> Response {
    let id = ui.make_persistent_id(("copy", salt));
    let shown = if copied(ui, id) { crate::shared::message("copied") } else { label };
    let r = secondary(ui, None, shown, true);
    if r.clicked() {
        mark_copied(ui, id, text);
    }
    r
}

/// A search box with the search icon, as the web's `input[type=search]`.
pub fn search(ui: &mut Ui, id: &str, text: &mut String, hint: &str, width: f32) -> Response {
    let c = p(ui);
    let frame = egui::Frame::new()
        .fill(c.bg)
        .stroke(Stroke::new(1.0, c.edge))
        .corner_radius(CornerRadius::same(8))
        .inner_margin(egui::Margin { left: 30, right: 10, top: 7, bottom: 7 });
    let r = ui.add(
        egui::TextEdit::singleline(text)
            .id_salt(id)
            .hint_text(hint)
            .frame(frame)
            .desired_width(width)
            .font(egui::FontId::proportional(theme::META)),
    );
    icons::paint(ui, egui::Rect::from_center_size(r.rect.left_center() + vec2(16.0, 0.0), Vec2::splat(14.0)), "search", c.muted);
    // Escape empties it, as the web's search boxes do.
    // egui gives up the focus on Escape before this runs, so a just-lost focus counts.
    if (r.has_focus() || r.lost_focus()) && ui.input(|i| i.key_pressed(egui::Key::Escape)) {
        text.clear();
    }
    r
}
