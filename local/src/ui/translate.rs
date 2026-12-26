//! The Translate view: a picture from the store, Comic | Picture, the
//! language, then the original and the lettered result side by side, and
//! the numbered lines with an editable translation each (the brief's
//! "Images and translation").

use egui::{Align, Layout, RichText, ScrollArea, Ui, vec2};
use serde_json::{Value, json};

use super::{Session, Waker, widgets as w};
use crate::host::{Host, HostError};
use crate::state::task_name;
use crate::theme;

/// The languages Headless Koharu has typefaces for (it has none for Korean).
pub const LANGUAGES: [(&str, &str); 7] =
    [("English", "en"), ("Chinese", "zh"), ("Japanese", "ja"), ("Spanish", "es"), ("French", "fr"), ("German", "de"), ("Italian", "it")];

#[derive(Clone, Debug)]
pub struct Line {
    pub line: u64,
    pub text: String,
    pub to: String,
    pub edited: bool,
}

pub enum Msg {
    Stage(&'static str),
    Read {
        scan: String,
        lines: Vec<Line>,
    },
    /// The result's path, and the lines as they were lettered.
    Lettered(Result<(String, Vec<Line>), String>),
}

#[derive(Default)]
pub struct TranslateView {
    pub source: Option<String>,
    pub picture: bool,
    pub language: usize,
    pub scan: Option<String>,
    pub lines: Vec<Line>,
    pub result: Option<String>,
    /// The scan has been lettered once: Letter then sends only edited lines.
    lettered: bool,
    pub stage: Option<&'static str>,
    pub error: Option<String>,
    /// The running job, so Stop can end it.
    pub task: Option<tokio::task::JoinHandle<()>>,
    /// The number of the latest job: what an ended one still had to say is dropped.
    job: u64,
}

impl TranslateView {
    /// Ends the running job, if any.
    fn stop(&mut self) {
        if let Some(t) = self.task.take() {
            t.abort();
        }
        self.job += 1;
        self.stage = None;
    }

    /// The lines Letter sends: all of them until the picture has been lettered
    /// (that failed, or was stopped), then those edited since.
    fn to_letter(&self) -> Vec<Line> {
        self.lines.iter().filter(|l| l.edited || !self.lettered).cloned().collect()
    }
}

pub fn handle(s: &mut Session, job: u64, m: Msg) {
    let v = &mut s.translate;
    if job != v.job {
        return;
    }
    match m {
        Msg::Stage(t) => v.stage = Some(t),
        Msg::Read { scan, lines } => {
            v.scan = Some(scan);
            // Lines read a second time (romanised) leave the ones edited meanwhile.
            let edited: Vec<Line> = v.lines.drain(..).filter(|l| l.edited).collect();
            v.lines = lines.into_iter().map(|l| edited.iter().find(|e| e.line == l.line).cloned().unwrap_or(l)).collect();
        }
        Msg::Lettered(r) => {
            v.stage = None;
            v.task = None;
            match r {
                Ok((p, sent)) => {
                    v.result = Some(p);
                    v.lettered = true;
                    // A line edited while its older text was lettered waits for the next Letter.
                    for l in &mut v.lines {
                        l.edited &= !sent.iter().any(|x| x.line == l.line && x.to == l.to);
                    }
                }
                Err(e) => v.error = Some(e),
            }
        }
    }
}

/// One answer from a text model, without its thinking, with the user's
/// refusal ablation for the model (agent::answer).
async fn ask(model: &Model, messages: Value) -> anyhow::Result<String> {
    crate::agent::answer(&model.0, &model.1, messages, &model.2, &token()).await
}

/// A model to ask: its host, ID and how it is asked.
type Model = (Host, String, crate::agent::Plain);

fn token() -> String {
    let mut b = [0u8; 16];
    rand::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `[{ "line": n, "to": "…" }]` from a model's answer.
pub fn parse_translations(answer: &str) -> Vec<(u64, String)> {
    let (Some(a), Some(b)) = (answer.find('['), answer.rfind(']')) else {
        return vec![];
    };
    // An answer cut off after "1]" can hold its last "]" before its first "[".
    let Some(v) = answer.get(a..=b).and_then(|list| serde_json::from_str::<Value>(list).ok()) else {
        return vec![];
    };
    v.as_array().into_iter().flatten().filter_map(|x| Some((x["line"].as_u64()?, x["to"].as_str()?.to_string()))).collect()
}

async fn translate_lines(model: &Model, lines: &[Line], language: &str, latin: bool) -> anyhow::Result<Vec<(u64, String)>> {
    let numbered: String = lines.iter().map(|l| format!("{}. {}\n", l.line, l.text)).collect();
    let mut rule = format!("Translate each numbered line into {language}. Keep each short enough for its speech balloon.");
    if latin {
        rule.push_str(" Use only Latin letters: romanise names.");
    }
    rule.push_str(" Answer only JSON: [{\"line\": 1, \"to\": \"…\"}], one entry per line.");
    let answer = ask(model, json!([{ "role": "system", "content": rule }, { "role": "user", "content": numbered }])).await?;
    let got = parse_translations(&answer);
    if got.is_empty() {
        anyhow::bail!("No line list in the model's answer.");
    }
    Ok(got)
}

/// Whether a language of the list is written in Latin letters.
fn latin(code: &str) -> bool {
    !matches!(code, "zh" | "ja")
}

struct Job {
    koharu: Host,
    reader: Option<Model>,
    writer: Model,
    language: (String, String),
}

impl Session {
    fn translate_job(&self, reread: bool) -> Result<Job, String> {
        let pick = |task: &str| -> Result<Model, String> {
            let what = task_name(task);
            let r = self.task(task).ok_or_else(|| format!("Settings → Models → {what} has no model."))?;
            let h = self.hosts.get(&r.host).ok_or_else(|| format!("{what}: the model's host isn't paired."))?;
            let how = crate::agent::Plain::of(self.model_entry(&r), &r, &self.store.state().settings.ablation_off);
            Ok((h.host.clone(), r.model, how))
        };
        let (koharu, _, _) = pick("image_translation")?;
        // The Conversation model writes the translations, as the agent does on the web.
        let writer = pick("conversation")?;
        let reader = if reread && self.translate.picture { Some(pick("vision")?) } else { None };
        let (name, code) = LANGUAGES[self.translate.language];
        Ok(Job { koharu, reader, writer, language: (name.into(), code.into()) })
    }
}

fn result_path(source: &str, code: &str) -> String {
    let stem = source.rsplit_once('.').map(|(s, _)| s).unwrap_or(source);
    format!("{stem}.{code}.png")
}

fn start(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, reread: bool) {
    let v = &mut s.translate;
    v.error = None;
    let Some(src) = v.source.clone() else { return };
    let job = match s.translate_job(reread) {
        Ok(j) => j,
        Err(e) => {
            s.translate.error = Some(e);
            return;
        }
    };
    let v = &mut s.translate;
    v.stop();
    // On the scan the host keeps.
    let again: Option<(String, Vec<Line>)> = if reread { None } else { v.scan.clone().map(|scan| (scan, v.to_letter())) };
    // Lettering the same scan again replaces its own result; a new
    // translation never replaces a file already there.
    let replace = again.as_ref().and(v.result.clone());
    let picture = v.picture;
    v.stage = Some("Reading");
    if reread {
        v.lines.clear();
        v.result = None;
        v.lettered = false;
        v.scan = None;
    }
    let (store, waker, number) = (s.store.clone(), waker.clone(), v.job);
    let tell = move |m: Msg| waker.send(super::Msg::Translate(number, m));
    v.task = Some(rt.spawn(async move {
        let r: anyhow::Result<(String, Vec<Line>)> = async {
            use base64::Engine;
            let b64 = base64::engine::general_purpose::STANDARD;
            let (scan, mut lines, fresh) = match again {
                Some((scan, lines)) => (scan, lines, false),
                None => {
                    let bytes = store.read_file(&src)?;
                    let read = job
                        .koharu
                        .koharu_read(json!({ "image": b64.encode(&*bytes), "as": if picture { "picture" } else { "comic" } }), &token())
                        .await?;
                    let scan = read["scan"].as_str().unwrap_or("").to_string();
                    let mut lines = Vec::new();
                    for l in read["lines"].as_array().into_iter().flatten() {
                        let n = l["line"].as_u64().unwrap_or(0);
                        let text = match (l["text"].as_str(), l["crop"].as_str(), &job.reader) {
                            (Some(t), _, _) => t.to_string(),
                            (None, Some(crop), Some(reader)) => {
                                tell(Msg::Stage("Reading lines"));
                                let msg = json!([{ "role": "user", "content": [
                                    { "type": "text", "text": "Write out the text in this image exactly. Answer with the text only." },
                                    { "type": "image_url", "image_url": { "url": format!("data:image/png;base64,{crop}") } } ] }]);
                                ask(reader, msg).await?.trim().to_string()
                            }
                            _ => String::new(),
                        };
                        lines.push(Line { line: n, text, to: String::new(), edited: false });
                    }
                    (scan, lines, true)
                }
            };
            if fresh {
                tell(Msg::Stage("Translating"));
                let got = translate_lines(&job.writer, &lines, &job.language.0, false).await?;
                for l in lines.iter_mut() {
                    if let Some((_, t)) = got.iter().find(|(n, _)| *n == l.line) {
                        l.to = t.clone();
                    }
                }
                tell(Msg::Read { scan: scan.clone(), lines: lines.clone() });
            }
            tell(Msg::Stage("Lettering"));
            let letter = |lines: &[Line]| {
                let body = json!({ "scan": scan, "language": job.language.1, "lines": lines.iter().filter(|l| !l.to.trim().is_empty()).map(|l| json!({ "line": l.line, "to": l.to })).collect::<Vec<_>>() });
                let k = job.koharu.clone();
                async move { k.koharu_letter(body, &token()).await }
            };
            let png = match letter(&lines).await {
                Ok((png, _)) => png,
                Err(e) if e.downcast_ref::<HostError>().is_some_and(|h| h.code == "invalid") && fresh && latin(&job.language.1) => {
                    // A name left in Chinese or Japanese, which a Latin font lacks: one retry with the lines romanised.
                    let got = translate_lines(&job.writer, &lines, &job.language.0, true).await?;
                    for l in lines.iter_mut() {
                        if let Some((_, t)) = got.iter().find(|(n, _)| *n == l.line) {
                            l.to = t.clone();
                        }
                    }
                    tell(Msg::Read { scan: scan.clone(), lines: lines.clone() });
                    letter(&lines).await?.0
                }
                Err(e) if e.downcast_ref::<HostError>().is_some_and(|h| h.code == "not_found") => {
                    anyhow::bail!("Scan expired after 15 minutes. Translate again.")
                }
                Err(e) => return Err(e),
            };
            let out = match replace {
                Some(p) => {
                    store.write_file(&p, &png)?;
                    p
                }
                None => store.write_new_file(&result_path(&src, &job.language.1), &png)?,
            };
            Ok((out, lines))
        }
        .await;
        tell(Msg::Lettered(r.map_err(|e| e.to_string())));
    }));
}

fn panel(ui: &mut Ui, s: &Session, title: &str, path: Option<&str>, size: egui::Vec2, open: &mut Option<String>) {
    let c = w::p(ui);
    ui.allocate_ui(size, |ui| {
        w::card(ui, |ui| {
            ui.set_min_size(size - vec2(30.0, 30.0));
            ui.vertical(|ui| {
                ui.horizontal(|ui| {
                    w::eyebrow(ui, title);
                    if let Some(p) = path {
                        ui.label(w::mono(ui, p).color(c.muted));
                    }
                });
                match path.and_then(|p| super::viewer::image(ui, &s.store, p).map(|i| (p, i))) {
                    Some((p, img)) => {
                        let r = ui.add(img.max_size(size - vec2(30.0, 60.0)).fit_to_original_size(1.0).sense(egui::Sense::click()));
                        if r.clicked() {
                            *open = Some(p.to_string());
                        }
                    }
                    None => {
                        ui.label(w::muted(ui, "Nothing yet."));
                    }
                }
            });
        });
    });
}

fn pick_source(v: &mut TranslateView, p: String) {
    v.stop();
    v.error = None;
    v.source = Some(p);
    v.scan = None;
    v.lines.clear();
    v.result = None;
    v.lettered = false;
}

/// A drop on Translate, sealed: its first picture is the one translated.
pub fn dropped(s: &mut Session, r: Result<Vec<String>, String>) {
    match r {
        Ok(paths) => match paths.into_iter().find(|p| crate::tools::mime(p).starts_with("image/")) {
            Some(p) => pick_source(&mut s.translate, p),
            None => s.translate.error = Some("No image in what was dropped.".into()),
        },
        Err(e) => s.translate.error = Some(e),
    }
}

pub fn ui(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, ui: &mut Ui) {
    let store = s.store.clone();
    // A picture dropped on the view goes into the store and is the one translated.
    if let Some(drop) = super::dropped_here(ui) {
        let n = drop.len();
        s.in_background(
            "Importing",
            n,
            move |store, folder| super::files::import_dropped(store, folder, &drop, "uploads").map_err(|e| e.to_string()),
            |r| super::Msg::Dropped(super::Dropped::Translate, r),
        );
    }
    super::drop_hint(ui, "Drop to translate", "will be sealed into the store under uploads");
    let mut go: Option<bool> = None;
    let mut open = None;
    egui::Frame::new().inner_margin(egui::Margin::symmetric(24, 10)).show(ui, |ui| {
        ui.horizontal(|ui| {
            // Every view's header is one control tall, so titles line up.
            ui.set_min_height(theme::TAP.1);
            ui.label(RichText::new("Translate").font(theme::semibold(theme::CHAT)));
            ui.add_space(12.0);
            let v = &mut s.translate;
            let shown = v.source.clone().unwrap_or_else(|| "Image…".into());
            let pick = w::secondary(ui, Some("image"), &shown, true).on_hover_text("Image from the store");
            if let Some(p) = super::files::pick_picture(&pick, &store) {
                pick_source(v, p);
            }
            if let Some(i) = w::segmented(ui, &["Comic", "Picture"], usize::from(v.picture)) {
                v.picture = i == 1;
            }
            ui.label(w::muted(ui, "Into"));
            w::combo("tr-lang").selected_text(LANGUAGES[v.language].0).show_ui(ui, |ui| {
                for (i, (name, _)) in LANGUAGES.iter().enumerate() {
                    ui.selectable_value(&mut v.language, i, *name);
                }
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if let Some(stage) = v.stage {
                    // Stop in Translate's place, the stage beside it.
                    if w::secondary(ui, Some("stop"), "Stop", false).clicked() {
                        v.stop();
                    }
                    ui.spinner();
                    ui.label(w::muted(ui, stage));
                } else if w::primary(ui, "Translate", v.source.is_some()).clicked() {
                    go = Some(true);
                }
            });
        });
        if let Some(e) = &s.translate.error {
            w::error(ui, e);
        }
    });
    ui.separator();
    let v = &s.translate;
    let half = vec2((ui.available_width() - 56.0) / 2.0, (ui.available_height() * 0.55).max(240.0));
    ui.horizontal(|ui| {
        ui.add_space(16.0);
        panel(ui, s, "Original", v.source.as_deref(), half, &mut open);
        panel(ui, s, "Translated", v.result.as_deref(), half, &mut open);
    });
    ui.add_space(8.0);
    let v = &mut s.translate;
    let any = !v.to_letter().is_empty();
    ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
        egui::Frame::new().inner_margin(egui::Margin::symmetric(24, 0)).show(ui, |ui| {
            if !v.lines.is_empty() {
                ui.horizontal(|ui| {
                    w::eyebrow(ui, "Lines");
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        // Greyed out while nothing waits to be lettered, and while a job runs.
                        let r = ui.add_enabled_ui(any && v.stage.is_none(), |ui| w::secondary(ui, None, "Letter", true)).inner;
                        let tip = if v.lettered { "Letters the edited lines again" } else { "Letters every line" };
                        if r.on_hover_text(tip).on_disabled_hover_text(tip).clicked() {
                            go = Some(false);
                        }
                    });
                });
            }
            for l in v.lines.iter_mut() {
                ui.horizontal(|ui| {
                    ui.add_sized([28.0, 20.0], egui::Label::new(w::mono(ui, l.line.to_string())));
                    let half = (ui.available_width() * 0.45).max(80.0);
                    ui.allocate_ui_with_layout(egui::vec2(half, 20.0), egui::Layout::left_to_right(egui::Align::Center), |ui| {
                        ui.set_width(half);
                        ui.add(egui::Label::new(RichText::new(&l.text).size(theme::BODY)).truncate()).on_hover_text(&l.text);
                    });
                    let rest = ui.available_width() - 20.0;
                    if ui.add(egui::TextEdit::singleline(&mut l.to).desired_width(rest.max(60.0))).changed() {
                        l.edited = true;
                    }
                });
            }
        });
    });
    if let Some(reread) = go {
        start(s, rt, waker, reread);
    }
    if let Some(p) = open {
        super::viewer::open(s, &p);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translations_come_from_the_list_in_the_answer() {
        let got = parse_translations("Here: [{\"line\": 1, \"to\": \"Hi\"}, {\"line\": 2, \"to\": \"Bye\"}] done");
        assert_eq!(got, vec![(1, "Hi".to_string()), (2, "Bye".to_string())]);
        assert!(parse_translations("no list").is_empty());
        assert!(parse_translations("1] Hi\n2] Bye\n[").is_empty());
        assert_eq!(result_path("photos/menu.jpg", "en"), "photos/menu.en.png");
    }

    fn line(line: u64, to: &str, edited: bool) -> Line {
        Line { line, text: "本".into(), to: to.into(), edited }
    }

    #[test]
    fn an_edit_made_while_lettering_can_be_lettered_next() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (_dir, mut s, ..) = crate::ui::tests::session(&rt);
        pick_source(&mut s.translate, "a.png".into());
        let job = s.translate.job;
        s.translate.lines = vec![line(1, "Hi", true), line(2, "Bye", true), line(3, "Oh", false)];
        // Read again, romanised: the edited lines stay.
        handle(&mut s, job, Msg::Read { scan: "x".into(), lines: vec![line(1, "Ho", false), line(2, "Bo", false), line(3, "Ah", false)] });
        let shown: Vec<&str> = s.translate.lines.iter().map(|l| l.to.as_str()).collect();
        assert_eq!(shown, ["Hi", "Bye", "Ah"]);
        s.translate.lines[1].to = "Goodbye".into();
        handle(&mut s, job, Msg::Lettered(Ok(("a.en.png".into(), vec![line(1, "Hi", true), line(2, "Bye", true)]))));
        let waiting: Vec<u64> = s.translate.to_letter().iter().map(|l| l.line).collect();
        assert_eq!(waiting, [2]);
        assert_eq!(s.translate.result.as_deref(), Some("a.en.png"));
    }

    /// Lettering that failed leaves a picture with no line in it yet.
    #[test]
    fn after_a_failed_lettering_every_line_is_sent() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (_dir, mut s, ..) = crate::ui::tests::session(&rt);
        pick_source(&mut s.translate, "a.png".into());
        let job = s.translate.job;
        handle(&mut s, job, Msg::Read { scan: "x".into(), lines: vec![line(1, "Hi", false), line(2, "Bye", false)] });
        handle(&mut s, job, Msg::Lettered(Err("The host is busy.".into())));
        s.translate.lines[0].edited = true;
        assert_eq!(s.translate.to_letter().len(), 2);
    }

    #[test]
    fn another_picture_ends_the_job_of_the_first() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (_dir, mut s, ..) = crate::ui::tests::session(&rt);
        pick_source(&mut s.translate, "a.png".into());
        let first = s.translate.job;
        s.translate.stage = Some("Lettering");
        pick_source(&mut s.translate, "b.png".into());
        handle(&mut s, first, Msg::Stage("Lettering"));
        handle(&mut s, first, Msg::Lettered(Ok(("a.en.png".into(), vec![]))));
        assert!(s.translate.stage.is_none() && s.translate.result.is_none());
    }
}
