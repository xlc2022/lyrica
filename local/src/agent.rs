//! The chat loop: stream an answer from the chat's model, run the tools it
//! calls, send their results back, and repeat until it answers without a
//! tool call. Messages are OpenAI chat messages, as the host's `/v1` takes
//! them. Each finished message is sealed into the chat as it ends.

use std::collections::BTreeMap;
use std::sync::Arc;

use anyhow::{Result, anyhow};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::host::{Delta, Host};
use crate::state::Store;
use crate::tools::{self, Tools};

/// The most model calls one turn makes before it stops.
pub const MAX_STEPS: usize = 50;

/// One record of a sealed chat.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Record {
    /// The message as the model sees it (`role`, `content`, `tool_calls`,
    /// `tool_call_id`). A user message's pictures are not in it: they are
    /// read from `images` when it is sent.
    pub msg: Value,
    /// Store paths of pictures: a user's attachments, or what a tool made.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    /// Set on an answer the operator stopped.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stopped: bool,
}

impl Record {
    pub fn user(text: &str, images: Vec<String>) -> Self {
        Self { msg: json!({ "role": "user", "content": text }), images, thinking: None, stopped: false }
    }
    pub fn role(&self) -> &str {
        self.msg["role"].as_str().unwrap_or("")
    }
    pub fn text(&self) -> &str {
        self.msg["content"].as_str().unwrap_or("")
    }
}

/// What the window hears while a turn runs.
pub enum Event {
    Text(String),
    Thinking(String),
    /// A finished message, already sealed into the chat.
    Saved(Record),
    /// A `run` waiting for the operator's answer.
    Ask {
        command: String,
        answer: oneshot::Sender<bool>,
    },
    Progress(Option<f64>),
    Usage {
        prompt: u64,
        completion: u64,
    },
    Done,
    Error(String),
}

/// What one turn needs.
pub struct Turn {
    pub chat: String,
    pub host: Host,
    pub model: String,
    pub system: String,
    pub effort: Option<String>,
    /// Whether the model takes tools.
    pub tools: bool,
    /// Whether the model reads pictures.
    pub vision: bool,
}

/// The messages to send: the system prompt, then each record, with a
/// user's pictures inlined as `data:` URLs for a model that reads them.
pub fn messages(store: &Store, system: &str, records: &[Record], vision: bool) -> Vec<Value> {
    use base64::Engine;
    let mut out = Vec::new();
    if !system.trim().is_empty() {
        out.push(json!({ "role": "system", "content": system }));
    }
    for r in records {
        let mut m = r.msg.clone();
        if r.role() == "user" && vision && !r.images.is_empty() {
            let mut parts = vec![json!({ "type": "text", "text": r.text() })];
            for p in &r.images {
                if let Ok(bytes) = store.read_file(p) {
                    let mime = tools::mime(p);
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&*bytes);
                    parts.push(json!({ "type": "image_url", "image_url": { "url": format!("data:{mime};base64,{b64}") } }));
                }
            }
            m["content"] = Value::Array(parts);
        }
        // An answer that was stopped mid tool call can't be sent as is.
        if r.stopped {
            if let Some(o) = m.as_object_mut() {
                o.remove("tool_calls");
            }
        }
        out.push(m);
    }
    out
}

/// Runs a turn on `records`, which ends with the operator's message.
/// Every message it adds is sealed into the chat and sent as `Saved`.
pub async fn run(turn: Turn, store: Arc<Store>, mut records: Vec<Record>, tools: Tools, events: impl Fn(Event) + Send + Sync) {
    let job = new_token();
    if let Err(e) = steps(&turn, &store, &mut records, &tools, &events, &job).await {
        events(Event::Error(e.to_string()));
    }
    events(Event::Done);
}

fn new_token() -> String {
    let mut b = [0u8; 16];
    rand::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

async fn steps(
    turn: &Turn,
    store: &Arc<Store>,
    records: &mut Vec<Record>,
    tools: &Tools,
    events: &(impl Fn(Event) + Send + Sync),
    job: &str,
) -> Result<()> {
    for _ in 0..MAX_STEPS {
        let mut body = json!({
            "model": turn.model,
            "messages": messages(store, &turn.system, records, turn.vision),
        });
        if turn.tools {
            body["tools"] = tools.schema();
        }
        if let Some(e) = &turn.effort {
            body["reasoning_effort"] = json!(e);
        }
        let (mut text, mut thinking) = (String::new(), String::new());
        let mut calls: BTreeMap<usize, (String, String, String)> = BTreeMap::new();
        turn.host
            .chat(body, job, |d| match d {
                Delta::Text(t) => {
                    text.push_str(&t);
                    events(Event::Text(t));
                }
                Delta::Thinking(t) => {
                    thinking.push_str(&t);
                    events(Event::Thinking(t));
                }
                Delta::Tool { index, id, name, arguments } => {
                    let c = calls.entry(index).or_default();
                    if let Some(id) = id {
                        c.0 = id;
                    }
                    if let Some(n) = name {
                        c.1.push_str(&n);
                    }
                    c.2.push_str(&arguments);
                }
                Delta::Usage { prompt, completion } => events(Event::Usage { prompt, completion }),
                Delta::Finish(_) => {}
            })
            .await?;
        let mut msg = json!({ "role": "assistant", "content": text });
        if !calls.is_empty() {
            let list: Vec<Value> = calls
                .iter()
                .map(|(i, (id, name, args))| {
                    let id = if id.is_empty() { format!("call_{i}") } else { id.clone() };
                    json!({ "id": id, "type": "function", "function": { "name": name, "arguments": args } })
                })
                .collect();
            msg["tool_calls"] = Value::Array(list);
        }
        let answer = Record { msg, images: vec![], thinking: (!thinking.is_empty()).then_some(thinking), stopped: false };
        save(store, &turn.chat, records, answer, events)?;
        let Some(list) = records.last().and_then(|r| r.msg["tool_calls"].as_array().cloned()) else {
            return Ok(());
        };
        for call in list {
            let name = call["function"]["name"].as_str().unwrap_or("");
            let args = call["function"]["arguments"].as_str().unwrap_or("");
            let out = tools.call(name, args, events, job).await;
            let (content, images) = match out {
                Ok(o) => (o.text, o.images),
                Err(e) => (format!("Error: {e}"), vec![]),
            };
            let rec = Record {
                msg: json!({ "role": "tool", "tool_call_id": call["id"], "content": content }),
                images,
                thinking: None,
                stopped: false,
            };
            save(store, &turn.chat, records, rec, events)?;
        }
    }
    Err(anyhow!("Stopped after {MAX_STEPS} steps."))
}

fn save(store: &Store, chat: &str, records: &mut Vec<Record>, rec: Record, events: &impl Fn(Event)) -> Result<()> {
    store.vault.append_chat(chat, &rec)?;
    records.push(rec.clone());
    events(Event::Saved(rec));
    Ok(())
}
