"""Speed and accuracy of a dictation server, on public speech (README.md).

Asks an OpenAI-shaped /v1/audio/transcriptions as Lyrica does (a 16 kHz WAV, response_format json, the language
left out), and again with the language named. Prints one JSON line per set: the error rate, the time per clip and
how much faster than real time.
"""
import argparse
import csv
import io
import json
import re
import statistics
import tarfile
import time
import urllib.request
import uuid
from pathlib import Path

import numpy as np
import soundfile as sf
from jiwer import cer, wer
from opencc import OpenCC
from whisper_normalizer.english import EnglishTextNormalizer

LIBRISPEECH = "https://www.openslr.org/resources/12/test-clean.tar.gz"
FLEURS = "https://huggingface.co/datasets/google/fleurs/resolve/main/data/cmn_hans_cn"
RATE = 16_000

english = EnglishTextNormalizer()
simplified = OpenCC("t2s")


def mandarin(text):
    """Simplified characters, lower case, without spaces and punctuation."""
    return re.sub(r"[\W_]+", "", simplified.convert(text).lower())


def fetch(url, to):
    if not to.exists():
        part = to.with_suffix(".part")
        urllib.request.urlretrieve(url, part)
        part.rename(to)
    return to


def spread(items, n):
    """n of them, evenly spaced, so the choice is the same on every run."""
    return [items[i * len(items) // n] for i in range(min(n, len(items)))]


def read(tar, member):
    audio, rate = sf.read(io.BytesIO(tar.extractfile(member).read()), dtype="float32")
    assert rate == RATE, f"{member}: {rate} Hz"
    return audio


def librispeech(folder, n):
    with tarfile.open(fetch(LIBRISPEECH, folder / "test-clean.tar.gz")) as tar:
        lines = []
        for name in sorted(m for m in tar.getnames() if m.endswith(".trans.txt")):
            for line in tar.extractfile(name).read().decode().splitlines():
                clip, text = line.split(" ", 1)
                lines.append((f"{Path(name).parent}/{clip}.flac", text))
        return [(read(tar, name), text) for name, text in spread(lines, n)]


def fleurs(folder, n):
    index = fetch(f"{FLEURS}/test.tsv", folder / "fleurs-zh.tsv").read_text()
    # One reading of each sentence: id, file, the text as written, and more.
    rows = {row[0]: row for row in csv.reader(io.StringIO(index), delimiter="\t", quoting=csv.QUOTE_NONE)}
    with tarfile.open(fetch(f"{FLEURS}/audio/test.tar.gz", folder / "fleurs-zh.tar.gz")) as tar:
        return [(read(tar, f"test/{row[1]}"), row[2]) for row in spread(list(rows.values()), n)]


def minutes(clips, seconds):
    """Clips joined with half a second between them until they last this long, for a long dictation."""
    parts, texts, length = [], [], 0
    for audio, text in clips:
        parts += [audio, np.zeros(RATE // 2, dtype="float32")]
        texts.append(text)
        length += len(audio) + RATE // 2
        if length >= seconds * RATE:
            break
    return [(np.concatenate(parts), " ".join(texts))]


def transcribe(url, model, audio, language):
    wav = io.BytesIO()
    sf.write(wav, audio, RATE, format="WAV", subtype="PCM_16")
    edge = uuid.uuid4().hex
    fields = {"model": model, "response_format": "json", **({"language": language} if language else {})}
    body = "".join(f'--{edge}\r\ncontent-disposition: form-data; name="{k}"\r\n\r\n{v}\r\n' for k, v in fields.items()).encode()
    body += f'--{edge}\r\ncontent-disposition: form-data; name="file"; filename="clip.wav"\r\ncontent-type: audio/wav\r\n\r\n'.encode()
    body += wav.getvalue() + f"\r\n--{edge}--\r\n".encode()
    request = urllib.request.Request(f"{url}/v1/audio/transcriptions", body, {"content-type": f"multipart/form-data; boundary={edge}"})
    started = time.perf_counter()
    with urllib.request.urlopen(request, timeout=300) as answer:
        text = json.load(answer)["text"].strip()
    return text, time.perf_counter() - started


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--url", required=True, help="the server, such as http://127.0.0.1:8080")
    p.add_argument("--model", required=True, help="the model's name on that server")
    p.add_argument("--label", required=True, help="what the results call it")
    p.add_argument("--data", type=Path, default=Path("data"), help="where the speech is downloaded")
    p.add_argument("--clips", type=int, default=150)
    a = p.parse_args()
    a.data.mkdir(parents=True, exist_ok=True)
    en, zh = librispeech(a.data, a.clips), fleurs(a.data, a.clips)
    sets = [("LibriSpeech test-clean", "en", en), ("FLEURS Mandarin", "zh", zh), ("English, 5 minutes", "en", minutes(en, 300))]
    transcribe(a.url, a.model, en[0][0], None)  # the first request warms the server up
    for name, language, clips in sets:
        for named in (None, language):
            out = [transcribe(a.url, a.model, audio, named) for audio, _ in clips]
            tidy, rate = (english, wer) if language == "en" else (mandarin, cer)
            pairs = [(tidy(text), tidy(said)) for (_, text), (said, _) in zip(clips, out)]
            times = [seconds for _, seconds in out]
            print(json.dumps({
                "server": a.label, "set": name, "language": named or "left out", "clips": len(clips),
                "wer" if language == "en" else "cer": round(100 * rate([r for r, _ in pairs], [h for _, h in pairs]), 2),
                "medianSeconds": round(statistics.median(times), 3), "slowestSeconds": round(max(times), 3),
                "timesRealTime": round(sum(len(audio) for audio, _ in clips) / RATE / sum(times), 1),
                # Three, to read by eye: the speech is public.
                "samples": [{"said": said[:160], "text": clips[i][1][:160]} for i, (said, _) in list(enumerate(out))[:3]],
            }, ensure_ascii=False), flush=True)


main()
