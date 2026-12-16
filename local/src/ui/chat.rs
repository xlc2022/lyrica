//! A chat: the web's conversation and message box. The header has the
//! title, the model picker and the thinking level; tool calls fold to one
//! line each; a `run` that asks shows the approval card.

use egui::{Align, Layout, RichText, ScrollArea, Ui, vec2};
use serde_json::Value;
use tokio::sync::oneshot;

use super::{Msg, Session, View, Waker, is_chat, widgets as w};
use crate::agent::{self, Event, Record, Turn};
use crate::shared;
use crate::state::{ChatMeta, ModelRef, Store, now};
use crate::theme;
use crate::tools::Tools;

pub struct Live {
    pub text: String,
    pub thinking: String,
    pub task: tokio::task::JoinHandle<()>,
    pub ask: Option<(String, oneshot::Sender<bool>)>,
    pub progress: Option<f64>,
}

#[derive(Default)]
pub struct ChatView {
    pub records: Vec<Record>,
    pub loaded: bool,
    pub live: Option<Live>,
    pub input: String,
    pub attach: Vec<String>,
    pub error: Option<String>,
    pub tokens: Option<(u64, u64)>,
}

pub fn new_chat(s: &mut Session) {
    let id = crate::store::Vault::new_id();
    let model = s.task("conversation");
    let meta = ChatMeta { id: id.clone(), title: "New chat".into(), model, system: String::new(), effort: None, updated: now() };
    let _ = s.store.update(|st| st.chats.insert(0, meta));
    s.view = View::Chat(id);
    s.viewer = None;
}

pub fn delete(s: &mut Session, rt: &tokio::runtime::Runtime, id: &str) {
    if let Some(v) = s.chats.remove(id)
        && let Some(l) = v.live
    {
        l.task.abort();
    }
    let _ = s.store.vault.delete_chat(id);
    let _ = s.store.update(|st| st.chats.retain(|m| m.id != id));
    // The host lets go of what it cached of the chat.
    for h in s.hosts.values() {
        let host = h.host.clone();
        rt.spawn(async move {
            let _ = host.forget().await;
        });
    }
    let next = s.store.state().chats.first().map(|c| c.id.clone());
    match next {
        Some(n) => s.view = View::Chat(n),
        None => new_chat(s),
    }
}

pub fn event(s: &mut Session, id: &str, e: Event) {
    let Some(v) = s.chats.get_mut(id) else { return };
    match e {
        Event::Text(t) => {
            if let Some(l) = v.live.as_mut() {
                l.text.push_str(&t);
            }
        }
        Event::Thinking(t) => {
            if let Some(l) = v.live.as_mut() {
                l.thinking.push_str(&t);
            }
        }
        Event::Saved(r) => {
            if r.role() == "assistant"
                && let Some(l) = v.live.as_mut()
            {
                l.text.clear();
                l.thinking.clear();
            }
            v.records.push(r);
        }
        Event::Ask { command, answer } => {
            if let Some(l) = v.live.as_mut() {
                l.ask = Some((command, answer));
            }
        }
        Event::Progress(p) => {
            if let Some(l) = v.live.as_mut() {
                l.progress = p;
            }
        }
        Event::Usage { prompt, completion } => v.tokens = Some((prompt, completion)),
        Event::Done => v.live = None,
        Event::Error(e) => v.error = Some(e),
    }
}

fn meta(s: &Session, id: &str) -> Option<ChatMeta> {
    s.store.state().chats.iter().find(|m| m.id == id).cloned()
}

fn set_meta(s: &Session, id: &str, f: impl FnOnce(&mut ChatMeta)) {
    let _ = s.store.update(|st| {
        if let Some(m) = st.chats.iter_mut().find(|m| m.id == id) {
            f(m);
        }
    });
}

fn send(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, id: &str) {
    let Some(m) = meta(s, id) else { return };
    // A chat without its own model uses the Conversation model.
    let Some(model) = m.model.clone().or_else(|| s.task("conversation")) else {
        if let Some(v) = s.chats.get_mut(id) {
            v.error = Some("No conversation model. Pick one in the header or in Settings.".into());
        }
        return;
    };
    let Some(h) = s.hosts.get(&model.host) else {
        if let Some(v) = s.chats.get_mut(id) {
            v.error = Some("The chat's host isn't paired.".into());
        }
        return;
    };
    let entry = s.model_entry(&model).cloned().unwrap_or(Value::Null);
    let caps = &entry["capabilities"];
    let turn = Turn {
        chat: id.to_string(),
        host: h.host.clone(),
        model: model.model.clone(),
        system: m.system.clone(),
        effort: m.effort.clone(),
        tools: caps["tools"].as_bool().unwrap_or(false),
        vision: caps["vision"].as_bool().unwrap_or(false),
    };
    let st = s.store.state();
    let tools = Tools {
        store: s.store.clone(),
        hosts: s.hosts.iter().map(|(k, v)| (k.clone(), v.host.clone())).collect(),
        approval: st.settings.run_approval,
        can_run: s.can_run,
        fast_images: st.settings.tasks.get("fast_images").cloned(),
        quality_images: st.settings.tasks.get("quality_images").cloned(),
        image_edits: st.settings.tasks.get("image_edits").cloned(),
    };
    drop(st);
    let Some(v) = s.chats.get_mut(id) else { return };
    let text = v.input.trim().to_string();
    if text.is_empty() {
        return;
    }
    let rec = Record::user(&text, std::mem::take(&mut v.attach));
    if let Err(e) = s.store.vault.append_chat(id, &rec) {
        v.error = Some(e.to_string());
        return;
    }
    v.input.clear();
    v.error = None;
    v.records.push(rec);
    let first = v.records.iter().filter(|r| r.role() == "user").count() == 1;
    let records = v.records.clone();
    let (store, waker, cid) = (s.store.clone(), waker.clone(), id.to_string());
    let task = rt.spawn(async move {
        let w2 = waker.clone();
        let c2 = cid.clone();
        agent::run(turn, store, records, tools, move |e| w2.send(Msg::Chat(c2.clone(), e))).await;
    });
    v.live = Some(Live { text: String::new(), thinking: String::new(), task, ask: None, progress: None });
    set_meta(s, id, |m| {
        if first {
            let t: String = text.lines().next().unwrap_or("").chars().take(48).collect();
            m.title = if t.is_empty() { "New chat".into() } else { t };
        }
        m.updated = now();
    });
    // Newest first.
    let _ = s.store.update(|st| st.chats.sort_by_key(|b| std::cmp::Reverse(b.updated)));
}

/// Stops the answer and keeps what came, marked as stopped.
fn stop(s: &mut Session, id: &str) {
    let Some(v) = s.chats.get_mut(id) else { return };
    let Some(l) = v.live.take() else { return };
    l.task.abort();
    if !l.text.is_empty() || !l.thinking.is_empty() {
        let rec = Record {
            msg: serde_json::json!({ "role": "assistant", "content": l.text }),
            images: vec![],
            thinking: (!l.thinking.is_empty()).then_some(l.thinking),
            stopped: true,
        };
        if s.store.vault.append_chat(id, &rec).is_ok() {
            v.records.push(rec);
        }
    }
}

/// The model picker: chat models from every paired host, host muted.
pub fn model_picker(
    ui: &mut Ui,
    s: &Session,
    id_salt: &str,
    current: &Option<ModelRef>,
    want: impl Fn(&Value) -> bool,
) -> Option<Option<ModelRef>> {
    let choices = s.models(want);
    let label = match current {
        Some(r) => format!("{} · {}", super::short(&r.model), s.host_name(&r.host)),
        None => "None".into(),
    };
    let mut picked = None;
    w::combo(id_salt).selected_text(RichText::new(label).size(theme::META)).width(260.0).show_ui(ui, |ui| {
        if ui.selectable_label(current.is_none(), "None").clicked() {
            picked = Some(None);
        }
        for c in &choices {
            let on = current.as_ref() == Some(&c.r);
            let text = RichText::new(format!("{}  ·  {}", c.label, c.host)).size(theme::META);
            if ui.selectable_label(on, text).on_hover_text(&c.tip).clicked() {
                picked = Some(Some(c.r.clone()));
            }
        }
        if choices.is_empty() {
            ui.label(w::muted(ui, "No model on a paired host."));
        }
    });
    picked
}

fn thinking_levels(entry: Option<&Value>) -> Vec<String> {
    entry
        .and_then(|e| e["capabilities"]["reasoning"].as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

/// The word sent as `reasoning_effort` for a level, or none for the default.
fn effort_word(level: &str) -> Option<String> {
    match level {
        "off" => Some("none".into()),
        "on" => None,
        l => Some(l.to_string()),
    }
}

pub fn ui(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, ui: &mut Ui, id: &str) {
    let c = w::p(ui);
    let Some(m) = meta(s, id) else { return };
    let v = s.chats.entry(id.to_string()).or_default();
    if !v.loaded {
        match s.store.vault.read_chat::<Record>(id) {
            Ok(r) => v.records = r,
            Err(e) => v.error = Some(e.to_string()),
        }
        v.loaded = true;
    }

    // Header: title, model, thinking.
    egui::Frame::new().inner_margin(egui::Margin::symmetric(24, 10)).show(ui, |ui| {
        ui.horizontal(|ui| {
            // Every view's header is one control tall, so titles line up.
            ui.set_min_height(theme::TAP.1);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                // Chat actions, as the web's Thread actions: the same as the sidebar row's right-click.
                let more = w::icon_button(ui, "more", "Chat actions");
                egui::Popup::menu(&more).show(|ui| {
                    if ui.button("Rename…").clicked() {
                        s.rename = Some((id.to_string(), m.title.clone()));
                    }
                    if ui.button("System prompt…").clicked() {
                        s.system_prompt = Some((id.to_string(), m.system.clone()));
                    }
                    if ui.button(RichText::new("Delete…").color(w::p(ui).danger)).clicked() {
                        s.delete_chat = Some(id.to_string());
                    }
                });
                let current = m.model.clone().or_else(|| s.task("conversation"));
                let entry = current.as_ref().and_then(|r| s.model_entry(r)).cloned();
                let levels = thinking_levels(entry.as_ref());
                if !levels.is_empty() {
                    let cur = m.effort.clone().map(|e| if e == "none" { "off".to_string() } else { e });
                    let shown = cur.clone().unwrap_or_else(|| "Default".into());
                    w::combo(("effort", id)).selected_text(RichText::new(format!("Thinking: {shown}")).size(theme::META)).show_ui(
                        ui,
                        |ui| {
                            if ui.selectable_label(cur.is_none(), "Default").clicked() {
                                set_meta(s, id, |m| m.effort = None);
                            }
                            for l in &levels {
                                if ui.selectable_label(cur.as_deref() == Some(l), l).clicked() {
                                    let e = effort_word(l);
                                    set_meta(s, id, |m| m.effort = e);
                                }
                            }
                        },
                    );
                }
                if let Some(p) = model_picker(ui, s, &format!("model-{id}"), &current, is_chat) {
                    set_meta(s, id, |m| m.model = p);
                }
                // The title takes the room the controls leave, cut with an ellipsis.
                ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                    ui.add(egui::Label::new(RichText::new(&m.title).font(theme::semibold(theme::CHAT))).truncate()).on_hover_text(&m.title);
                });
            });
        });
    });
    ui.separator();

    let store = s.store.clone();
    let v = s.chats.get_mut(id).expect("loaded above");
    let composer_h = 120.0;
    let mut open_image: Option<String> = None;
    let mut answer: Option<bool> = None;
    ScrollArea::vertical()
        .id_salt(("chat", id))
        .stick_to_bottom(true)
        .auto_shrink([false, false])
        .max_height(ui.available_height() - composer_h)
        .show(ui, |ui| {
            ui.add_space(16.0);
            let width = ui.available_width().min(760.0);
            let side = ((ui.available_width() - width) / 2.0).max(16.0);
            ui.horizontal(|ui| {
                ui.add_space(side);
                ui.vertical(|ui| {
                    ui.set_width(width - 32.0);
                    let results: std::collections::HashMap<String, &Record> = v
                        .records
                        .iter()
                        .filter(|r| r.role() == "tool")
                        .filter_map(|r| r.msg["tool_call_id"].as_str().map(|k| (k.to_string(), r)))
                        .collect();
                    for (i, r) in v.records.iter().enumerate() {
                        match r.role() {
                            "user" => user_block(ui, &store, r, &mut open_image),
                            "assistant" => {
                                if let Some(t) = &r.thinking {
                                    thinking(ui, t, i);
                                }
                                if !r.text().is_empty() {
                                    reply(ui, &store, r.text(), &mut open_image);
                                }
                                if r.stopped {
                                    ui.label(w::muted(ui, "Stopped"));
                                }
                                for call in r.msg["tool_calls"].as_array().into_iter().flatten() {
                                    let result = call["id"].as_str().and_then(|k| results.get(k)).copied();
                                    tool_line(ui, &store, call, result, &mut open_image);
                                }
                                ui.add_space(8.0);
                            }
                            _ => {}
                        }
                    }
                    if let Some(l) = &mut v.live {
                        if !l.thinking.is_empty() {
                            thinking(ui, &l.thinking, v.records.len());
                        }
                        if !l.text.is_empty() {
                            reply(ui, &store, &l.text, &mut open_image);
                        }
                        if let Some(p) = l.progress {
                            ui.add(egui::ProgressBar::new(p as f32).desired_width(240.0).show_percentage());
                        }
                        if let Some((cmd, _)) = &l.ask {
                            w::card(ui, |ui| {
                                ui.horizontal(|ui| {
                                    crate::icons::icon(ui, "terminal", c.warn);
                                    ui.label(RichText::new("Run command").font(theme::semibold(theme::BODY)));
                                    ui.label(w::muted(ui, "No network · copy of the folder"));
                                });
                                egui::Frame::new().fill(c.tool).corner_radius(8).inner_margin(10).show(ui, |ui| {
                                    ui.set_width(ui.available_width());
                                    ui.add(egui::Label::new(w::mono(ui, cmd)).wrap().selectable(true));
                                });
                                ui.horizontal(|ui| {
                                    if w::primary(ui, "Allow", true).clicked() {
                                        answer = Some(true);
                                    }
                                    if w::secondary(ui, None, "Deny", false).clicked() {
                                        answer = Some(false);
                                    }
                                });
                            });
                        } else if l.text.is_empty() && l.thinking.is_empty() {
                            ui.horizontal(|ui| {
                                ui.spinner();
                                ui.label(w::muted(ui, "Working"));
                            });
                        }
                    }
                    if let Some(e) = &v.error {
                        w::error(ui, e);
                    }
                    if v.records.is_empty() && v.live.is_none() {
                        ui.add_space(80.0);
                        ui.vertical_centered(|ui| ui.label(w::muted(ui, "No messages yet.")));
                    }
                });
            });
            ui.add_space(16.0);
        });
    if let (Some(a), Some(l)) = (answer, v.live.as_mut())
        && let Some((_, tx)) = l.ask.take()
    {
        let _ = tx.send(a);
    }
    if let Some(p) = open_image {
        super::viewer::open(s, &p);
        return;
    }
    composer(s, rt, waker, ui, id);
}

/// An agent reply as Markdown; a link to a store file opens it.
fn reply(ui: &mut Ui, store: &Store, text: &str, open: &mut Option<String>) {
    let c = w::p(ui);
    if let Some(p) = super::markdown::show(ui, &c, text, theme::CHAT).and_then(|h| super::html::resolve("", &h))
        && store.state().files.contains_key(&p)
    {
        *open = Some(p);
    }
}

fn user_block(ui: &mut Ui, store: &Store, r: &Record, open: &mut Option<String>) {
    let c = w::p(ui);
    ui.with_layout(Layout::top_down(Align::Max), |ui| {
        egui::Frame::new().fill(c.user_block).corner_radius(12).inner_margin(egui::Margin::symmetric(14, 10)).show(ui, |ui| {
            ui.set_max_width(560.0);
            ui.add(egui::Label::new(RichText::new(r.text()).size(theme::CHAT)).wrap().selectable(true));
            pictures(ui, store, &r.images, open);
        });
    });
    ui.add_space(8.0);
}

/// Reasoning, folded under the web marker's words (Show reasoning, Hide reasoning).
fn thinking(ui: &mut Ui, t: &str, salt: usize) {
    let id = ui.make_persistent_id(("thinking", salt));
    let open = egui::collapsing_header::CollapsingState::load(ui.ctx(), id).is_some_and(|s| s.is_open());
    egui::CollapsingHeader::new(w::muted(ui, shared::reasoning(open)))
        .id_salt(("thinking", salt))
        .default_open(false)
        .icon(w::chevron)
        .show(ui, |ui| {
            ui.add(egui::Label::new(w::muted(ui, t)).wrap());
        });
}

/// One tool call, folded to a line: its name and main argument.
fn tool_line(ui: &mut Ui, store: &Store, call: &Value, result: Option<&Record>, open: &mut Option<String>) {
    let c = w::p(ui);
    let name = call["function"]["name"].as_str().unwrap_or("tool");
    let args: Value = serde_json::from_str(call["function"]["arguments"].as_str().unwrap_or("{}")).unwrap_or(Value::Null);
    let main = ["path", "command", "pattern", "prompt"].iter().find_map(|k| args[*k].as_str()).unwrap_or("").to_string();
    let main: String = main.lines().next().unwrap_or("").chars().take(80).collect();
    let failed = result.map(|r| r.text().starts_with("Error:")).unwrap_or(false);
    let head = RichText::new(format!("{name}  {main}")).family(egui::FontFamily::Monospace).size(theme::META).color(if failed {
        c.danger
    } else {
        c.muted
    });
    egui::Frame::new().fill(c.tool).corner_radius(8).inner_margin(egui::Margin::symmetric(8, 2)).show(ui, |ui| {
        ui.set_width(ui.available_width());
        egui::CollapsingHeader::new(head).id_salt(("tool", call["id"].as_str().unwrap_or(""))).default_open(false).icon(w::chevron).show(
            ui,
            |ui| {
                if let Some(p) = args["content"].as_str().or(args["new"].as_str()) {
                    ui.add(egui::Label::new(w::mono(ui, p.chars().take(4000).collect::<String>())).wrap());
                    ui.separator();
                }
                match result {
                    Some(r) => {
                        ui.add(egui::Label::new(w::mono(ui, r.text().chars().take(8000).collect::<String>())).wrap().selectable(true));
                    }
                    None => {
                        ui.label(w::muted(ui, "Running"));
                    }
                }
            },
        );
        if let Some(r) = result {
            pictures(ui, store, &r.images, open);
        }
    });
    ui.add_space(4.0);
}

/// Pictures from the store, 200 px tall; a click opens the viewer.
pub fn pictures(ui: &mut Ui, store: &Store, paths: &[String], open: &mut Option<String>) {
    if paths.is_empty() {
        return;
    }
    ui.horizontal_wrapped(|ui| {
        for p in paths {
            if let Some(img) = super::viewer::image(ui, store, p) {
                let r = ui.add(img.max_height(200.0).max_width(320.0).corner_radius(8).sense(egui::Sense::click()));
                if r.on_hover_text(p).clicked() {
                    *open = Some(p.clone());
                }
            } else {
                ui.label(w::muted(ui, format!("{p} (missing)")));
            }
        }
    });
}

fn composer(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, ui: &mut Ui, id: &str) {
    let c = w::p(ui);
    let images: Vec<String> =
        s.store.list("").into_iter().map(|(p, _)| p).filter(|p| crate::tools::mime(p).starts_with("image/")).collect();
    let mut go = false;
    let mut halt = false;
    let width = ui.available_width().min(760.0);
    ui.horizontal(|ui| {
        ui.add_space(((ui.available_width() - width) / 2.0).max(16.0));
        let v = s.chats.get_mut(id).expect("loaded");
        egui::Frame::new().fill(c.panel).stroke(egui::Stroke::new(1.0, c.edge)).corner_radius(theme::RADIUS.1 as u8).inner_margin(10).show(
            ui,
            |ui| {
                ui.set_width(width - 52.0);
                ui.vertical(|ui| {
                    if !v.attach.is_empty() {
                        ui.horizontal_wrapped(|ui| {
                            let mut drop = None;
                            for (i, a) in v.attach.iter().enumerate() {
                                ui.label(w::mono(ui, a));
                                if w::icon_button_sm(ui, "close", "Remove").clicked() {
                                    drop = Some(i);
                                }
                            }
                            if let Some(i) = drop {
                                v.attach.remove(i);
                            }
                        });
                    }
                    let r = ui.add(
                        egui::TextEdit::multiline(&mut v.input)
                            .hint_text("Message")
                            .frame(egui::Frame::NONE)
                            .desired_rows(2)
                            .desired_width(f32::INFINITY)
                            .font(egui::FontId::proportional(theme::CHAT)),
                    );
                    if r.has_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter) && !i.modifiers.shift) {
                        v.input = v.input.trim_end_matches('\n').to_string();
                        go = true;
                    }
                    ui.horizontal(|ui| {
                        let attach = w::icon_button_sm(ui, "plus", "Attach an image from the store");
                        egui::Popup::menu(&attach).show(|ui| {
                            if images.is_empty() {
                                ui.label(w::muted(ui, "No images in the store."));
                            }
                            for p in &images {
                                if ui.button(RichText::new(p).family(egui::FontFamily::Monospace).size(theme::META)).clicked()
                                    && !v.attach.contains(p)
                                {
                                    v.attach.push(p.clone());
                                }
                            }
                        });
                        if let Some((p, q)) = v.tokens {
                            ui.label(w::muted_facts(ui, &format!("{p} in · {q} out"), theme::CAPTION))
                                .on_hover_text("Tokens of the last answer");
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if v.live.is_some() {
                                // Stop in Send's place and shape, as the web has it.
                                let b = egui::Button::new("")
                                    .stroke(egui::Stroke::NONE)
                                    .fill(c.accent)
                                    .corner_radius(16)
                                    .min_size(vec2(32.0, 32.0));
                                let r = ui.add(b).on_hover_text("Stop");
                                crate::icons::paint(
                                    ui,
                                    egui::Rect::from_center_size(r.rect.center(), vec2(16.0, 16.0)),
                                    "stop",
                                    c.accent_fg,
                                );
                                if r.clicked() {
                                    halt = true;
                                }
                            } else {
                                let ready = !v.input.trim().is_empty();
                                let b = egui::Button::new("")
                                    .stroke(egui::Stroke::NONE)
                                    .fill(if ready { c.accent } else { c.hover })
                                    .corner_radius(16)
                                    .min_size(vec2(32.0, 32.0));
                                let r = ui.add_enabled(ready, b).on_hover_text("Send");
                                crate::icons::paint(
                                    ui,
                                    egui::Rect::from_center_size(r.rect.center(), vec2(16.0, 16.0)),
                                    "up",
                                    if ready { c.accent_fg } else { c.muted },
                                );
                                if r.clicked() {
                                    go = true;
                                }
                            }
                        });
                    });
                });
            },
        );
    });
    ui.add_space(12.0);
    if halt {
        stop(s, id);
    } else if go && s.chats.get(id).map(|v| v.live.is_none()).unwrap_or(false) {
        send(s, rt, waker, id);
    }
}
