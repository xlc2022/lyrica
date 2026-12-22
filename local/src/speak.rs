//! Read aloud: an answer's words, read by the Read aloud model and played
//! over the sound server, as the web's (lyricad's daemon/src/speech.ts).
//! The text goes to the host a few sentences at a time, the first alone so
//! the voice starts soon; each piece plays as it streams in.

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use futures::StreamExt;
use pulldown_cmark::{Event, LinkType, Options, Parser, Tag, TagEnd};
use serde_json::json;

use crate::host::Host;

/// The longest sentence sent whole; a longer one is cut at a comma, else a space.
const PIECE: usize = 400;
/// After the first sentence, sentences of one paragraph and language go
/// together up to these lengths (Kokoro sounds best at 100 to 200 tokens).
const GROUP_EN: usize = 300;
const GROUP_ZH: usize = 100;
/// The host's PCM: 16-bit little-endian mono at 24 kHz.
const RATE: u32 = 24_000;

/// Mandarin if the text has Han characters.
pub fn language_of(text: &str) -> &'static str {
    if text.chars().any(|c| ('\u{3400}'..='\u{9fff}').contains(&c) || ('\u{f900}'..='\u{faff}').contains(&c)) { "zh" } else { "en" }
}

/// An answer's words as they are read: code blocks, tables, pictures,
/// web addresses and HTML left out, each paragraph on its own line.
pub fn speakable(markdown: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut line = String::new();
    let mut skip = 0usize;
    let mut autolink = false;
    let flush = |line: &mut String, out: &mut Vec<String>| {
        // A bare address goes from its scheme to the next space, as lyricad's `cleanLine` drops it.
        let words =
            line.split_whitespace().map(|w| ["https://", "http://"].iter().filter_map(|s| w.find(s)).min().map_or(w, |at| &w[..at]));
        let t = words.filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
        if !t.is_empty() {
            out.push(t);
        }
        line.clear();
    };
    for ev in Parser::new_ext(markdown, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS) {
        // A list item's own words have no paragraph: what is nested under them starts a new line.
        if let Event::Start(Tag::List(_) | Tag::CodeBlock(_) | Tag::Table(_) | Tag::HtmlBlock | Tag::BlockQuote(_) | Tag::Heading { .. }) =
            ev
        {
            flush(&mut line, &mut out);
        }
        match ev {
            Event::Start(Tag::Link { link_type: LinkType::Autolink | LinkType::Email, .. }) => {
                skip += 1;
                autolink = true;
            }
            Event::End(TagEnd::Link) if autolink => {
                skip = skip.saturating_sub(1);
                autolink = false;
            }
            Event::Start(Tag::CodeBlock(_) | Tag::Table(_) | Tag::Image { .. } | Tag::HtmlBlock) => skip += 1,
            Event::End(TagEnd::CodeBlock | TagEnd::Table | TagEnd::Image | TagEnd::HtmlBlock) => skip = skip.saturating_sub(1),
            _ if skip > 0 => {}
            Event::Text(t) | Event::Code(t) => line.push_str(&t),
            Event::SoftBreak => line.push(' '),
            Event::HardBreak => flush(&mut line, &mut out),
            Event::End(TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::Item | TagEnd::BlockQuote(_)) => flush(&mut line, &mut out),
            _ => {}
        }
    }
    flush(&mut line, &mut out);
    out.join("\n")
}

/// A sentence and the paragraph it is in.
#[derive(Debug, PartialEq)]
pub struct Sentence {
    pub text: String,
    pub paragraph: usize,
}

/// Speakable text cut into sentences, in English and Mandarin.
pub fn sentences(text: &str) -> Vec<Sentence> {
    let mut out = Vec::new();
    for (paragraph, line) in text.lines().enumerate() {
        for s in split(line) {
            for piece in cut(&s) {
                out.push(Sentence { text: piece, paragraph });
            }
        }
    }
    out
}

/// One pass over the line: a sentence ends after `.!?…` (with any closing
/// quotes or brackets) before a space or the end, or after `。！？；`.
fn split(line: &str) -> Vec<String> {
    let chars: Vec<char> = line.chars().collect();
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let western = matches!(c, '.' | '!' | '?' | '…');
        if western || matches!(c, '。' | '！' | '？' | '；') {
            let mut j = i + 1;
            while j < chars.len() && (matches!(chars[j], '.' | '!' | '?' | '…' | '。' | '！' | '？' | '；')) {
                j += 1;
            }
            while j < chars.len() && matches!(chars[j], '"' | '\'' | '”' | '’' | ')' | ']' | '）' | '」' | '』') {
                j += 1;
            }
            if !western || j == chars.len() || chars[j].is_whitespace() {
                let s: String = chars[start..j].iter().collect();
                if !s.trim().is_empty() {
                    out.push(s.trim().to_string());
                }
                start = j;
            }
            i = j;
        } else {
            i += 1;
        }
    }
    let rest: String = chars[start..].iter().collect();
    if !rest.trim().is_empty() {
        out.push(rest.trim().to_string());
    }
    out
}

/// A sentence longer than PIECE, cut at a comma, else a space.
fn cut(s: &str) -> Vec<String> {
    let all: Vec<char> = s.chars().collect();
    let mut out = Vec::new();
    // One cursor over the sentence: each piece is looked at once.
    let mut at = 0;
    while all.len() - at > PIECE {
        let head = &all[at..at + PIECE];
        let comma = (0..PIECE - 1).rev().find(|&k| (head[k] == ',' && head[k + 1] == ' ') || head[k] == '，' || head[k] == '、');
        let space = (0..PIECE).rev().find(|&k| head[k] == ' ');
        let end = match (comma, space) {
            (Some(k), _) if k > PIECE / 3 => k + 1,
            (_, Some(k)) if k > PIECE / 3 => k,
            _ => PIECE,
        };
        out.push(head[..end].iter().collect::<String>().trim().to_string());
        at += end;
        while at < all.len() && all[at].is_whitespace() {
            at += 1;
        }
    }
    let rest: String = all[at..].iter().collect::<String>().trim_end().to_string();
    if !rest.is_empty() {
        out.push(rest);
    }
    out
}

/// How many sentences from `from` go in one request: the first alone, then
/// those of one paragraph in one language up to the group's length.
pub fn piece(list: &[Sentence], from: usize) -> usize {
    if from == 0 {
        return list.len().min(1);
    }
    let Some(head) = list.get(from) else { return 0 };
    let lang = language_of(&head.text);
    let most = if lang == "zh" { GROUP_ZH } else { GROUP_EN };
    let mut n = 1;
    let mut length = head.text.chars().count();
    while let Some(next) = list.get(from + n) {
        let l = next.text.chars().count();
        if next.paragraph != head.paragraph || language_of(&next.text) != lang || length + 1 + l > most {
            break;
        }
        length += 1 + l;
        n += 1;
    }
    n
}

/// The words of `n` sentences read as one piece: English joined with spaces, Mandarin without.
pub fn piece_text(list: &[Sentence], from: usize, n: usize) -> String {
    let parts: Vec<&str> = list[from..from + n].iter().map(|s| s.text.as_str()).collect();
    parts.join(if parts.first().is_some_and(|p| language_of(p) == "zh") { "" } else { " " })
}

/// Who reads, and how.
#[derive(Clone)]
pub struct Voice {
    pub host: Host,
    pub model: String,
    /// The voices the model has: `(id, language)`.
    pub voices: Vec<(String, String)>,
    /// The chosen voice per language.
    pub chosen: BTreeMap<String, String>,
    pub speed: Option<f32>,
}

impl Voice {
    /// The chosen voice for the language, else the model's first in it, else its first.
    fn for_language(&self, lang: &str) -> Option<String> {
        self.chosen
            .get(lang)
            .cloned()
            .or_else(|| self.voices.iter().find(|(_, l)| l == lang).map(|(v, _)| v.clone()))
            .or_else(|| self.voices.first().map(|(v, _)| v.clone()))
    }
}

/// The samples waiting for the sound server, and whether the last has come.
#[derive(Default)]
pub(crate) struct Pcm {
    bytes: VecDeque<u8>,
    done: bool,
}

/// Reads `markdown` aloud; returns when it has played out, or with the
/// first error. Aborting the task stops the reading.
pub async fn read_aloud(voice: Voice, markdown: String) -> Result<()> {
    read_with(voice, markdown, play).await
}

/// The player task, stopped when the reading is: a dropped `JoinHandle`
/// only detaches its task, so Stop and Lock would leave it playing.
struct Player(tokio::task::JoinHandle<Result<()>>);

impl Drop for Player {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(crate) async fn read_with<P, F>(voice: Voice, markdown: String, play: P) -> Result<()>
where
    P: FnOnce(Arc<Mutex<Pcm>>) -> F,
    F: std::future::Future<Output = Result<()>> + Send + 'static,
{
    let list = sentences(&speakable(&markdown));
    if list.is_empty() {
        return Ok(());
    }
    let pcm = Arc::new(Mutex::new(Pcm::default()));
    let mut player = Player(tokio::spawn(play(pcm.clone())));
    let fetched = async {
        let mut from = 0;
        // A player that stopped (no sound server) ends the reading.
        while from < list.len() && !player.0.is_finished() {
            let n = piece(&list, from);
            let text = piece_text(&list, from, n);
            let mut body = json!({ "model": voice.model, "input": text, "response_format": "pcm" });
            if let Some(v) = voice.for_language(language_of(&text)) {
                body["voice"] = json!(v);
            }
            if let Some(s) = voice.speed {
                body["speed"] = json!(s);
            }
            let mut stream = voice.host.speak(body).await?.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(|_| anyhow::anyhow!("The host stopped sending speech."))?;
                pcm.lock().unwrap_or_else(|p| p.into_inner()).bytes.extend(chunk.iter());
            }
            from += n;
        }
        anyhow::Ok(())
    }
    .await;
    pcm.lock().unwrap_or_else(|p| p.into_inner()).done = true;
    fetched?;
    (&mut player.0).await.unwrap_or(Ok(()))
}

/// One playback stream on the sound server, fed from `pcm` until it is
/// done and empty. Silence fills a wait for the next piece.
async fn play(pcm: Arc<Mutex<Pcm>>) -> Result<()> {
    use pulseaudio::AsPlaybackSource;
    use pulseaudio::protocol;
    let none = || anyhow::anyhow!("No sound server found. Start PipeWire or PulseAudio, then press Read aloud again.");
    let socket = pulseaudio::socket_path_from_env().ok_or_else(none)?;
    let socket = std::os::unix::net::UnixStream::connect(socket).map_err(|_| none())?;
    let client = pulseaudio::Client::new_unix(c"Lyrica Local", socket, crate::sound_cookie()).map_err(|_| none())?;
    let params = protocol::PlaybackStreamParams {
        sample_spec: protocol::SampleSpec { format: protocol::SampleFormat::S16Le, channels: 1, sample_rate: RATE },
        channel_map: protocol::ChannelMap::mono(),
        cvolume: Some(protocol::ChannelVolume::norm(1)),
        sink_name: Some(protocol::DEFAULT_SINK.to_owned()),
        ..Default::default()
    };
    let feed = pcm.clone();
    let callback = move |buf: &mut [u8]| {
        let mut p = feed.lock().unwrap_or_else(|p| p.into_inner());
        if p.bytes.is_empty() && p.done {
            return 0;
        }
        // Whole samples only; a wait for the next piece plays as silence.
        let n = (p.bytes.len().min(buf.len())) & !1;
        for (b, x) in buf.iter_mut().zip(p.bytes.drain(..n)) {
            *b = x;
        }
        buf[n..].fill(0);
        buf.len()
    };
    let stream = client.create_playback_stream(params, callback.as_playback_source()).await.map_err(|_| none())?;
    // Deleted on the way out, so a stopped reading stops at once.
    struct Delete(Option<pulseaudio::PlaybackStream>);
    impl Drop for Delete {
        fn drop(&mut self) {
            if let Some(s) = self.0.take() {
                tokio::spawn(async move {
                    let _ = s.delete().await;
                });
            }
        }
    }
    let stream = Delete(Some(stream));
    if let Some(s) = &stream.0 {
        let _ = s.play_all().await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_words_are_read() {
        let md = "# Title\n\nSee [the docs](https://x.org/a) and `cargo`.\n\n```rust\nfn main() {}\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two ![pic](p.png)\n\n<div>html</div>\n";
        assert_eq!(speakable(md), "Title\nSee the docs and cargo.\none\ntwo");
        let nested =
            "- Install the app\n  - Open settings\n- Done\n\nSee <https://example.org/x> or https://example.com/a?b=1&c=2 for more.\n";
        assert_eq!(speakable(nested), "Install the app\nOpen settings\nDone\nSee or for more.");
    }

    #[test]
    fn sentences_split_in_english_and_mandarin_and_group_after_the_first() {
        let list = sentences("Hi there. It works! \"Quoted.\" Pi is 3.5 today\n你好。今天很好！");
        let texts: Vec<&str> = list.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(texts, ["Hi there.", "It works!", "\"Quoted.\"", "Pi is 3.5 today", "你好。", "今天很好！"]);
        assert_eq!(piece(&list, 0), 1, "the first goes alone");
        assert_eq!(piece(&list, 1), 3, "the rest of its paragraph, in one language");
        assert_eq!(piece_text(&list, 4, piece(&list, 4)), "你好。今天很好！");
    }

    #[test]
    fn a_long_sentence_is_cut_at_a_comma_and_the_scan_stays_linear() {
        let long = format!("{}, {}", "word ".repeat(100).trim(), "more ".repeat(60).trim());
        let list = sentences(&long);
        assert!(list.len() >= 2 && list.iter().all(|s| s.text.chars().count() <= PIECE), "{list:?}");
        // Crafted outside text: a run of marks, read once.
        let crafted = "!".repeat(64 << 10);
        let t = std::time::Instant::now();
        let _ = sentences(&crafted);
        assert!(t.elapsed() < std::time::Duration::from_secs(1));
    }
}
