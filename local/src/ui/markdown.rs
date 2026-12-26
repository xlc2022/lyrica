//! GitHub Markdown drawn as prose (docs/ux.md, "Tables and other Markdown
//! in a message"): bold in Plex SemiBold, lists with their markers on the
//! text's first line, code coloured as the viewer colours it, tables, task
//! lists and quotes. Raw HTML shows as its text. A picture in the store
//! shows inline, as the web's (at most 420 by 320 px, a click opens it);
//! any other picture shows as its alt text: nothing is fetched.

use egui::text::{LayoutJob, TextFormat};
use egui::{Align, FontFamily, FontId, Layout, RichText, Sense, Stroke, Ui, Vec2};
use pulldown_cmark::{Alignment, CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use std::ops::Range;
use std::sync::Arc;

use crate::state::Store;
use crate::theme::{self, Palette};

/// Where a picture's path is looked up: the store, and the path of the file
/// the text is in (`""` for a chat), which relative paths start from.
pub type Pictures<'a> = Option<(&'a Arc<Store>, &'a str)>;

/// A table cell laid out, with its links.
type Cell = (std::sync::Arc<egui::Galley>, Vec<(Range<usize>, String)>);

/// A run of inline text with the byte ranges that are links.
#[derive(Default)]
struct Run {
    job: LayoutJob,
    links: Vec<(Range<usize>, String)>,
}

impl Run {
    fn is_empty(&self) -> bool {
        self.job.text.trim().is_empty()
    }
}

#[derive(Default, Clone, Copy)]
struct Inline {
    strong: bool,
    emphasis: bool,
    strike: bool,
    code: bool,
    link: bool,
}

struct List {
    next: Option<u64>,
}

#[derive(Default)]
struct Table {
    align: Vec<Alignment>,
    rows: Vec<Vec<Run>>,
    head_rows: usize,
}

struct State<'a> {
    c: &'a Palette,
    size: f32,
    run: Run,
    inline: Inline,
    href: Vec<String>,
    heading: Option<HeadingLevel>,
    lists: Vec<List>,
    marker: Option<String>,
    quote: usize,
    code: Option<(String, String)>,
    table: Option<Table>,
    in_image: bool,
    /// The picture being read was drawn, so its alt text is left out.
    drawn: bool,
    /// The picture being read is a link in a table's cell: where its text starts there.
    cell_link: Option<usize>,
    pics: Pictures<'a>,
    blocks: usize,
    item_open: bool,
    clicked: Option<String>,
}

fn state<'a>(c: &'a Palette, size: f32, pics: Pictures<'a>) -> State<'a> {
    State {
        c,
        size,
        run: Run::default(),
        inline: Inline::default(),
        href: Vec::new(),
        heading: None,
        lists: Vec::new(),
        marker: None,
        quote: 0,
        code: None,
        table: None,
        in_image: false,
        drawn: false,
        cell_link: None,
        pics,
        blocks: 0,
        item_open: false,
        clicked: None,
    }
}

/// Draws `text`; returns the target of a link the user clicked.
pub fn show(ui: &mut Ui, c: &Palette, text: &str, size: f32, pics: Pictures) -> Option<String> {
    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS);
    let mut s = state(c, size, pics);
    ui.vertical(|ui| {
        ui.spacing_mut().item_spacing.y = 0.0;
        for ev in Parser::new_ext(text, opts) {
            s.event(ui, ev);
        }
        s.flush(ui);
    });
    s.clicked
}

impl State<'_> {
    fn font(&self) -> FontId {
        let size = match self.heading {
            Some(HeadingLevel::H1) => theme::TITLE,
            Some(HeadingLevel::H2) => theme::CHAT,
            Some(_) => theme::BODY,
            None => self.size,
        };
        if self.inline.code {
            FontId::monospace(size - 1.0)
        } else if self.inline.strong || self.heading.is_some() {
            FontId::new(size, FontFamily::Name("semibold".into()))
        } else {
            FontId::proportional(size)
        }
    }

    fn push(&mut self, text: &str) {
        if self.in_image && self.drawn {
            return;
        }
        let c = self.c;
        let mut f = TextFormat::simple(self.font(), if self.quote > 0 { c.muted } else { c.fg });
        f.italics = self.inline.emphasis;
        if self.inline.strike {
            f.strikethrough = Stroke::new(1.0, f.color);
        }
        if self.inline.code {
            f.background = c.tool;
        }
        if self.inline.link {
            f.color = c.accent;
            f.underline = Stroke::new(1.0, c.accent);
        }
        if self.in_image {
            f.color = c.muted;
        }
        let start = self.run.job.text.len();
        self.run.job.append(text, 0.0, f);
        if let (true, Some(h)) = (self.inline.link, self.href.last()) {
            self.run.links.push((start..self.run.job.text.len(), h.clone()));
        }
    }

    /// 10 px between blocks; a list's items sit 4 px apart.
    fn gap(&mut self, ui: &mut Ui, item: bool) {
        if self.blocks > 0 {
            ui.add_space(if item { 4.0 } else { 10.0 });
        }
        self.blocks += 1;
    }

    fn indent(&self) -> f32 {
        self.lists.len().saturating_sub(1) as f32 * 22.0 + self.quote as f32 * 14.0
    }

    /// Draws the pending run as one block.
    fn flush(&mut self, ui: &mut Ui) {
        if self.run.is_empty() && self.marker.is_none() {
            self.run = Run::default();
            return;
        }
        let run = std::mem::take(&mut self.run);
        let marker = self.marker.take();
        self.gap(ui, marker.is_some() && self.item_open);
        self.item_open = true;
        let indent = self.indent();
        let in_list = !self.lists.is_empty();
        let quote = self.quote;
        let c = self.c;
        let size = self.size;
        let clicked = ui
            .horizontal_top(|ui| {
                ui.spacing_mut().item_spacing.x = 0.0;
                ui.add_space(indent);
                if quote > 0 {
                    // Room for the quote's rule, drawn once the text's height is known.
                    ui.add_space(14.0);
                }
                if in_list {
                    // The marker, on the first line's baseline, right-aligned in its column.
                    ui.allocate_ui_with_layout(Vec2::new(22.0, 0.0), Layout::right_to_left(Align::Min), |ui| {
                        ui.add_space(6.0);
                        if let Some(m) = &marker {
                            let color = if m.starts_with('☐') || m.starts_with('☑') { c.fg } else { c.muted };
                            ui.label(RichText::new(m).size(size).color(color));
                        }
                    });
                }
                let rect_before = ui.cursor().min;
                let hit = paragraph(ui, c, run);
                if quote > 0 {
                    let bottom = ui.min_rect().bottom();
                    let x = rect_before.x - 12.5;
                    ui.painter().vline(x, rect_before.y..=bottom, Stroke::new(3.0, c.line));
                }
                hit
            })
            .inner;
        if clicked.is_some() {
            self.clicked = clicked;
        }
    }

    fn event(&mut self, ui: &mut Ui, ev: Event) {
        if let Some((_, buf)) = &mut self.code {
            match ev {
                Event::Text(t) => buf.push_str(&t),
                Event::End(TagEnd::CodeBlock) => {
                    let (lang, code) = self.code.take().unwrap_or_default();
                    self.gap(ui, false);
                    code_block(ui, self.c, &code, &lang, self.indent() + if self.lists.is_empty() { 0.0 } else { 22.0 });
                }
                _ => {}
            }
            return;
        }
        match ev {
            Event::Start(tag) => match tag {
                Tag::Paragraph => {
                    if self.marker.is_none() {
                        self.flush(ui);
                    }
                }
                Tag::Heading { level, .. } => {
                    self.flush(ui);
                    self.heading = Some(level);
                }
                Tag::BlockQuote(_) => {
                    self.flush(ui);
                    self.quote += 1;
                }
                Tag::CodeBlock(kind) => {
                    self.flush(ui);
                    let lang = match kind {
                        CodeBlockKind::Fenced(l) => l.split([' ', ',']).next().unwrap_or("").to_string(),
                        CodeBlockKind::Indented => String::new(),
                    };
                    self.code = Some((lang, String::new()));
                }
                Tag::List(start) => {
                    self.flush(ui);
                    self.item_open = !self.lists.is_empty();
                    self.lists.push(List { next: start });
                }
                Tag::Item => {
                    self.flush(ui);
                    let depth = self.lists.len();
                    if let Some(l) = self.lists.last_mut() {
                        self.marker = Some(match &mut l.next {
                            Some(n) => {
                                *n += 1;
                                format!("{}.", *n - 1)
                            }
                            None => if depth > 1 { "◦" } else { "•" }.to_string(),
                        });
                    }
                }
                Tag::Table(align) => {
                    self.flush(ui);
                    self.table = Some(Table { align, ..Default::default() });
                }
                Tag::TableHead => {
                    if let Some(t) = &mut self.table {
                        t.rows.push(Vec::new());
                        t.head_rows = 1;
                    }
                    self.inline.strong = true;
                }
                Tag::TableRow => {
                    if let Some(t) = &mut self.table {
                        t.rows.push(Vec::new());
                    }
                }
                Tag::TableCell => self.run = Run::default(),
                Tag::Emphasis => self.inline.emphasis = true,
                Tag::Strong => self.inline.strong = true,
                Tag::Strikethrough => self.inline.strike = true,
                Tag::Link { dest_url, .. } => {
                    self.href.push(dest_url.to_string());
                    self.inline.link = true;
                }
                Tag::Image { dest_url, .. } => {
                    self.in_image = true;
                    self.drawn = false;
                    if let Some((store, from)) = self.pics
                        && let Some(p) = super::html::resolve(from, &dest_url)
                        && store.state().files.contains_key(&p)
                    {
                        if self.table.is_some() {
                            // Cells hold text alone: the picture is a link to its file.
                            if self.cell_link.is_none() {
                                self.cell_link = Some(self.run.job.text.len());
                                self.href.push(dest_url.to_string());
                                self.inline.link = true;
                                self.in_image = false;
                            }
                            return;
                        }
                        self.flush(ui);
                        self.gap(ui, false);
                        if picture(ui, self.c, store, &p, self.indent()) {
                            self.clicked = Some(dest_url.to_string());
                        }
                        self.drawn = true;
                    }
                }
                _ => {}
            },
            Event::End(end) => match end {
                TagEnd::Paragraph => self.flush(ui),
                TagEnd::Heading(_) => {
                    self.flush(ui);
                    self.heading = None;
                }
                TagEnd::BlockQuote(_) => {
                    self.flush(ui);
                    self.quote = self.quote.saturating_sub(1);
                }
                TagEnd::List(_) => {
                    self.flush(ui);
                    self.lists.pop();
                    self.item_open = !self.lists.is_empty();
                }
                TagEnd::Item => self.flush(ui),
                TagEnd::TableHead => self.inline.strong = false,
                TagEnd::TableCell => {
                    let run = std::mem::take(&mut self.run);
                    if let Some(row) = self.table.as_mut().and_then(|t| t.rows.last_mut()) {
                        row.push(run);
                    }
                }
                TagEnd::Table => {
                    if let Some(t) = self.table.take() {
                        self.gap(ui, false);
                        let hit = table(ui, self.c, t, self.indent());
                        if hit.is_some() {
                            self.clicked = hit;
                        }
                    }
                }
                TagEnd::Emphasis => self.inline.emphasis = false,
                TagEnd::Strong => self.inline.strong = false,
                TagEnd::Strikethrough => self.inline.strike = false,
                TagEnd::Link => {
                    self.href.pop();
                    self.inline.link = !self.href.is_empty();
                }
                TagEnd::Image => {
                    if let Some(start) = self.cell_link.take() {
                        if self.run.job.text.len() == start
                            && let Some(path) = self.href.last().cloned()
                        {
                            self.push(&path);
                        }
                        self.href.pop();
                        self.inline.link = !self.href.is_empty();
                    }
                    self.in_image = false;
                    self.drawn = false;
                }
                _ => {}
            },
            Event::Text(t) => self.push(&t),
            Event::Code(t) => {
                self.inline.code = true;
                self.push(&t);
                self.inline.code = false;
            }
            // Raw HTML never renders: it shows as written.
            Event::Html(t) | Event::InlineHtml(t) => self.push(&t),
            Event::SoftBreak => self.push(" "),
            Event::HardBreak => self.push("\n"),
            Event::Rule => {
                self.flush(ui);
                self.gap(ui, false);
                ui.add_space(2.0);
                let w = ui.available_width();
                let (r, _) = ui.allocate_exact_size(Vec2::new(w, 1.0), Sense::hover());
                ui.painter().hline(r.x_range(), r.center().y, Stroke::new(1.0, self.c.line));
                ui.add_space(2.0);
            }
            Event::TaskListMarker(done) => self.marker = Some(if done { "☑" } else { "☐" }.to_string()),
            Event::FootnoteReference(t) => self.push(&format!("[{t}]")),
            _ => {}
        }
    }
}

/// Lays out one run at the room's width; returns a clicked link's target.
fn paragraph(ui: &mut Ui, c: &Palette, run: Run) -> Option<String> {
    let mut job = run.job;
    job.wrap.max_width = ui.available_width();
    let galley = ui.fonts_mut(|f| f.layout_job(job));
    let r = ui.add(egui::Label::new(galley.clone()).selectable(true).sense(Sense::click()));
    if run.links.is_empty() {
        return None;
    }
    let at = |pos: egui::Pos2| {
        let ci = galley.cursor_from_pos(pos - r.rect.min).index.0;
        let byte = galley.text().char_indices().nth(ci).map_or(galley.text().len(), |(b, _)| b);
        run.links.iter().find(|(range, _)| range.contains(&byte)).map(|(_, h)| h.clone())
    };
    if let Some(h) = r.hover_pos().and_then(at) {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        r.clone().on_hover_text_at_pointer(RichText::new(h).color(c.muted));
    }
    if r.clicked() { r.interact_pointer_pos().and_then(at) } else { None }
}

/// A store picture inline, as the web's `.inline-img`; true when clicked.
fn picture(ui: &mut Ui, c: &Palette, store: &Arc<Store>, path: &str, indent: f32) -> bool {
    ui.horizontal_top(|ui| {
        ui.add_space(indent);
        let max = Vec2::new(ui.available_width().min(420.0) - 2.0, 320.0);
        let r = egui::Frame::new()
            .fill(c.tool)
            .stroke(Stroke::new(1.0, c.line))
            .corner_radius(8)
            .inner_margin(1)
            .show(ui, |ui| super::viewer::inline(ui, store, path, |i| i.fit_to_original_size(1.0).max_size(max).corner_radius(7)))
            .inner;
        let Some(r) = r else {
            ui.label(super::widgets::muted(ui, format!("{path} (missing)")));
            return false;
        };
        if r.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::ZoomIn);
        }
        r.on_hover_text(path).clicked()
    })
    .inner
}

/// A fenced block as the web's `.code-block`: its language and Copy in a
/// strip along the top, the code under it scrolling sideways.
fn code_block(ui: &mut Ui, c: &Palette, code: &str, lang: &str, indent: f32) {
    // Copied without the parser's last newline: pasted into a terminal, it would run the command.
    let code = code.strip_suffix('\n').unwrap_or(code);
    ui.horizontal_top(|ui| {
        ui.add_space(indent);
        egui::Frame::new()
            .fill(c.tool)
            .stroke(Stroke::new(1.0, c.line))
            .corner_radius(8)
            .inner_margin(egui::Margin { left: 12, right: 4, top: 4, bottom: 10 })
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.vertical(|ui| {
                    ui.horizontal(|ui| {
                        if !lang.is_empty() {
                            ui.label(RichText::new(lang).family(FontFamily::Monospace).size(theme::CAPTION).color(c.muted));
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            crate::ui::widgets::copy_button(ui, ("code", code), code, crate::shared::message("copy"))
                                .on_hover_text(crate::shared::message("copyCode"));
                        });
                    });
                    let theme = super::viewer::code_theme(ui, c);
                    let job = egui_extras::syntax_highlighting::highlight(
                        ui.ctx(),
                        ui.style(),
                        &theme,
                        code,
                        if lang.is_empty() { "txt" } else { lang },
                    );
                    egui::ScrollArea::horizontal().id_salt(ui.next_auto_id()).show(ui, |ui| {
                        ui.add(egui::Label::new(job).extend().selectable(true));
                    });
                });
            });
    });
}

fn table(ui: &mut Ui, c: &Palette, t: Table, indent: f32) -> Option<String> {
    // Cells laid out first, so each column takes its widest cell (a cell wraps past 300 px).
    let (pad_x, pad_y) = (10.0, 6.0);
    let mut cells: Vec<Vec<Cell>> = Vec::new();
    for row in t.rows {
        let mut out = Vec::new();
        for mut cell in row {
            for s in cell.job.sections.iter_mut() {
                s.format.font_id.size = theme::META;
            }
            cell.job.wrap.max_width = 300.0;
            out.push((ui.fonts_mut(|f| f.layout_job(cell.job)), cell.links));
        }
        cells.push(out);
    }
    let cols = cells.iter().map(Vec::len).max().unwrap_or(0);
    let mut widths = vec![0.0f32; cols];
    for row in &cells {
        for (j, (g, _)) in row.iter().enumerate() {
            widths[j] = widths[j].max(g.size().x + 2.0 * pad_x);
        }
    }
    let heights: Vec<f32> = cells.iter().map(|r| r.iter().map(|(g, _)| g.size().y).fold(0.0, f32::max) + 2.0 * pad_y).collect();
    let size = Vec2::new(widths.iter().sum(), heights.iter().sum());
    let mut hit = None;
    ui.horizontal_top(|ui| {
        ui.add_space(indent);
        egui::ScrollArea::horizontal().id_salt(ui.next_auto_id()).show(ui, |ui| {
            let (rect, r) = ui.allocate_exact_size(size, Sense::click());
            let paint = ui.painter();
            let line = Stroke::new(1.0, c.line);
            let mut y = rect.top();
            for (i, row) in cells.iter().enumerate() {
                let h = heights[i];
                if i < t.head_rows {
                    paint.rect_filled(egui::Rect::from_min_size(egui::pos2(rect.left(), y), Vec2::new(size.x, h)), 0.0, c.tool);
                }
                let mut x = rect.left();
                for (j, (g, links)) in row.iter().enumerate() {
                    let w = widths[j];
                    let gx = match t.align.get(j) {
                        Some(Alignment::Right) => x + w - pad_x - g.size().x,
                        Some(Alignment::Center) => x + (w - g.size().x) / 2.0,
                        _ => x + pad_x,
                    };
                    let at = egui::pos2(gx, y + pad_y);
                    paint.galley(at, g.clone(), c.fg);
                    if let Some(p) = r.interact_pointer_pos().filter(|_| r.clicked())
                        && egui::Rect::from_min_size(at, g.size()).contains(p)
                    {
                        let ci = g.cursor_from_pos(p - at).index.0;
                        let byte = g.text().char_indices().nth(ci).map_or(g.text().len(), |(b, _)| b);
                        hit = links.iter().find(|(range, _)| range.contains(&byte)).map(|(_, h)| h.clone());
                    }
                    x += w;
                    if j + 1 < cols {
                        paint.vline(x, y..=y + h, line);
                    }
                }
                y += h;
                if i + 1 < cells.len() {
                    paint.hline(rect.x_range(), y, line);
                }
            }
            paint.rect_stroke(rect, theme::CONTROL_RADIUS, line, egui::StrokeKind::Inside);
        });
    });
    hit
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Bold runs use the SemiBold face, and pictures never load.
    #[test]
    fn bold_is_semibold_and_pictures_are_alt_text() {
        let ctx = egui::Context::default();
        crate::theme::install(&ctx);
        let mut fonts = Vec::new();
        let mut out = ctx.run_ui(Default::default(), |ui| {
            let c = crate::ui::widgets::p(ui);
            let mut s = state(&c, 15.0, None);
            for ev in Parser::new("A **bold** ![cat](https://example.com/cat.png)") {
                if matches!(ev, Event::End(TagEnd::Paragraph)) {
                    fonts = s
                        .run
                        .job
                        .sections
                        .iter()
                        .map(|x| (s.run.job.text[x.byte_range.start.0..x.byte_range.end.0].to_string(), x.format.font_id.family.clone()))
                        .collect();
                }
                s.event(ui, ev);
            }
        });
        out.textures_delta.clear();
        let bold = fonts.iter().find(|(t, _)| t == "bold").map(|(_, f)| f.clone());
        assert_eq!(bold, Some(FontFamily::Name("semibold".into())));
        let text: String = fonts.iter().map(|(t, _)| t.as_str()).collect();
        assert_eq!(text, "A bold cat");
    }

    /// A table's cells hold text alone, so a store picture in one is a link
    /// to its file, in its place.
    #[test]
    fn a_picture_in_a_table_is_a_link_in_its_cell() {
        let dir = tempfile::tempdir().unwrap();
        let vault = crate::store::Vault::create(crate::store::Vault::folder(dir.path()).unwrap(), "pass").unwrap();
        let store = Arc::new(Store::open(vault).unwrap());
        store.write_file("cat.png", b"png").unwrap();
        let ctx = egui::Context::default();
        crate::theme::install(&ctx);
        let mut cells = Vec::new();
        ctx.run_ui(Default::default(), |ui| {
            let c = crate::ui::widgets::p(ui);
            let mut s = state(&c, 15.0, Some((&store, "")));
            for ev in Parser::new_ext("| a | b |\n|---|---|\n| x ![the cat](cat.png) y | ![](cat.png) |", Options::ENABLE_TABLES) {
                if matches!(ev, Event::End(TagEnd::Table)) {
                    let row = &s.table.as_ref().unwrap().rows[1];
                    cells = row.iter().map(|r| (r.job.text.clone(), r.links.clone())).collect();
                }
                s.event(ui, ev);
            }
        })
        .textures_delta
        .clear();
        assert_eq!(
            cells,
            [("x the cat y".to_string(), vec![(2..9, "cat.png".to_string())]), ("cat.png".into(), vec![(0..7, "cat.png".into())])]
        );
    }
}
