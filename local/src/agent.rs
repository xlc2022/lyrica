//! The chat loop: stream an answer from the chat's model, run the tools it
//! calls, send their results back, and repeat until it answers without a
//! tool call. Messages are OpenAI chat messages, as the host's `/v1` takes
//! them. Each finished message is sealed into the chat as it ends.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use anyhow::{Result, anyhow};
use futures::FutureExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::host::{Delta, Host, Stats};
use crate::state::Store;
use crate::tools::{self, Tools};

pub const CONTEXT_FULL: &str = "Context is full. Start a new chat.";

/// Whether a chat holding `used` tokens is too near its model's context for
/// another request: the host would refuse it.
pub fn full(used: u64, window: u64) -> bool {
    used * 100 / window >= 95
}

/// Tokens in `bytes` of text not yet counted by a server, about.
pub fn tokens_in(bytes: usize) -> u64 {
    bytes.div_ceil(4) as u64
}

/// The most model calls one turn makes before it stops.
pub const MAX_STEPS: usize = 50;

/// Overwrites every string in `v` before it is freed (map keys are names
/// such as `role`, not text).
pub fn wipe(v: &mut Value) {
    use zeroize::Zeroize;
    match v {
        Value::String(s) => s.zeroize(),
        Value::Array(a) => a.iter_mut().for_each(wipe),
        Value::Object(o) => o.values_mut().for_each(wipe),
        _ => {}
    }
}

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
    /// Set on an answer cut short: the operator stopped it, or its host went away.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stopped: bool,
}

/// A chat's text doesn't outlive the record in memory: Lock drops them all.
impl Drop for Record {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        wipe(&mut self.msg);
        if let Some(t) = &mut self.thinking {
            t.zeroize();
        }
    }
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
    /// The model request the turn waits on, as counts (web/src/CallStats.tsx);
    /// `None` once it ends.
    Call(Option<Call>),
    Usage {
        prompt: u64,
        completion: u64,
    },
    /// The chat's host has listed its models; the turn can start.
    Listed,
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
    /// Only models with a loaded refusal direction accept this request field.
    pub ablate: Option<bool>,
    /// Whether the model takes tools.
    pub tools: bool,
    /// Whether the model reads pictures.
    pub vision: bool,
    /// Its context in tokens, where the host says.
    pub window: Option<u64>,
    /// A llama.cpp model, which says how far it has read and written.
    pub llama: bool,
    /// How many requests the model serves at once (llama.cpp's slots).
    pub parallel: usize,
    /// The template writes `<think>` itself, so a reply can start mid-thought
    /// with only `</think>` (host/API.md, `opensThinking`).
    pub opens_thinking: bool,
    /// This chat's own LoRA strengths, sent as `loras`.
    pub loras: Option<Vec<crate::state::LoraStrength>>,
}

/// One model request as it runs: numbers only, never text.
#[derive(Clone, Debug)]
pub struct Call {
    pub since: std::time::Instant,
    pub stats: Stats,
    /// Characters written, for a server that doesn't count tokens while it writes.
    pub chars: usize,
    /// `output` is the server's count, not one from `chars`.
    pub exact: bool,
    /// What is being written: `thinking` or `tool` (text shows itself).
    pub writing: Option<&'static str>,
}

impl Call {
    fn new() -> Self {
        Self { since: std::time::Instant::now(), stats: Stats::default(), chars: 0, exact: false, writing: None }
    }

    fn merge(&mut self, s: Stats) {
        let t = &mut self.stats;
        t.prompt = s.prompt.or(t.prompt);
        t.cached = s.cached.or(t.cached);
        t.read = s.read.or(t.read);
        t.read_rate = s.read_rate.or(t.read_rate);
        if s.output.is_some() {
            self.exact = true;
            t.output = s.output;
            t.output_rate = s.output_rate.or(t.output_rate);
        }
    }

    fn wrote(&mut self, kind: Option<&'static str>, chars: usize) {
        self.chars += chars;
        self.writing = kind;
        if !self.exact {
            // About four characters to a token, as the web counts a server that says nothing.
            self.stats.output = Some(self.chars.div_ceil(4) as u64);
        }
    }
}

/// How a one-off call (Translate's text step, read_text's reader) goes to
/// a model, as a chat's turn would: the user's refusal ablation for that
/// model, whether its template opens a thought in the text, and whether it
/// accepts turning thinking off (`capabilities.efforts` includes `"off"`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Plain {
    pub ablate: Option<bool>,
    pub opens_thinking: bool,
    pub no_thinking: bool,
}

impl Plain {
    /// From the model's entry on its host and the user's defaults.
    pub fn of(
        entry: Option<&Value>,
        model: &crate::state::ModelRef,
        ablation_off: &std::collections::BTreeSet<crate::state::ModelRef>,
    ) -> Self {
        let caps = entry.map(|e| &e["capabilities"]).unwrap_or(&Value::Null);
        Self {
            ablate: (caps["ablate"] == true).then(|| !ablation_off.contains(model)),
            opens_thinking: caps["opensThinking"].as_bool().unwrap_or(false),
            no_thinking: caps["reasoning"].as_array().is_some_and(|a| a.iter().any(|v| v == "off")),
        }
    }
}

/// One answer's text, its thinking left out (whether the server sends it
/// apart or the template writes it inline), so a caller parsing the
/// answer never sees a thought.
pub async fn answer(host: &Host, model: &str, messages: Value, how: &Plain, job: &str) -> Result<String> {
    let mut body = json!({ "model": model, "messages": messages });
    if let Some(on) = how.ablate {
        body["ablate"] = json!(on);
    }
    if how.no_thinking {
        body["reasoning_effort"] = json!("none");
    }
    let mut split = InlineThinking::new(how.opens_thinking);
    let mut out = String::new();
    let keep = |d: Delta, out: &mut String| {
        if let Delta::Text(t) = d {
            out.push_str(&t);
        }
    };
    host.chat(body, job, |d| match d {
        Delta::Text(t) => split.feed(&t).into_iter().for_each(|d| keep(d, &mut out)),
        Delta::Thinking(_) => split.dedicated(),
        _ => {}
    })
    .await?;
    split.finish().into_iter().for_each(|d| keep(d, &mut out));
    Ok(out)
}

const OPEN: &str = "<think>";
const CLOSE: &str = "</think>";

/// Splits `<think>` out of a reply's text, for a template that writes its
/// thinking into the text (extension/src/inline-thinking.ts). Once the
/// server sends thinking of its own, text passes through as it is.
#[derive(Default)]
pub struct InlineThinking {
    pending: String,
    thinking: bool,
    /// The reply may start inside a thought: text waits for the first tag.
    undecided: bool,
    /// Leading blank space after `</think>` is dropped.
    trim: bool,
    dedicated: bool,
}

impl InlineThinking {
    pub fn new(mid_thought: bool) -> Self {
        Self { undecided: mid_thought, ..Default::default() }
    }

    /// The server sent thinking apart from the text.
    pub fn dedicated(&mut self) {
        self.dedicated = true;
        // No thought opens in the text now; held text is the reply.
        self.undecided = false;
    }

    pub fn feed(&mut self, t: &str) -> Vec<Delta> {
        if self.dedicated && self.pending.is_empty() && !self.thinking && !self.undecided {
            return vec![Delta::Text(t.to_string())];
        }
        self.pending.push_str(t);
        self.parse(false)
    }

    pub fn finish(&mut self) -> Vec<Delta> {
        self.parse(true)
    }

    fn emit(&mut self, out: &mut Vec<Delta>, mut piece: &str) {
        if self.trim && !self.thinking {
            piece = piece.trim_start();
            if !piece.is_empty() {
                self.trim = false;
            }
        }
        if piece.is_empty() {
            return;
        }
        out.push(if self.thinking { Delta::Thinking(piece.to_string()) } else { Delta::Text(piece.to_string()) });
    }

    fn parse(&mut self, last: bool) -> Vec<Delta> {
        let mut out = Vec::new();
        while !self.pending.is_empty() {
            let tags: &[&str] = if self.thinking { &[CLOSE] } else { &[OPEN, CLOSE] };
            let found = tags.iter().filter_map(|t| self.pending.find(t).map(|at| (at, *t))).min_by_key(|(at, _)| *at);
            if self.undecided {
                if found.is_none() && !last {
                    return out;
                }
                self.undecided = false;
                if found.map(|(_, t)| t) == Some(CLOSE) {
                    self.thinking = true;
                }
            }
            if let Some((at, tag)) = found {
                let before = self.pending[..at].to_string();
                self.emit(&mut out, &before);
                self.thinking = tag == OPEN;
                self.trim = !self.thinking;
                self.pending.drain(..at + tag.len());
                continue;
            }
            // Hold back what could be the start of a tag.
            let keep = if last { 0 } else { partial_tag(&self.pending, tags) };
            let cut = self.pending.len() - keep;
            let piece = self.pending[..cut].to_string();
            self.emit(&mut out, &piece);
            self.pending.drain(..cut);
            return out;
        }
        out
    }
}

/// How many bytes at the end of `text` could begin one of `tags`.
fn partial_tag(text: &str, tags: &[&str]) -> usize {
    let mut keep = 0;
    for tag in tags {
        for n in 1..tag.len() {
            if text.ends_with(&tag[..n]) {
                keep = keep.max(n);
            }
        }
    }
    keep
}

/// Most image bytes (base64) one request carries, and the pages older
/// images leave in, oldest first, so a request's start (and the host's
/// cache of it) changes only now and then (extension/src/vision.ts).
const IMAGE_BYTES: u64 = 24 << 20;
const IMAGE_PAGE: u64 = 8 << 20;
/// In place of an image left out (extension/src/vision.ts, `IMAGE_LEFT_OUT`).
pub const IMAGE_LEFT_OUT: &str =
    "[An earlier image, left out of this request to keep it small. Read its file again if you need to see it.]";

/// Which of `sizes` (base64 bytes of each older image, oldest first) are
/// left out: whole pages from the oldest, until the newest pages that fit
/// in the budget remain; the newest page always does.
fn left_out(sizes: &[u64]) -> usize {
    let mut pages: Vec<u64> = Vec::new();
    let mut page_of = Vec::new();
    for &s in sizes {
        if pages.last().is_none_or(|p| p + s > IMAGE_PAGE) {
            pages.push(0);
        }
        *pages.last_mut().expect("a page") += s;
        page_of.push(pages.len() - 1);
    }
    let Some(mut kept) = pages.len().checked_sub(1) else { return 0 };
    let mut total = pages[kept];
    while kept > 0 && total + pages[kept - 1] <= IMAGE_BYTES {
        kept -= 1;
        total += pages[kept];
    }
    page_of.iter().position(|&p| p == kept).unwrap_or(0)
}

/// Said between a tool's result and a user message: a strict template
/// (Mistral's) refuses one right after the other. Pi's words for it
/// (pi-ai, `requiresAssistantAfterToolResult`).
const AFTER_TOOLS: &str = "I have processed the tool results.";

/// Adds a user message, in the order every template takes: joined to a user
/// message right before it (one the host never answered), and with an
/// answer between it and a tool's result.
fn push_user(out: &mut Vec<Value>, content: Value) {
    let parts = |v: Value| match v {
        Value::Array(a) => a,
        text => vec![json!({ "type": "text", "text": text })],
    };
    match out.last_mut() {
        Some(last) if last["role"] == "user" => {
            let before = last["content"].take();
            last["content"] = match (before, content) {
                (Value::String(a), Value::String(b)) => json!(format!("{a}\n\n{b}")),
                (a, b) => Value::Array(parts(a).into_iter().chain(parts(b)).collect()),
            };
            return;
        }
        Some(last) if last["role"] == "tool" => out.push(json!({ "role": "assistant", "content": AFTER_TOOLS })),
        _ => {}
    }
    out.push(json!({ "role": "user", "content": content }));
}

/// The messages to send: the system prompt, then each record, with a
/// user's pictures, and pictures a tool read, inlined as `data:` URLs for
/// a model that reads them (a tool's after the tool results, as a user
/// message). A user's pictures are named in the text too, so a tool can be
/// given their paths; a model that doesn't see, and has no `look`, is told so. This turn's pictures always go; older ones leave out in
/// pages past 24 MiB, in the request only. `cache` keeps each picture's
/// encoding for the turn's next steps, by its blob: a tool may write the
/// same path again.
pub fn messages(
    store: &Store,
    system: &str,
    records: &[Record],
    vision: bool,
    look: bool,
    cache: &mut std::collections::HashMap<String, zeroize::Zeroizing<String>>,
) -> Vec<Value> {
    use base64::Engine;
    let mut out = Vec::new();
    if !system.trim().is_empty() {
        out.push(json!({ "role": "system", "content": system }));
    }
    let sent = |r: &Record| vision && !r.images.is_empty() && matches!(r.role(), "user" | "tool");
    let turn = records.iter().rposition(|r| r.role() == "user").unwrap_or(records.len());
    let sizes: Vec<u64> = {
        let st = store.state();
        records[..turn]
            .iter()
            .filter(|r| sent(r))
            .flat_map(|r| &r.images)
            .map(|p| st.files.get(p).map(|f| f.size.div_ceil(3) * 4).unwrap_or(0))
            .collect()
    };
    let mut skip = left_out(&sizes);
    let mut picture = |p: &str, older: bool| -> Value {
        if older && skip > 0 {
            skip -= 1;
            return json!({ "type": "text", "text": IMAGE_LEFT_OUT });
        }
        let blob = store.state().files.get(p).map(|f| f.blob.clone()).unwrap_or_default();
        if !cache.contains_key(&blob)
            && let Ok(bytes) = store.vault.read_blob(&blob)
        {
            cache.insert(blob.clone(), zeroize::Zeroizing::new(base64::engine::general_purpose::STANDARD.encode(&*bytes)));
        }
        match cache.get(&blob) {
            Some(b64) => json!({ "type": "image_url", "image_url": { "url": format!("data:{};base64,{}", tools::mime(p), b64.as_str()) } }),
            None => json!({ "type": "text", "text": format!("[{p} can't be read.]") }),
        }
    };
    let mut from_tools: Vec<Value> = Vec::new();
    // The calls of the last answer that no result follows yet.
    let mut owed: Vec<Value> = Vec::new();
    for (n, r) in records.iter().enumerate() {
        if r.role() == "tool" {
            owed.retain(|id| *id != r.msg["tool_call_id"]);
        } else {
            // Stop, a crash or Lock ended the turn while a tool ran: a call without a result is refused by strict templates.
            out.extend(owed.drain(..).map(|id| json!({ "role": "tool", "tool_call_id": id, "content": "Stopped." })));
        }
        if r.role() != "tool" && !from_tools.is_empty() {
            push_user(&mut out, Value::Array(std::mem::take(&mut from_tools)));
        }
        let pictures: Vec<Value> = if sent(r) { r.images.iter().map(|p| picture(p, n < turn)).collect() } else { vec![] };
        if r.role() == "user" {
            let mut text = r.text().to_string();
            for p in &r.images {
                text.push_str(&format!("\nAttached image: {p}"));
            }
            if !r.images.is_empty() && !vision && !look {
                text.push_str(&format!("\n[{}]", tools::NO_VISION));
            }
            let content = if pictures.is_empty() {
                json!(text)
            } else {
                Value::Array(std::iter::once(json!({ "type": "text", "text": text })).chain(pictures).collect())
            };
            push_user(&mut out, content);
            continue;
        }
        if !pictures.is_empty() {
            if from_tools.is_empty() {
                from_tools.push(json!({ "type": "text", "text": "Images from the tool results above:" }));
            }
            from_tools.extend(pictures);
        }
        let mut m = r.msg.clone();
        // Arguments that aren't a JSON object make the server refuse the whole
        // chat; the tool's result already tells the model they were wrong.
        for c in m["tool_calls"].as_array_mut().into_iter().flatten() {
            let args = &mut c["function"]["arguments"];
            if !args.as_str().is_some_and(|a| serde_json::from_str::<serde_json::Map<String, Value>>(a).is_ok()) {
                *args = json!("{}");
            }
        }
        // An answer that was stopped mid tool call can't be sent as is.
        if r.stopped
            && let Some(o) = m.as_object_mut()
        {
            o.remove("tool_calls");
        }
        owed.extend(m["tool_calls"].as_array().into_iter().flatten().map(|c| c["id"].clone()));
        out.push(m);
    }
    if !from_tools.is_empty() {
        push_user(&mut out, Value::Array(from_tools));
    }
    out
}

/// The reply being written: its text and its thinking.
type Partial = Mutex<(zeroize::Zeroizing<String>, zeroize::Zeroizing<String>)>;

/// Waits for Stop. A stop never pressed (its chat went away) never comes.
pub async fn stopped(stop: oneshot::Receiver<()>) {
    if stop.await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// Runs a turn on `records`, which ends with the operator's message, until
/// it is answered or `stop`. Every message it adds is sealed into the chat
/// and sent as `Saved`; so is what came of a reply that Stop or an error
/// cut short. Only this task writes to the chat while it runs.
pub async fn run(
    turn: Turn,
    store: Arc<Store>,
    mut records: Vec<Record>,
    tools: Tools,
    stop: oneshot::Receiver<()>,
    events: impl Fn(Event) + Send + Sync,
) {
    let partial = Partial::default();
    let turned = tokio::select! {
        r = std::panic::AssertUnwindSafe(steps(&turn, &store, &mut records, &tools, &events, &partial)).catch_unwind() => {
            r.unwrap_or_else(|_| Err(anyhow!("The reply stopped on an internal error. Send the message again.")))
        }
        () = stopped(stop) => Ok(()),
    };
    let (text, thinking) = std::mem::take(&mut *partial.lock().unwrap_or_else(|p| p.into_inner()));
    let kept = if text.is_empty() && thinking.is_empty() {
        Ok(())
    } else {
        let rec = Record {
            msg: json!({ "role": "assistant", "content": text.as_str() }),
            images: vec![],
            thinking: (!thinking.is_empty()).then(|| thinking.to_string()),
            stopped: true,
        };
        save(&store, &turn.chat, &mut records, rec, &events)
    };
    if let Err(e) = turned.and(kept) {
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
    partial: &Partial,
) -> Result<()> {
    let mut pictures = std::collections::HashMap::new();
    let schema = tools.schema();
    let names: Vec<String> =
        schema.as_array().into_iter().flatten().filter_map(|t| t["function"]["name"].as_str().map(String::from)).collect();
    for _ in 0..MAX_STEPS {
        let mut body = json!({
            "model": turn.model,
            "messages": messages(store, &turn.system, records, turn.vision, turn.tools && tools.vision.is_some(), &mut pictures),
        });
        if turn.tools {
            body["tools"] = schema.clone();
        }
        if let Some(on) = turn.ablate {
            body["ablate"] = json!(on);
        }
        if let Some(l) = &turn.loras {
            body["loras"] = json!(l.iter().map(|x| json!({ "file": x.file, "strength": x.strength })).collect::<Vec<_>>());
        }
        if let Some(e) = &turn.effort {
            body["reasoning_effort"] = json!(e);
        }
        if turn.llama {
            body["return_progress"] = json!(true);
            body["timings_per_token"] = json!(true);
        }
        // Held until the reply ends: the chat's slot, so its prompt stays cached.
        let slot = if turn.llama { crate::slots::take(&turn.host.pin.fingerprint, &turn.model, turn.parallel, &turn.chat) } else { None };
        if let Some(h) = &slot {
            body["id_slot"] = json!(h.slot);
        }
        let mut calls: BTreeMap<usize, (String, String, String)> = BTreeMap::new();
        let mut split = InlineThinking::new(turn.opens_thinking);
        let mut call = Call::new();
        let mut used = None;
        events(Event::Call(Some(call.clone())));
        let so_far = || partial.lock().unwrap_or_else(|p| p.into_inner());
        let take = |d: Delta, call: &mut Call| match d {
            Delta::Text(t) => {
                call.wrote(None, t.chars().count());
                so_far().0.push_str(&t);
                events(Event::Text(t));
            }
            Delta::Thinking(t) => {
                call.wrote(Some("thinking"), t.chars().count());
                so_far().1.push_str(&t);
                events(Event::Thinking(t));
            }
            _ => {}
        };
        let result = turn
            .host
            .chat(body, &new_token(), |d| match d {
                Delta::Text(t) => {
                    for d in split.feed(&t) {
                        take(d, &mut call);
                    }
                    events(Event::Call(Some(call.clone())));
                }
                Delta::Thinking(t) => {
                    split.dedicated();
                    take(Delta::Thinking(t), &mut call);
                    events(Event::Call(Some(call.clone())));
                }
                Delta::Tool { index, id, name, arguments } => {
                    call.wrote(Some("tool"), arguments.chars().count());
                    events(Event::Call(Some(call.clone())));
                    let c = calls.entry(index).or_default();
                    if let Some(id) = id {
                        c.0 = id;
                    }
                    if let Some(n) = name {
                        c.1.push_str(&n);
                    }
                    c.2.push_str(&arguments);
                }
                Delta::Stats(s) => {
                    call.merge(s);
                    events(Event::Call(Some(call.clone())));
                }
                Delta::Usage { prompt, completion } => {
                    used = Some(prompt + completion);
                    events(Event::Usage { prompt, completion });
                }
                Delta::Finish(_) => {}
            })
            .await;
        for d in split.finish() {
            take(d, &mut call);
        }
        events(Event::Call(None));
        result?;
        let (mut text, thinking) = std::mem::take(&mut *so_far());
        // A call a small model wrote into its text (its server didn't
        // parse it) runs, when every one names a tool it has.
        if turn.tools && calls.is_empty() && text.contains("<tool_call>") {
            let given = crate::repair::given_text(
                &records.iter().filter(|r| r.role() != "assistant").map(|r| r.text()).collect::<Vec<_>>().join("\n"),
            );
            if let Some((found, rest)) = crate::repair::text_calls(&text, &given)
                && found.iter().all(|(n, _)| names.contains(n) || crate::repair::alias(n, &names).is_some())
            {
                *text = rest;
                for (i, (n, a)) in found.into_iter().enumerate() {
                    calls.insert(i, (format!("text_call_{i}"), n, a.to_string()));
                }
            }
        }
        let mut msg = json!({ "role": "assistant", "content": text.as_str() });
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
        let answer = Record { msg, images: vec![], thinking: (!thinking.is_empty()).then(|| thinking.to_string()), stopped: false };
        save(store, &turn.chat, records, answer, events)?;
        let Some(list) = records.last().and_then(|r| r.msg["tool_calls"].as_array().cloned()) else {
            return Ok(());
        };
        for call in list {
            let asked = call["function"]["name"].as_str().unwrap_or("");
            // A tool named as another harness names it runs as this one's, and is told so.
            let ran_as = crate::repair::alias(asked, &names);
            let name = ran_as.unwrap_or(asked);
            let args = call["function"]["arguments"].as_str().unwrap_or("");
            let params =
                schema.as_array().into_iter().flatten().find(|t| t["function"]["name"] == name).map(|t| &t["function"]["parameters"]);
            let args = match (serde_json::from_str::<Value>(args), params) {
                (Ok(v), Some(p)) => crate::repair::parsed_arguments(v, p).to_string(),
                _ => args.to_string(),
            };
            let out = tools.call(name, &args, events).await;
            let (mut content, images) = match out {
                Ok(o) => (o.text, o.images),
                Err(e) => (format!("Error: {e}"), vec![]),
            };
            if let Some(to) = ran_as {
                content.push_str(&format!("\nThere is no {asked} tool, so this ran as {to}. Call {to} next time."));
            }
            let rec = Record {
                msg: json!({ "role": "tool", "tool_call_id": call["id"], "content": content }),
                images,
                thinking: None,
                stopped: false,
            };
            used = used.map(|u| u + tokens_in(rec.text().len()));
            save(store, &turn.chat, records, rec, events)?;
        }
        if let (Some(used), Some(window)) = (used, turn.window)
            && full(used, window)
        {
            return Err(anyhow!(CONTEXT_FULL));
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

#[cfg(test)]
mod tests {
    use super::*;

    fn run(mid: bool, pieces: &[&str]) -> (String, String) {
        let mut s = InlineThinking::new(mid);
        let mut out: Vec<Delta> = pieces.iter().flat_map(|p| s.feed(p)).collect();
        out.extend(s.finish());
        let (mut text, mut thought) = (String::new(), String::new());
        for d in out {
            match d {
                Delta::Text(t) => text.push_str(&t),
                Delta::Thinking(t) => thought.push_str(&t),
                _ => {}
            }
        }
        (text, thought)
    }

    /// Older pictures leave in 8 MiB pages from the oldest once they pass
    /// 24 MiB; this turn's always go; a tool's picture follows the tool
    /// results as a user message.
    #[test]
    fn old_pictures_leave_in_pages_and_tool_pictures_follow_the_results() {
        assert_eq!(left_out(&[]), 0);
        assert_eq!(left_out(&[1 << 20; 10]), 0, "10 MiB fits");
        // 40 pictures of 1 MiB: five pages; the newest three (24 MiB) stay.
        assert_eq!(left_out(&[1 << 20; 40]), 16);

        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(crate::store::Vault::create(crate::store::Vault::folder(dir.path()).unwrap(), "pass").unwrap()).unwrap();
        store.write_file("a.png", b"png").unwrap();
        let tool = Record {
            msg: json!({ "role": "tool", "tool_call_id": "c1", "content": "a.png is shown below." }),
            images: vec!["a.png".into()],
            thinking: None,
            stopped: false,
        };
        let records = vec![
            Record::user("look", vec!["a.png".into()]),
            Record { msg: json!({ "role": "assistant", "content": "", "tool_calls": [] }), images: vec![], thinking: None, stopped: false },
            tool,
        ];
        let mut cache = Default::default();
        let m = messages(&store, "", &records, true, false, &mut cache);
        let roles: Vec<&str> = m.iter().map(|x| x["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["user", "assistant", "tool", "assistant", "user"]);
        assert_eq!(m[0]["content"][1]["image_url"]["url"], "data:image/png;base64,cG5n");
        assert_eq!(m[4]["content"][1]["image_url"]["url"], "data:image/png;base64,cG5n");
        // Written again by a tool, the same path is the new picture.
        store.write_file("a.png", b"new").unwrap();
        let m = messages(&store, "", &records, true, false, &mut cache);
        assert_eq!(m[4]["content"][1]["image_url"]["url"], "data:image/png;base64,bmV3");
        // A turn that ended while its tools ran: the calls without a result get one.
        let mut cut = records[..1].to_vec();
        cut.push(Record {
            msg: json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "c1" }, { "id": "c2" }] }),
            images: vec![],
            thinking: None,
            stopped: false,
        });
        cut.extend([records[2].clone(), Record::user("go on", vec![])]);
        let sent = messages(&store, "", &cut, false, true, &mut Default::default());
        let ids: Vec<_> = sent.iter().filter(|m| m["role"] == "tool").map(|m| m["tool_call_id"].as_str().unwrap()).collect();
        assert_eq!((ids, sent[5]["role"].as_str()), (vec!["c1", "c2"], Some("user")));
        // A model that doesn't see gets text only, with the path to look at.
        let m = messages(&store, "", &records, false, true, &mut cache);
        assert_eq!(m.len(), 3);
        assert_eq!(m[0]["content"], "look\nAttached image: a.png");
        let m = messages(&store, "", &records, false, false, &mut cache);
        assert!(m[0]["content"].as_str().unwrap().contains("Say you couldn't look."), "nothing can look for it");
    }

    /// A message the host never answered and a call with garbled arguments
    /// stay in the chat; the next request is still one every server takes.
    #[test]
    fn a_chat_with_an_unanswered_message_or_a_garbled_call_can_go_on() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(crate::store::Vault::create(crate::store::Vault::folder(dir.path()).unwrap(), "pass").unwrap()).unwrap();
        store.write_file("a.png", b"png").unwrap();
        let answer = |args: &str| Record {
            msg: json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "c1", "type": "function", "function": { "name": "list", "arguments": args } }] }),
            images: vec![],
            thinking: None,
            stopped: false,
        };
        let records = vec![Record::user("one", vec![]), Record::user("two", vec![]), Record::user("three", vec!["a.png".into()])];
        let m = messages(&store, "", &records, true, false, &mut Default::default());
        assert_eq!(m.len(), 1);
        assert_eq!(m[0]["content"][0]["text"], "one\n\ntwo");
        assert_eq!(m[0]["content"][2]["type"], "image_url");
        for (args, sent) in [("{\"path\": \"a", "{}"), ("", "{}"), ("[1]", "{}"), ("{\"path\":\"a\"}", "{\"path\":\"a\"}")] {
            let m = messages(&store, "", &[Record::user("go", vec![]), answer(args)], true, false, &mut Default::default());
            assert_eq!(m[1]["tool_calls"][0]["function"]["arguments"], sent);
        }
    }

    /// A template's inline thinking stays out of the reply, even with its tags cut across chunks.
    #[test]
    fn inline_thinking_is_split_from_the_reply() {
        assert_eq!(run(false, &["<thi", "nk>plan it</th", "ink>\n\nHello"]), ("Hello".into(), "plan it".into()));
        // A template that opens <think> itself sends only the close.
        assert_eq!(run(true, &["still ", "thinking</think>", " Hi"]), ("Hi".into(), "still thinking".into()));
        // With no tag at all, held text is the reply.
        assert_eq!(run(true, &["Just ", "text"]), ("Just text".into(), String::new()));
        assert_eq!(run(false, &["a < b"]), ("a < b".into(), String::new()));
        // A server that sends thinking apart streams the text at once, even mid-thought.
        let mut s = InlineThinking::new(true);
        assert!(s.feed("Held ").is_empty());
        s.dedicated();
        let out = s.feed("reply");
        assert!(matches!(&out[..], [Delta::Text(t)] if t == "Held reply"), "{:?}", out.len());
        assert!(s.finish().is_empty());
    }

    #[test]
    fn plain_turns_thinking_off_only_when_model_advertises_off() {
        let mref = crate::state::ModelRef { host: "h".into(), model: "qwen".into() };
        let empty = std::collections::BTreeSet::new();
        let with_off = json!({ "capabilities": { "ablate": true, "reasoning": ["off", "low", "medium", "high"],
            "efforts": { "low": "low", "medium": "high", "high": "xhigh" } } });
        assert!(Plain::of(Some(&with_off), &mref, &empty).no_thinking);
        let without_off = json!({ "capabilities": { "reasoning": ["low", "medium", "high"] } });
        assert!(!Plain::of(Some(&without_off), &mref, &empty).no_thinking);
        assert!(!Plain::of(None, &mref, &empty).no_thinking);
    }
}
