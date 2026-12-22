//! Clips and sound in the viewer. The file is read from the store in
//! pieces (never decrypted whole): MP4 with H.264 video through `mp4` and
//! `openh264`; sound (MP3, AAC, FLAC, Ogg Vorbis, WAV, a clip's track)
//! through `symphonia`, played through the desktop's sound server over its
//! PulseAudio socket (PipeWire serves it too) in pure Rust. Frames and
//! samples live in memory only. The wall clock leads; sound and pictures
//! follow it.

use std::collections::{BinaryHeap, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::ops::Deref;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use egui::{ColorImage, RichText, TextureHandle, TextureOptions, Ui, vec2};
use symphonia::core::audio::GenericAudioBufferRef;
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, SeekMode, SeekTo, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::units::Time;
use zeroize::Zeroizing;

use super::widgets as w;
use crate::state::Store;
use crate::theme;

/// Bytes read from the store at a time.
const PIECE: usize = 256 * 1024;
/// The most frames a clip's times are listed for (three days at 60 a
/// second): a damaged or crafted file can claim billions.
const MAX_SAMPLES: u32 = 1 << 24;
/// Sound decoded ahead of the speaker, in seconds.
const AHEAD: f32 = 1.0;

// ---- Reading the store in pieces --------------------------------------------

/// A store file as `Read + Seek`, decrypting one piece at a time.
pub struct StoreReader<S = Arc<Store>> {
    store: S,
    blob: String,
    len: u64,
    pos: u64,
    piece: (u64, Zeroizing<Vec<u8>>),
}

impl<S: Deref<Target = Store>> StoreReader<S> {
    pub fn open(store: S, path: &str) -> anyhow::Result<Self> {
        let blob = store.state().files.get(path).map(|e| e.blob.clone()).ok_or_else(|| anyhow::anyhow!("No file {path}"))?;
        let len = store.vault.blob_len(&blob)?;
        Ok(StoreReader { store, blob, len, pos: 0, piece: (0, Zeroizing::new(Vec::new())) })
    }
}

impl<S: Deref<Target = Store>> Read for StoreReader<S> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.len || out.is_empty() {
            return Ok(0);
        }
        let (start, ref data) = self.piece;
        if self.pos < start || self.pos >= start + data.len() as u64 {
            let want = PIECE.min((self.len - self.pos) as usize);
            let data = self.store.vault.read_blob_range(&self.blob, self.pos, want).map_err(std::io::Error::other)?;
            self.piece = (self.pos, data);
        }
        let (start, ref data) = self.piece;
        let at = (self.pos - start) as usize;
        let n = out.len().min(data.len() - at);
        out[..n].copy_from_slice(&data[at..at + n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl<S> Seek for StoreReader<S> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let pos = match to {
            SeekFrom::Start(p) => p as i128,
            SeekFrom::End(d) => self.len as i128 + d as i128,
            SeekFrom::Current(d) => self.pos as i128 + d as i128,
        };
        if pos < 0 {
            return Err(std::io::Error::other("seek before the start"));
        }
        self.pos = pos as u64;
        Ok(self.pos)
    }
}

impl MediaSource for StoreReader {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

// ---- The clock ----------------------------------------------------------------

#[derive(Default)]
struct Clock {
    /// Set while playing: the instant `at` was reached.
    since: Option<Instant>,
    at: f64,
}

impl Clock {
    fn now(&self) -> f64 {
        self.at + self.since.map_or(0.0, |s| s.elapsed().as_secs_f64())
    }
    fn set(&mut self, t: f64, playing: bool) {
        self.at = t;
        self.since = playing.then(Instant::now);
    }
}

struct Shared {
    clock: Mutex<Clock>,
    /// Bumped on every seek: work for an older one is dropped.
    epoch: AtomicU64,
    volume: Mutex<f32>,
    muted: AtomicBool,
    frame: Mutex<Option<ColorImage>>,
    pcm: Mutex<VecDeque<f32>>,
    ctx: egui::Context,
}

impl Shared {
    fn now(&self) -> f64 {
        self.clock.lock().unwrap_or_else(|p| p.into_inner()).now()
    }
    fn playing(&self) -> bool {
        self.clock.lock().unwrap_or_else(|p| p.into_inner()).since.is_some()
    }
}

enum Cmd {
    Seek(f64),
}

/// What the viewer shows about a clip or sound file once it's read.
#[derive(Clone, Default)]
pub struct Facts {
    pub duration: f64,
    /// As shown, upright.
    pub size: Option<(u32, u32)>,
    /// Quarter turns clockwise its frames are shown at.
    turns: usize,
    pub sound: bool,
}

pub struct Player {
    shared: Arc<Shared>,
    video: Option<Sender<Cmd>>,
    audio: Option<Sender<Cmd>>,
    speaker: Option<tokio::sync::mpsc::UnboundedSender<Speaker>>,
    pub facts: Option<Result<Facts, String>>,
    facts_rx: Receiver<Result<Facts, String>>,
    texture: Option<TextureHandle>,
    ended: bool,
}

enum Speaker {
    Pause,
    Play,
    Flush,
}

impl Drop for Player {
    fn drop(&mut self) {
        // The workers stop when their channels close; bump the epoch so a
        // worker mid-wait notices at once.
        self.shared.epoch.fetch_add(1, Ordering::SeqCst);
        self.shared.pcm.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }
}

impl Player {
    pub fn open(ctx: &egui::Context, rt: &tokio::runtime::Handle, store: Arc<Store>, path: &str) -> Player {
        let shared = Arc::new(Shared {
            clock: Mutex::new(Clock::default()),
            epoch: AtomicU64::new(0),
            volume: Mutex::new(1.0),
            muted: AtomicBool::new(false),
            frame: Mutex::new(None),
            pcm: Mutex::new(VecDeque::new()),
            ctx: ctx.clone(),
        });
        let (facts_tx, facts_rx) = channel();
        let (video, video_rx) = channel();
        let (audio, audio_rx) = channel();
        let (speaker, speaker_rx) = tokio::sync::mpsc::unbounded_channel();
        // Reading the file's headers can take a while: off the window's thread.
        let (sh, rt, path) = (shared.clone(), rt.clone(), path.to_string());
        std::thread::spawn(move || {
            let is_mp4 = matches!(ext(&path).as_str(), "mp4" | "m4v" | "mov");
            let mut has_video = false;
            let mut facts = Facts::default();
            if is_mp4 {
                match StoreReader::open(store.clone(), &path).and_then(probe_video) {
                    Ok(v) => {
                        facts.duration = v.duration;
                        let (w, h) = v.size;
                        facts.size = Some(if v.turns % 2 == 1 { (h, w) } else { (w, h) });
                        facts.turns = v.turns;
                        let sh = sh.clone();
                        std::thread::spawn(move || video_worker(v, video_rx, sh));
                        has_video = true;
                    }
                    Err(e) => {
                        let _ = facts_tx.send(Err(e.to_string()));
                    }
                }
            }
            let mut has_audio = false;
            match StoreReader::open(store, &path).map_err(|e| e.to_string()).and_then(|r| probe_audio(r, &path)) {
                Ok(a) => {
                    facts.sound = true;
                    facts.duration = facts.duration.max(a.duration);
                    let (rate, channels) = (a.rate, a.channels);
                    let worker = sh.clone();
                    std::thread::spawn(move || audio_worker(a, audio_rx, worker));
                    rt.spawn(speaker_task(sh.clone(), rate, channels, speaker_rx));
                    has_audio = true;
                }
                Err(e) if !has_video => {
                    let _ = facts_tx.send(Err(e));
                }
                Err(_) => {}
            }
            if has_video || has_audio {
                let _ = facts_tx.send(Ok(facts));
            }
            sh.ctx.request_repaint();
        });
        Player {
            shared,
            video: Some(video),
            audio: Some(audio),
            speaker: Some(speaker),
            facts: None,
            facts_rx,
            texture: None,
            ended: false,
        }
    }

    pub fn playing(&self) -> bool {
        self.shared.playing()
    }

    pub fn toggle(&mut self) {
        let duration = self.duration();
        let mut c = self.shared.clock.lock().unwrap_or_else(|p| p.into_inner());
        let now = c.now();
        if c.since.is_some() {
            c.set(now, false);
            self.send_speaker(Speaker::Pause);
        } else {
            drop(c);
            if self.ended || now >= duration {
                self.seek(0.0);
            }
            self.ended = false;
            let mut c = self.shared.clock.lock().unwrap_or_else(|p| p.into_inner());
            let now = c.now();
            c.set(now, true);
            self.send_speaker(Speaker::Play);
        }
        self.shared.ctx.request_repaint();
    }

    pub fn seek(&mut self, t: f64) {
        let playing = self.playing();
        self.shared.epoch.fetch_add(1, Ordering::SeqCst);
        self.shared.pcm.lock().unwrap_or_else(|p| p.into_inner()).clear();
        self.shared.clock.lock().unwrap_or_else(|p| p.into_inner()).set(t, playing);
        self.send_speaker(Speaker::Flush);
        for tx in [&self.video, &self.audio].into_iter().flatten() {
            let _ = tx.send(Cmd::Seek(t));
        }
        self.ended = false;
    }

    fn send_speaker(&self, s: Speaker) {
        if let Some(tx) = &self.speaker {
            let _ = tx.send(s);
        }
    }

    fn duration(&self) -> f64 {
        match &self.facts {
            Some(Ok(f)) => f.duration,
            _ => 0.0,
        }
    }

    fn receive(&mut self, ctx: &egui::Context) {
        loop {
            match self.facts_rx.try_recv() {
                Ok(f) => {
                    if self.facts.as_ref().is_none_or(|had| had.is_err() || f.is_ok()) {
                        self.facts = Some(f);
                    }
                }
                // The file's reader stopped without a word: it failed.
                Err(std::sync::mpsc::TryRecvError::Disconnected) if self.facts.is_none() => {
                    self.facts = Some(Err(super::viewer::STOPPED.into()));
                }
                Err(_) => break,
            }
        }
        if let Some(img) = self.shared.frame.lock().unwrap_or_else(|p| p.into_inner()).take() {
            match &mut self.texture {
                Some(t) => t.set(img, TextureOptions::LINEAR),
                None => self.texture = Some(ctx.load_texture("clip-frame", img, TextureOptions::LINEAR)),
            }
        }
        let d = self.duration();
        if self.playing() && d > 0.0 && self.shared.now() >= d {
            self.shared.clock.lock().unwrap_or_else(|p| p.into_inner()).set(d, false);
            self.send_speaker(Speaker::Pause);
            self.ended = true;
        }
    }
}

fn ext(path: &str) -> String {
    path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default()
}

/// `0:07`, `1:03:09`: the web's clip length.
pub fn clock(t: f64) -> String {
    let s = t.max(0.0) as u64;
    if s >= 3600 { format!("{}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60) } else { format!("{}:{:02}", s / 60, s % 60) }
}

// ---- Video ----------------------------------------------------------------------

struct Video {
    mp4: mp4::Mp4Reader<StoreReader>,
    track: u32,
    timescale: f64,
    count: u32,
    sps: Vec<u8>,
    pps: Vec<u8>,
    /// Sync samples (1-based ids), for seeking.
    sync: Vec<u32>,
    /// Each sample's decode time, in seconds.
    times: Vec<f64>,
    duration: f64,
    size: (u32, u32),
    turns: usize,
}

/// The quarter turns clockwise a track header's matrix (its a, b, c and d)
/// asks its frames to be shown at: a phone held upright films on its side.
fn turns(matrix: [i32; 4]) -> usize {
    match matrix.map(i32::signum) {
        [0, 1, -1, 0] => 1,
        [-1, 0, 0, -1] => 2,
        [0, -1, 1, 0] => 3,
        _ => 0,
    }
}

fn probe_video(r: StoreReader) -> anyhow::Result<Video> {
    let len = r.len;
    let mp4 = mp4::Mp4Reader::read_header(r, len)?;
    let (id, t) = mp4
        .tracks()
        .iter()
        .find(|(_, t)| matches!(t.media_type(), Ok(mp4::MediaType::H264)))
        .ok_or_else(|| anyhow::anyhow!("No preview for this kind of file."))?;
    let track = *id;
    let stbl = &t.trak.mdia.minf.stbl;
    let m = &t.trak.tkhd.matrix;
    let count = t.sample_count().min(MAX_SAMPLES);
    let mut times = Vec::new();
    let mut at = 0u64;
    for e in &stbl.stts.entries {
        for _ in 0..e.sample_count.min(count - times.len() as u32) {
            times.push(at as f64 / f64::from(t.timescale().max(1)));
            at += u64::from(e.sample_delta);
        }
    }
    Ok(Video {
        track,
        timescale: f64::from(t.timescale().max(1)),
        count,
        sps: t.sequence_parameter_set()?.to_vec(),
        pps: t.picture_parameter_set()?.to_vec(),
        sync: stbl.stss.as_ref().map(|s| s.entries.clone()).unwrap_or_default(),
        times,
        duration: t.duration().as_secs_f64(),
        size: (u32::from(t.width()), u32::from(t.height())),
        turns: turns([m.a, m.b, m.c, m.d]),
        mp4,
    })
}

/// AVCC (length-prefixed NAL units) to Annex B (start codes), as OpenH264 reads.
fn annex_b(sample: &[u8], out: &mut Vec<u8>) {
    let mut i = 0;
    while i + 4 <= sample.len() {
        let n = u32::from_be_bytes([sample[i], sample[i + 1], sample[i + 2], sample[i + 3]]) as usize;
        i += 4;
        let Some(nal) = sample.get(i..i + n) else { break };
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(nal);
        i += n;
    }
}

/// OpenH264 without its flush after every packet, which drops B-frames
/// (frames wait in its reorder buffer until a later packet frees them).
fn decoder() -> Result<openh264::decoder::Decoder, openh264::Error> {
    use openh264::decoder::{Decoder, DecoderConfig, Flush};
    Decoder::with_api_config(openh264::OpenH264API::from_source(), DecoderConfig::new().flush_after_decode(Flush::NoFlush))
}

struct Playhead {
    decoder: openh264::decoder::Decoder,
    headers: Vec<u8>,
    /// The next sample to feed (1-based).
    next: u32,
    epoch: u64,
    /// Presentation times of samples fed and not yet shown, smallest first.
    pending: BinaryHeap<std::cmp::Reverse<u64>>,
    skip_before: f64,
    /// A frame shown since the last seek: while paused, one is enough.
    shown: bool,
    flushed: bool,
    rgba: Vec<u8>,
}

impl Playhead {
    /// From the sync sample at or before `t`, with a fresh decoder.
    fn restart(&mut self, v: &Video, sh: &Shared, t: f64) {
        let target = v.times.partition_point(|&x| x <= t).max(1) as u32;
        self.next = v.sync.iter().copied().filter(|&s| s <= target).max().unwrap_or(1);
        self.pending.clear();
        self.skip_before = t;
        self.shown = false;
        self.flushed = false;
        self.epoch = sh.epoch.load(Ordering::SeqCst);
        if let Ok(d) = decoder() {
            self.decoder = d;
        }
        let _ = self.decoder.decode(&self.headers);
    }
}

/// Shows a decoded frame at its moment on the clock (at once while paused
/// and nothing is shown yet). Gives up when a seek or a close moves on.
fn present(yuv: &openh264::decoder::DecodedYUV<'_>, t: f64, ph: &mut PlayheadView<'_>, sh: &Shared) {
    use openh264::formats::YUVSource;
    if t + 1e-3 < *ph.skip_before {
        return;
    }
    let (w, h) = yuv.dimensions();
    ph.rgba.resize(w * h * 4, 0);
    yuv.write_rgba8(ph.rgba);
    let img = ColorImage::from_rgba_unmultiplied([w, h], ph.rgba);
    loop {
        if sh.epoch.load(Ordering::SeqCst) != ph.epoch {
            return;
        }
        let wait = t - sh.now();
        if wait <= 0.0 || (!sh.playing() && !*ph.shown) {
            *sh.frame.lock().unwrap_or_else(|p| p.into_inner()) = Some(img);
            *ph.shown = true;
            sh.ctx.request_repaint();
            return;
        }
        std::thread::sleep(Duration::from_secs_f64(wait.min(0.02)));
    }
}

/// The parts of a `Playhead` that `present` changes, borrowed apart from
/// its decoder (whose frame `present` reads).
struct PlayheadView<'a> {
    rgba: &'a mut Vec<u8>,
    shown: &'a mut bool,
    skip_before: &'a f64,
    epoch: u64,
}

fn video_worker(mut v: Video, cmds: Receiver<Cmd>, sh: Arc<Shared>) {
    let Ok(decoder) = decoder() else { return };
    let mut headers = Vec::new();
    for ps in [&v.sps, &v.pps] {
        headers.extend_from_slice(&[0, 0, 0, 1]);
        headers.extend_from_slice(ps);
    }
    let mut ph = Playhead {
        decoder,
        headers,
        next: 1,
        epoch: 0,
        pending: BinaryHeap::new(),
        skip_before: 0.0,
        shown: false,
        flushed: false,
        rgba: Vec::new(),
    };
    ph.restart(&v, &sh, 0.0);
    let mut nal = Vec::new();
    loop {
        loop {
            match cmds.try_recv() {
                Ok(Cmd::Seek(t)) => ph.restart(&v, &sh, t),
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => return,
            }
        }
        let at_end = ph.next > v.count;
        if at_end && !ph.flushed {
            // The frames still in the reorder buffer.
            ph.flushed = true;
            let Playhead { decoder, pending, rgba, shown, skip_before, epoch, .. } = &mut ph;
            if let Ok(rest) = decoder.flush_remaining() {
                for yuv in rest {
                    let Some(std::cmp::Reverse(due)) = pending.pop() else { break };
                    let mut view = PlayheadView { rgba, shown, skip_before, epoch: *epoch };
                    present(&yuv, due as f64 / v.timescale, &mut view, &sh);
                }
            }
            continue;
        }
        if at_end || (!sh.playing() && ph.shown) {
            match cmds.recv_timeout(Duration::from_millis(50)) {
                Ok(Cmd::Seek(t)) => ph.restart(&v, &sh, t),
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
                Err(_) => {}
            }
            continue;
        }
        let id = ph.next;
        ph.next += 1;
        let Ok(Some(sample)) = v.mp4.read_sample(v.track, id) else { continue };
        let pts = (sample.start_time as i64 + i64::from(sample.rendering_offset)).max(0) as u64;
        ph.pending.push(std::cmp::Reverse(pts));
        nal.clear();
        annex_b(&sample.bytes, &mut nal);
        let Playhead { decoder, pending, rgba, shown, skip_before, epoch, .. } = &mut ph;
        let Ok(Some(yuv)) = decoder.decode(&nal) else { continue };
        let Some(std::cmp::Reverse(due)) = pending.pop() else { continue };
        let mut view = PlayheadView { rgba, shown, skip_before, epoch: *epoch };
        present(&yuv, due as f64 / v.timescale, &mut view, &sh);
    }
}

// ---- Sound ----------------------------------------------------------------------

struct Audio {
    format: Box<dyn symphonia::core::formats::FormatReader>,
    decoder: Box<dyn symphonia::core::codecs::audio::AudioDecoder>,
    track: u32,
    rate: u32,
    channels: usize,
    duration: f64,
}

fn probe_audio(r: StoreReader, path: &str) -> Result<Audio, String> {
    let no = || "No preview for this kind of file.".to_string();
    let mss = MediaSourceStream::new(Box::new(r), Default::default());
    let mut hint = Hint::new();
    hint.with_extension(&ext(path));
    let format =
        symphonia::default::get_probe().probe(&hint, mss, FormatOptions::default(), MetadataOptions::default()).map_err(|_| no())?;
    let track = format.default_track(TrackType::Audio).ok_or_else(no)?;
    let Some(symphonia::core::codecs::CodecParameters::Audio(params)) = track.codec_params.as_ref() else {
        return Err(no());
    };
    let rate = params.sample_rate.ok_or_else(no)?;
    let channels = params.channels.as_ref().map(|c| c.count()).unwrap_or(2).clamp(1, 8);
    let duration = match (track.num_frames, track.time_base) {
        (Some(n), Some(tb)) => tb.calc_time(symphonia::core::units::Timestamp::from(n as i64)).map_or(0.0, |t| t.as_secs_f64()),
        _ => 0.0,
    };
    let id = track.id;
    let decoder = symphonia::default::get_codecs().make_audio_decoder(params, &AudioDecoderOptions::default()).map_err(|_| no())?;
    Ok(Audio { format, decoder, track: id, rate, channels, duration })
}

fn audio_worker(mut a: Audio, cmds: Receiver<Cmd>, sh: Arc<Shared>) {
    let cap = (a.rate as f32 * a.channels as f32 * AHEAD) as usize;
    let mut epoch = sh.epoch.load(Ordering::SeqCst);
    let mut skip_before = 0.0;
    let mut samples: Vec<f32> = Vec::new();
    loop {
        match cmds.try_recv() {
            Ok(Cmd::Seek(t)) => {
                epoch = sh.epoch.load(Ordering::SeqCst);
                let _ = a.format.seek(
                    SeekMode::Accurate,
                    SeekTo::Time { time: Time::try_from_secs_f64(t).unwrap_or_default(), track_id: Some(a.track) },
                );
                a.decoder.reset();
                skip_before = t;
                continue;
            }
            Err(std::sync::mpsc::TryRecvError::Disconnected) => return,
            Err(_) => {}
        }
        if sh.pcm.lock().map(|p| p.len() >= cap).unwrap_or(true) {
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        let packet = match a.format.next_packet() {
            Ok(Some(p)) => p,
            Ok(None) | Err(_) => {
                // The end: wait for a seek.
                match cmds.recv() {
                    Ok(Cmd::Seek(t)) => {
                        epoch = sh.epoch.load(Ordering::SeqCst);
                        let _ = a.format.seek(
                            SeekMode::Accurate,
                            SeekTo::Time { time: Time::try_from_secs_f64(t).unwrap_or_default(), track_id: Some(a.track) },
                        );
                        a.decoder.reset();
                        skip_before = t;
                        continue;
                    }
                    Err(_) => return,
                }
            }
        };
        if packet.track_id != a.track {
            continue;
        }
        let Ok(buf) = a.decoder.decode(&packet) else { continue };
        let start = a
            .format
            .tracks()
            .iter()
            .find(|t| t.id == a.track)
            .and_then(|t| t.time_base)
            .and_then(|tb| tb.calc_time(packet.pts))
            .map(|t| t.as_secs_f64());
        if start.is_some_and(|s| s + 0.05 < skip_before) {
            continue;
        }
        samples.clear();
        copy_interleaved(&buf, &mut samples, a.channels);
        if sh.epoch.load(Ordering::SeqCst) == epoch {
            sh.pcm.lock().unwrap_or_else(|p| p.into_inner()).extend(samples.iter().copied());
        }
    }
}

fn copy_interleaved(buf: &GenericAudioBufferRef<'_>, out: &mut Vec<f32>, channels: usize) {
    let n = buf.samples_interleaved();
    out.resize(n, 0.0);
    buf.copy_to_slice_interleaved(&mut out[..]);
    let have = buf.spec().channels().count().max(1);
    if have != channels {
        // Keep the first `channels` of each frame (a stream's layout changed).
        let frames: Vec<f32> = out.chunks(have).flat_map(|f| (0..channels).map(move |c| f.get(c).copied().unwrap_or(0.0))).collect();
        *out = frames;
    }
}

/// The sound server: one playback stream, fed from the decoded samples.
async fn speaker_task(sh: Arc<Shared>, rate: u32, channels: usize, mut cmds: tokio::sync::mpsc::UnboundedReceiver<Speaker>) {
    use pulseaudio::protocol;
    let cookie = crate::sound_cookie();
    let Some(socket) = pulseaudio::socket_path_from_env() else { return };
    let Ok(socket) = std::os::unix::net::UnixStream::connect(socket) else { return };
    let Ok(client) = pulseaudio::Client::new_unix(c"Lyrica Local", socket, cookie) else { return };
    let map = match channels {
        1 => protocol::ChannelMap::mono(),
        _ => protocol::ChannelMap::stereo(),
    };
    let out_channels = channels.min(2);
    let params = protocol::PlaybackStreamParams {
        sample_spec: protocol::SampleSpec { format: protocol::SampleFormat::Float32Le, channels: out_channels as u8, sample_rate: rate },
        channel_map: map,
        cvolume: Some(protocol::ChannelVolume::norm(out_channels as u8)),
        sink_name: Some(protocol::DEFAULT_SINK.to_owned()),
        // A tenth of a second waits in the server, not its default of two:
        // what waits there (silence, before Play) is heard first.
        buffer_attr: protocol::stream::BufferAttr { target_length: rate / 10 * out_channels as u32 * 4, ..Default::default() },
        flags: protocol::stream::StreamFlags { adjust_latency: true, start_corked: true, ..Default::default() },
        ..Default::default()
    };
    let feed = sh.clone();
    let callback = move |buf: &mut [u8]| {
        let vol = if feed.muted.load(Ordering::Relaxed) { 0.0 } else { *feed.volume.lock().unwrap_or_else(|p| p.into_inner()) };
        let mut pcm = feed.pcm.lock().unwrap_or_else(|p| p.into_inner());
        for frame in buf.chunks_exact_mut(4 * out_channels) {
            let mut take = [0f32; 2];
            if feed.playing() && pcm.len() >= channels {
                for (c, s) in pcm.drain(..channels).enumerate() {
                    if c < out_channels {
                        take[c] = s * vol;
                    }
                }
            }
            for (c, b) in frame.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                b.copy_from_slice(&take[c].to_le_bytes());
            }
        }
        buf.len()
    };
    use pulseaudio::AsPlaybackSource;
    let Ok(stream) = client.create_playback_stream(params, callback.as_playback_source()).await else { return };
    while let Some(c) = cmds.recv().await {
        let _ = match c {
            Speaker::Pause => stream.cork().await,
            Speaker::Play => stream.uncork().await,
            Speaker::Flush => stream.flush().await,
        };
    }
    let _ = stream.delete().await;
}

// ---- The controls ---------------------------------------------------------------

/// The picture (for a clip) and the web's controls under it.
pub fn ui(ui: &mut Ui, c: &crate::theme::Palette, p: &mut Player, actual: bool) {
    let ctx = ui.ctx().clone();
    p.receive(&ctx);
    let facts = match &p.facts {
        None => {
            ui.centered_and_justified(|ui| ui.spinner());
            return;
        }
        Some(Err(e)) => {
            ui.add_space(16.0);
            ui.horizontal(|ui| {
                ui.add_space(24.0);
                ui.label(w::muted(ui, e));
            });
            return;
        }
        Some(Ok(f)) => f.clone(),
    };
    if ui.input(|i| i.key_pressed(egui::Key::Space)) && ctx.memory(|m| m.focused().is_none()) {
        p.toggle();
    }
    let bar = 52.0;
    let room = ui.available_size() - vec2(48.0, bar + 16.0);
    let mut clicked = false;
    if let Some(tex) = &p.texture {
        let size = tex.resolution_vec2();
        let size = if facts.turns % 2 == 1 { size.yx() } else { size };
        let shown = if actual { size } else { size * (room.x / size.x).min(room.y / size.y).min(1.0) };
        egui::ScrollArea::both().max_height(room.y).auto_shrink([false, false]).show(ui, |ui| {
            // Centred in the room while it fits, as the web's viewer centres a clip.
            ui.add_space(((room.y - shown.y) / 2.0).max(0.0));
            ui.horizontal(|ui| {
                ui.add_space(((ui.available_width() - shown.x) / 2.0).max(0.0));
                let (rect, r) = ui.allocate_exact_size(shown, egui::Sense::click());
                clicked = r.clicked();
                // Each corner shows the frame's corner that turns onto it.
                let mut mesh = egui::Mesh::with_texture(tex.id());
                let corners = |r: egui::Rect| [r.left_top(), r.right_top(), r.right_bottom(), r.left_bottom()];
                let frame = corners(egui::Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)));
                for (i, pos) in corners(rect).into_iter().enumerate() {
                    mesh.vertices.push(egui::epaint::Vertex { pos, uv: frame[(i + 4 - facts.turns) % 4], color: egui::Color32::WHITE });
                }
                mesh.add_triangle(0, 1, 2);
                mesh.add_triangle(0, 2, 3);
                ui.painter().add(mesh);
            });
        });
    } else if facts.size.is_some() {
        ui.allocate_space(vec2(room.x, room.y.min(240.0)));
    } else {
        ui.add_space(24.0);
    }
    if clicked {
        p.toggle();
    }
    if p.playing() {
        ctx.request_repaint_after(Duration::from_millis(100));
    }

    // Play, the scrub bar with the time, mute and volume.
    ui.add_space(8.0);
    ui.horizontal(|ui| {
        ui.add_space(24.0);
        let playing = p.playing();
        if w::icon_button(ui, if playing { "pause" } else { "play" }, if playing { "Pause (Space)" } else { "Play (Space)" }).clicked() {
            p.toggle();
        }
        let now = p.shared.now().min(facts.duration);
        let time = format!("{} / {}", clock(now), clock(facts.duration));
        let time_w = 110.0;
        let vol_w = 36.0 + 90.0 + 16.0;
        let scrub_w = (ui.available_width() - time_w - vol_w - 24.0).max(80.0);
        let mut t = now;
        if w::scrub(ui, &mut t, facts.duration, scrub_w, "Position").changed() {
            p.seek(t);
        }
        ui.label(RichText::new(time).family(egui::FontFamily::Monospace).size(theme::META).color(c.muted));
        if facts.sound {
            let muted = p.shared.muted.load(Ordering::Relaxed);
            if w::icon_button(ui, if muted { "mute" } else { "speaker" }, if muted { "Unmute" } else { "Mute" }).clicked() {
                p.shared.muted.store(!muted, Ordering::Relaxed);
            }
            let mut v = f64::from(*p.shared.volume.lock().unwrap_or_else(|e| e.into_inner()));
            if w::scrub(ui, &mut v, 1.0, 90.0, "Volume").changed() {
                *p.shared.volume.lock().unwrap_or_else(|e| e.into_inner()) = v as f32;
                p.shared.muted.store(false, Ordering::Relaxed);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn avcc_becomes_annex_b() {
        let mut out = Vec::new();
        annex_b(&[0, 0, 0, 2, 0x65, 0x88, 0, 0, 0, 1, 0x41, 0, 0, 0, 9], &mut out);
        assert_eq!(out, [0, 0, 0, 1, 0x65, 0x88, 0, 0, 0, 1, 0x41]);
    }

    #[test]
    fn clip_lengths_read_as_the_web() {
        assert_eq!(clock(7.4), "0:07");
        assert_eq!(clock(63.0), "1:03");
        assert_eq!(clock(3789.0), "1:03:09");
    }
}
