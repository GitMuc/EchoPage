#!/usr/bin/env python3
"""
EchoPage - prepare_book.py
Non-destructive CLI tool that prepares an audiobook folder for the EchoPage PWA.
Reads audio (.m4b/.mp3/.m4a/...), optional .epub, metadata.json, and cover image
from a source folder and writes sync.json, metadata.json, cover, audio copy,
and an optional .zip bundle into a separate output directory.
"""

from __future__ import annotations

import argparse
import difflib
import json
import os
import posixpath
import re
import shutil
import sys
import time
import zipfile
from pathlib import Path
from typing import Any


def _register_nvidia_dll_dirs() -> None:
    """On Windows, expose pip-installed nvidia/*/bin CUDA DLLs to ctranslate2."""
    if os.name != "nt":
        return
    import site

    search_roots = list(site.getsitepackages())
    try:
        search_roots.append(site.getusersitepackages())
    except Exception:
        pass
    for root in search_roots:
        nvidia_dir = Path(root) / "nvidia"
        if not nvidia_dir.is_dir():
            continue
        for bin_dir in nvidia_dir.glob("*/bin"):
            if bin_dir.is_dir():
                bin_str = str(bin_dir)
                try:
                    os.add_dll_directory(bin_str)
                except OSError:
                    pass
                if bin_str not in os.environ.get("PATH", ""):
                    os.environ["PATH"] = bin_str + os.pathsep + os.environ.get("PATH", "")


_register_nvidia_dll_dirs()

import av
import ctranslate2
import numpy as np
from faster_whisper import WhisperModel
from lxml import etree, html as lxml_html

AUDIO_EXTENSIONS = {".m4b", ".mp3", ".m4a", ".aac", ".ogg", ".opus", ".flac"}
COVER_NAMES = ["cover.jpg", "cover.jpeg", "cover.png", "cover.webp"]

ABBREVIATIONS_RE = re.compile(
    r"\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|U\.S|No|Capt|Lt|Sgt|Col|Gen|Rev)\.$"
)
SENTENCE_SPLIT_RE = re.compile(
    r"(?<=[.!?])\s+(?=[\"“‘'\(\[]?[A-Z0-9])"
)


def sanitize_filename(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*]', "_", name).strip()
    return cleaned or "Audiobook"


def normalize_text(text: str) -> str:
    text = text.lower()
    text = re.sub(r"[^\w\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def split_sentences(text: str) -> list[str]:
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return []
    parts = SENTENCE_SPLIT_RE.split(text)
    sentences: list[str] = []
    for part in parts:
        p = part.strip()
        if not p:
            continue
        # Merge if previous sentence ended with a common abbreviation or current is tiny
        if sentences and (
            ABBREVIATIONS_RE.search(sentences[-1])
            or (len(p) < 4 and not re.search(r"[a-zA-Z0-9]{2,}", p))
        ):
            sentences[-1] = f"{sentences[-1]} {p}"
        else:
            sentences.append(p)
    return sentences


def find_source_files(source_dir: Path) -> dict[str, Path | None]:
    if not source_dir.is_dir():
        raise FileNotFoundError(f"Source directory not found: {source_dir}")

    audio_candidates = [
        p for p in source_dir.iterdir() if p.is_file() and p.suffix.lower() in AUDIO_EXTENSIONS
    ]
    if not audio_candidates:
        raise FileNotFoundError(
            f"No supported audio file ({', '.join(sorted(AUDIO_EXTENSIONS))}) found in {source_dir}"
        )
    # Pick the largest audio file if multiple exist
    audio_path = max(audio_candidates, key=lambda p: p.stat().st_size)

    epub_candidates = [
        p for p in source_dir.iterdir() if p.is_file() and p.suffix.lower() == ".epub"
    ]
    epub_path = epub_candidates[0] if epub_candidates else None

    metadata_path = source_dir / "metadata.json"
    if not metadata_path.is_file():
        metadata_path = None

    cover_path = None
    for cname in COVER_NAMES:
        candidate = source_dir / cname
        if candidate.is_file():
            cover_path = candidate
            break
    if cover_path is None:
        for p in source_dir.iterdir():
            if p.is_file() and p.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
                cover_path = p
                break

    return {
        "audio": audio_path,
        "epub": epub_path,
        "metadata": metadata_path,
        "cover": cover_path,
    }


def extract_epub_sentences_and_cover(
    epub_path: Path,
) -> tuple[list[str], tuple[bytes, str] | None]:
    sentences: list[str] = []
    cover_data: tuple[bytes, str] | None = None

    with zipfile.ZipFile(epub_path, "r") as zf:
        names_set = set(zf.namelist())
        if "META-INF/container.xml" not in names_set:
            raise ValueError(f"Invalid EPUB (missing META-INF/container.xml): {epub_path}")

        container_xml = etree.fromstring(zf.read("META-INF/container.xml"))
        rootfile_els = container_xml.xpath(
            "//*[local-name()='rootfile']/@full-path"
        )
        if not rootfile_els:
            raise ValueError("Invalid EPUB: cannot find OPF rootfile")
        opf_path = rootfile_els[0]
        opf_dir = posixpath.dirname(opf_path)

        opf_tree = etree.fromstring(zf.read(opf_path))
        manifest: dict[str, tuple[str, str]] = {}
        cover_id = None
        for meta in opf_tree.xpath("//*[local-name()='meta'][@name='cover']"):
            cover_id = meta.get("content")
            break

        for item in opf_tree.xpath("//*[local-name()='manifest']/*[local-name()='item']"):
            item_id = item.get("id", "")
            href = item.get("href", "")
            media_type = item.get("media-type", "")
            props = item.get("properties", "")
            full_href = posixpath.normpath(posixpath.join(opf_dir, href)) if opf_dir else href
            manifest[item_id] = (full_href, media_type)
            if cover_data is None and (
                "cover-image" in props or (cover_id and item_id == cover_id)
            ):
                if full_href in names_set and media_type.startswith("image/"):
                    ext = ".png" if "png" in media_type else ".jpg"
                    cover_data = (zf.read(full_href), ext)

        spine_ids = opf_tree.xpath(
            "//*[local-name()='spine']/*[local-name()='itemref']/@idref"
        )
        for idref in spine_ids:
            if idref not in manifest:
                continue
            href, media_type = manifest[idref]
            if href not in names_set:
                continue
            if "html" not in media_type and not href.lower().endswith((".xhtml", ".html", ".htm")):
                continue
            raw_html = zf.read(href)
            try:
                doc = lxml_html.fromstring(raw_html)
            except Exception:
                continue

            for bad in doc.xpath("//script|//style|//head|//nav"):
                bad.drop_tree()

            blocks = doc.xpath("//h1|//h2|//h3|//h4|//h5|//h6|//p|//li|//blockquote")
            # Solo i blocchi più esterni: evita di ripetere <p> dentro <li>/<blockquote>
            block_set = set(blocks)
            outer_blocks = [
                blk for blk in blocks if not any(anc in block_set for anc in blk.iterancestors())
            ]
            if blocks:
                for blk in outer_blocks:
                    txt = " ".join(blk.itertext())
                    sentences.extend(split_sentences(txt))
            else:
                txt = " ".join(doc.itertext())
                sentences.extend(split_sentences(txt))

    return sentences, cover_data


def load_metadata_and_chapters(
    audio_path: Path, metadata_path: Path | None, book_name: str
) -> tuple[dict[str, Any], float]:
    meta: dict[str, Any] = {}
    if metadata_path and metadata_path.is_file():
        meta = json.loads(metadata_path.read_text(encoding="utf-8"))

    with av.open(str(audio_path)) as container:
        duration = float(container.duration / av.time_base) if container.duration else 0.0
        av_chapters = container.chapters() if callable(container.chapters) else []

    chapters = meta.get("chapters") or []
    if not chapters and av_chapters:
        chapters = []
        for idx, ch in enumerate(av_chapters):
            tb = float(ch["time_base"]) if "time_base" in ch else 0.001
            start = round(ch["start"] * tb, 3)
            end = round(ch["end"] * tb, 3)
            title = (ch.get("metadata") or {}).get("title") or f"Chapter {idx + 1}"
            chapters.append({"id": idx, "start": start, "end": end, "title": str(title)})

    if not chapters and duration > 0:
        chapters = [{"id": 0, "start": 0.0, "end": round(duration, 3), "title": "Full Book"}]

    normalized = {
        "title": meta.get("title") or book_name,
        "authors": meta.get("authors") or ([] if not meta.get("author") else [meta["author"]]),
        "narrators": meta.get("narrators") or ([] if not meta.get("narrator") else [meta["narrator"]]),
        "series": meta.get("series") or [],
        "description": meta.get("description") or "",
        "publishedYear": meta.get("publishedYear"),
        "language": meta.get("language"),
        "duration": round(duration, 3),
        "chapters": chapters,
    }
    return normalized, duration


def init_whisper_model(
    model_name: str, device_pref: str
) -> tuple[WhisperModel, str]:
    use_cuda = device_pref == "cuda" or (
        device_pref == "auto" and ctranslate2.get_cuda_device_count() > 0
    )
    device = "cuda" if use_cuda else "cpu"
    compute_type = "float16" if device == "cuda" else "int8"

    for local_only in (False, True):
        try:
            model = WhisperModel(
                model_name,
                device=device,
                compute_type=compute_type,
                local_files_only=local_only,
            )
            return model, device
        except Exception as exc:
            if local_only:
                if device == "cuda":
                    print(f"[EchoPage] CUDA init failed ({exc}), falling back to CPU int8...")
                    return init_whisper_model(model_name, "cpu")
                raise
    raise RuntimeError("Failed to initialize WhisperModel")


def transcribe_audio_chunked(
    audio_path: Path,
    cache_path: Path,
    model_name: str,
    lang: str | None,
    device_pref: str,
    chunk_seconds: int = 300,
    max_minutes: float | None = None,
    force: bool = False,
    total_duration: float | None = None,
) -> list[dict[str, Any]]:
    # La cache vale solo se corrisponde a file, modello, lingua e chunk attuali
    cache_key: dict[str, Any] = {
        "model": model_name,
        "lang": lang,
        "chunk_seconds": chunk_seconds,
        "source": f"{audio_path.name}:{audio_path.stat().st_size}",
    }
    cache: dict[str, Any] = {"completed_until": 0.0, "segments": [], **cache_key}
    if not force and cache_path.is_file():
        try:
            loaded = json.loads(cache_path.read_text(encoding="utf-8"))
            if all(loaded.get(k) == v for k, v in cache_key.items()) and isinstance(
                loaded.get("segments"), list
            ):
                cache = loaded
                print(
                    f"[EchoPage] Resuming from cache: {len(cache['segments'])} segments "
                    f"(completed until {cache['completed_until']:.1f}s)"
                )
            else:
                print("[EchoPage] Cache incompatibile (modello/lingua/chunk/file diversi): ricalcolo.")
        except Exception:
            pass

    completed_until = float(cache.get("completed_until", 0.0))
    segments: list[dict[str, Any]] = list(cache.get("segments", []))

    max_seconds = max_minutes * 60.0 if max_minutes else None
    if max_seconds is not None and completed_until >= max_seconds - 0.5:
        print("[EchoPage] Cache already covers requested duration.")
        return [s for s in segments if s["start"] < max_seconds]

    model, active_device = init_whisper_model(model_name, device_pref)
    print(f"[EchoPage] Whisper model '{model_name}' ready on {active_device.upper()}")

    sample_rate = 16000
    chunk_samples_target = chunk_seconds * sample_rate
    resampler = av.AudioResampler(format="fltp", layout="mono", rate=sample_rate)

    buffer_list: list[np.ndarray] = []
    buffer_samples = 0
    stream_time_sec = 0.0
    effective_total = (
        min(total_duration, max_seconds)
        if (total_duration and max_seconds is not None)
        else (max_seconds if max_seconds is not None else total_duration)
    )
    processed_audio_sec = 0.0
    processed_wall_sec = 0.0

    def process_chunk(audio_arr: np.ndarray, chunk_start: float, chunk_end: float) -> None:
        nonlocal model, active_device, processed_audio_sec, processed_wall_sec
        if chunk_end <= completed_until + 0.05:
            return
        progress_str = ""
        if effective_total and effective_total > 0:
            pct = min(100.0, (chunk_start / effective_total) * 100.0)
            bar_width = 25
            filled = int(round(bar_width * (pct / 100.0)))
            bar = "█" * filled + "░" * (bar_width - filled)
            progress_str = f"[{bar}] {pct:5.1f}%"
            if processed_audio_sec > 0:
                rate = processed_wall_sec / processed_audio_sec
                remaining_sec = max(0.0, effective_total - chunk_start) * rate
                eta_min = int(remaining_sec // 60)
                eta_sec = int(remaining_sec % 60)
                finish_time = time.strftime("%H:%M", time.localtime(time.time() + remaining_sec))
                progress_str += f" | ETA: {eta_min}m {eta_sec:02d}s (~{finish_time})"
            else:
                progress_str += " | ETA: calcolo..."
        else:
            progress_str = f"{chunk_start / 60:.1f}m -> {chunk_end / 60:.1f}m"
        print(
            f"\r[EchoPage] {progress_str} ({chunk_start / 60:.1f}m/{(effective_total or 0) / 60:.1f}m)   ",
            end="",
            flush=True,
        )
        t0 = time.time()
        try:
            try:
                seg_iter, _ = model.transcribe(
                    audio_arr,
                    language=lang,
                    vad_filter=True,
                    beam_size=1,
                )
                raw_segs = list(seg_iter)
            except Exception as vad_exc:
                if "cublas" in str(vad_exc).lower() or "cudnn" in str(vad_exc).lower():
                    raise
                seg_iter, _ = model.transcribe(
                    audio_arr,
                    language=lang,
                    vad_filter=False,
                    beam_size=1,
                )
                raw_segs = list(seg_iter)
        except RuntimeError as rt_exc:
            if active_device == "cuda":
                print(
                    f"[EchoPage] CUDA runtime error ({rt_exc}); switching to CPU int8...",
                    flush=True,
                )
                model, active_device = init_whisper_model(model_name, "cpu")
                seg_iter, _ = model.transcribe(
                    audio_arr,
                    language=lang,
                    vad_filter=False,
                    beam_size=1,
                )
                raw_segs = list(seg_iter)
            else:
                raise

        for s in raw_segs:
            txt = s.text.strip()
            if not txt:
                continue
            s_start = round(chunk_start + float(s.start), 3)
            s_end = round(chunk_start + float(s.end), 3)
            if s_end <= s_start:
                s_end = round(s_start + 0.2, 3)
            if s_start >= completed_until - 0.05:
                segments.append({"start": s_start, "end": s_end, "text": txt})

        cache["completed_until"] = round(chunk_end, 3)
        cache["segments"] = segments
        cache_path.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
        elapsed = time.time() - t0
        processed_audio_sec += max(0.0, chunk_end - chunk_start)
        processed_wall_sec += elapsed
        if effective_total and effective_total > 0:
            pct_done = min(100.0, (chunk_end / effective_total) * 100.0)
            bar_width = 25
            filled_done = int(round(bar_width * (pct_done / 100.0)))
            bar_done = "█" * filled_done + "░" * (bar_width - filled_done)
            rate = processed_wall_sec / processed_audio_sec if processed_audio_sec > 0 else 0.0
            remaining_sec = max(0.0, effective_total - chunk_end) * rate
            eta_min = int(remaining_sec // 60)
            eta_sec = int(remaining_sec % 60)
            finish_time = time.strftime("%H:%M", time.localtime(time.time() + remaining_sec))
            print(
                f"\r[EchoPage] [{bar_done}] {pct_done:5.1f}% | ETA: {eta_min}m {eta_sec:02d}s (~{finish_time}) | segs: {len(segments)}   ",
                end="",
                flush=True,
            )

    with av.open(str(audio_path)) as container:
        for frame in container.decode(audio=0):
            for rframe in resampler.resample(frame):
                arr = rframe.to_ndarray()[0]
                buffer_list.append(arr)
                buffer_samples += len(arr)

                while buffer_samples >= chunk_samples_target:
                    full = np.concatenate(buffer_list)
                    chunk_arr = full[:chunk_samples_target].astype(np.float32)
                    rem = full[chunk_samples_target:]
                    buffer_list = [rem] if len(rem) > 0 else []
                    buffer_samples = len(rem)

                    chunk_start = stream_time_sec
                    chunk_end = stream_time_sec + (len(chunk_arr) / sample_rate)
                    stream_time_sec = chunk_end

                    if max_seconds is not None and chunk_start >= max_seconds:
                        buffer_list = []
                        buffer_samples = 0
                        break
                    if max_seconds is not None and chunk_end > max_seconds:
                        keep = int((max_seconds - chunk_start) * sample_rate)
                        chunk_arr = chunk_arr[:keep]
                        chunk_end = max_seconds

                    process_chunk(chunk_arr, chunk_start, chunk_end)

            if max_seconds is not None and stream_time_sec >= max_seconds:
                break

        if buffer_samples > 0 and (max_seconds is None or stream_time_sec < max_seconds):
            tail = np.concatenate(buffer_list).astype(np.float32)
            if max_seconds is not None:
                max_tail = int((max_seconds - stream_time_sec) * sample_rate)
                tail = tail[:max(0, max_tail)]
            if len(tail) > 1600:  # > 0.1s
                chunk_start = stream_time_sec
                chunk_end = stream_time_sec + (len(tail) / sample_rate)
                process_chunk(tail, chunk_start, chunk_end)

    print("", flush=True)
    return segments


def tokenize_words(text: str) -> list[str]:
    return [w for w in re.sub(r"[^\w\s]", " ", text.lower()).split() if w]


def align_epub_to_whisper(
    whisper_segs: list[dict[str, Any]], epub_sentences: list[str]
) -> tuple[list[dict[str, Any]], int]:
    if not epub_sentences or not whisper_segs:
        return whisper_segs, 0

    # 1. Build flat word stream for Whisper segments with interpolated timestamps
    w_words: list[str] = []
    w_meta: list[tuple[int, float, float]] = []  # (seg_idx, t0, t1)
    for seg_idx, seg in enumerate(whisper_segs):
        toks = tokenize_words(seg["text"])
        if not toks:
            continue
        s0 = float(seg["start"])
        s1 = max(s0 + 0.1, float(seg["end"]))
        dur = s1 - s0
        n = len(toks)
        for k, tok in enumerate(toks):
            t0 = s0 + dur * (k / n)
            t1 = s0 + dur * ((k + 1) / n)
            w_words.append(tok)
            w_meta.append((seg_idx, t0, t1))

    # 2. Build flat word stream for EPUB sentences
    e_words: list[str] = []
    e_sent_of_word: list[int] = []
    e_sent_ranges: list[tuple[int, int]] = []  # (word_start_idx, word_end_idx)
    for s_idx, sent in enumerate(epub_sentences):
        toks = tokenize_words(sent)
        start_w = len(e_words)
        e_words.extend(toks)
        e_sent_of_word.extend([s_idx] * len(toks))
        e_sent_ranges.append((start_w, len(e_words)))

    if not w_words or not e_words:
        return whisper_segs, 0

    # 3. Rolling-window SequenceMatcher alignment (scales to 200k+ words in seconds)
    e_to_w: dict[int, tuple[int, float, float]] = {}  # e_word_idx -> (w_seg_idx, t0, t1)
    w_pos = 0
    e_pos = 0
    anchored = False
    n_w = len(w_words)
    n_e = len(e_words)

    while w_pos < n_w and e_pos < n_e:
        w_win_size = 350
        e_win_size = 4000 if not anchored else 750
        w_end = min(n_w, w_pos + w_win_size)
        e_end = min(n_e, e_pos + e_win_size)

        sm = difflib.SequenceMatcher(
            None, e_words[e_pos:e_end], w_words[w_pos:w_end], autojunk=False
        )
        blocks = [b for b in sm.get_matching_blocks() if b.size > 0]

        # Keep blocks of size >= 2, or size == 1 adjacent to a larger block
        good_blocks = []
        for idx, b in enumerate(blocks):
            if b.size >= 2:
                good_blocks.append(b)
            elif b.size == 1:
                near_prev = idx > 0 and (b.a - (blocks[idx - 1].a + blocks[idx - 1].size)) <= 3
                near_next = idx + 1 < len(blocks) and (blocks[idx + 1].a - (b.a + b.size)) <= 3
                if near_prev or near_next:
                    good_blocks.append(b)

        if not anchored:
            # Require at least one solid >=4 word match to establish initial anchor
            solid = [b for b in good_blocks if b.size >= 4]
            if not solid:
                w_pos += 150
                continue
            anchored = True

        if not good_blocks:
            w_pos += 180
            e_pos += 180
            continue

        # Record matches, stopping before the overlap tail so boundary sentences stay intact
        cutoff_w = w_win_size - 100 if w_end < n_w else w_win_size
        last_e_adv = 0
        last_w_adv = 0
        for b in good_blocks:
            if b.b >= cutoff_w and last_w_adv > 0:
                break
            for k in range(b.size):
                ei = e_pos + b.a + k
                wi = w_pos + b.b + k
                if ei not in e_to_w:
                    e_to_w[ei] = w_meta[wi]
            last_e_adv = b.a + b.size
            last_w_adv = b.b + b.size

        if last_w_adv == 0:
            w_pos += 180
            e_pos += 180
        else:
            e_pos += last_e_adv
            w_pos += last_w_adv

    # 4. Reconstruct EPUB sentences with matched timestamps
    aligned_epub: list[dict[str, Any]] = []
    covered_w_segs: set[int] = set()

    for s_idx, (w0, w1) in enumerate(e_sent_ranges):
        total_w = w1 - w0
        if total_w == 0:
            continue
        matched_indices = [ei for ei in range(w0, w1) if ei in e_to_w]
        if not matched_indices:
            continue
        # Require meaningful word coverage so stray matches don't emit wrong sentences
        if len(matched_indices) < min(2, total_w) and (len(matched_indices) / total_w) < 0.5:
            continue
        if total_w >= 4 and len(matched_indices) < 2:
            continue

        first_ei = matched_indices[0]
        last_ei = matched_indices[-1]
        _, first_t0, _ = e_to_w[first_ei]
        _, _, last_t1 = e_to_w[last_ei]

        lead_missing = first_ei - w0
        tail_missing = (w1 - 1) - last_ei
        est_start = max(0.0, first_t0 - 0.22 * lead_missing)
        est_end = max(est_start + 0.2, last_t1 + 0.22 * tail_missing)

        for ei in matched_indices:
            covered_w_segs.add(e_to_w[ei][0])

        aligned_epub.append(
            {
                "start": round(est_start, 3),
                "end": round(est_end, 3),
                "text": epub_sentences[s_idx],
            }
        )

    # 5. Keep unmatched Whisper segments (e.g., Audible intro/outro)
    combined = list(aligned_epub)
    for seg_idx, seg in enumerate(whisper_segs):
        if seg_idx in covered_w_segs:
            continue
        txt = seg["text"].strip()
        if not txt:
            continue
        w_s = float(seg["start"])
        w_e = float(seg["end"])
        # Also skip if its midpoint falls inside an already-aligned EPUB sentence
        mid = (w_s + w_e) / 2.0
        if any(es["start"] <= mid <= es["end"] for es in aligned_epub):
            continue
        combined.append({"start": round(w_s, 3), "end": round(w_e, 3), "text": txt})

    combined.sort(key=lambda x: (x["start"], x["end"]))

    # 6. Enforce non-overlapping monotonic timestamps
    for i in range(1, len(combined)):
        prev = combined[i - 1]
        curr = combined[i]
        if curr["start"] < prev["end"]:
            if curr["start"] > prev["start"]:
                prev["end"] = round(curr["start"], 3)
            else:
                curr["start"] = round(prev["end"], 3)
                if curr["end"] <= curr["start"]:
                    curr["end"] = round(curr["start"] + 0.2, 3)

    return combined, len(aligned_epub)


def assign_chapters(
    segments: list[dict[str, Any]], chapters: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    ch_idx = 0
    n_ch = len(chapters)
    for idx, seg in enumerate(segments):
        start = float(seg["start"])
        while ch_idx + 1 < n_ch and start >= float(chapters[ch_idx + 1]["start"]):
            ch_idx += 1
        chap_id = chapters[ch_idx]["id"] if n_ch else 0
        result.append(
            {
                "id": idx,
                "start": round(start, 3),
                "end": round(float(seg["end"]), 3),
                "chapterId": chap_id,
                "text": seg["text"],
            }
        )
    return result


def build_zip_bundle(book_dir: Path, zip_path: Path) -> None:
    print(f"[EchoPage] Creating ZIP bundle: {zip_path}", flush=True)
    with zipfile.ZipFile(zip_path, "w") as zf:
        for item in sorted(book_dir.iterdir()):
            if not item.is_file():
                continue
            if item.name.startswith(".") or item.name.endswith(".whisper_cache.json"):
                continue
            ext = item.suffix.lower()
            # Audio and images are already compressed: store without re-compressing
            # so zipping large .m4b files is fast and zero-copy on iOS Safari.
            compress_type = (
                zipfile.ZIP_STORED
                if ext in AUDIO_EXTENSIONS or ext in {".jpg", ".jpeg", ".png", ".webp"}
                else zipfile.ZIP_DEFLATED
            )
            zf.write(item, arcname=item.name, compress_type=compress_type)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Prepare an audiobook folder for EchoPage PWA (non-destructive)."
    )
    parser.add_argument("source_dir", help="Path to the source audiobook folder (read-only)")
    parser.add_argument("--out", required=True, help="Destination root directory")
    parser.add_argument("--name", help="Override output book folder name")
    parser.add_argument("--model", default="small", help="Whisper model (default: small)")
    parser.add_argument("--lang", default="en", help="Language code or 'auto' (default: en)")
    parser.add_argument(
        "--device",
        choices=["auto", "cuda", "cpu"],
        default="auto",
        help="Compute device (default: auto)",
    )
    parser.add_argument(
        "--chunk-seconds",
        type=int,
        default=300,
        help="Audio chunk size in seconds for streaming + cache (default: 300)",
    )
    parser.add_argument(
        "--max-minutes",
        type=float,
        default=None,
        help="Optional: process only the first N minutes (useful for quick testing)",
    )
    parser.add_argument("--zip", action="store_true", help="Create <BookName>.zip in --out")
    parser.add_argument(
        "--no-copy-audio",
        action="store_true",
        help="Do not copy the audio file into the output folder",
    )
    parser.add_argument(
        "--force", action="store_true", help="Ignore existing Whisper cache and re-transcribe"
    )
    args = parser.parse_args()

    source_dir = Path(args.source_dir).resolve()
    out_root = Path(args.out).resolve()
    book_name = sanitize_filename(args.name or source_dir.name)
    dest_dir = out_root / book_name
    dest_dir.mkdir(parents=True, exist_ok=True)

    print(f"[EchoPage] Source : {source_dir}")
    print(f"[EchoPage] Output : {dest_dir}")

    files = find_source_files(source_dir)
    audio_path: Path = files["audio"]  # type: ignore[assignment]
    epub_path: Path | None = files["epub"]
    metadata_path: Path | None = files["metadata"]
    cover_path: Path | None = files["cover"]

    print(f"[EchoPage] Audio  : {audio_path.name}")
    print(f"[EchoPage] EPUB   : {epub_path.name if epub_path else 'None (Whisper-only mode)'}")

    meta, duration = load_metadata_and_chapters(audio_path, metadata_path, book_name)

    epub_sentences: list[str] = []
    epub_cover: tuple[bytes, str] | None = None
    if epub_path:
        print("[EchoPage] Extracting sentences from EPUB...")
        epub_sentences, epub_cover = extract_epub_sentences_and_cover(epub_path)
        print(f"[EchoPage] Extracted {len(epub_sentences)} sentences from EPUB")

    lang = None if args.lang.lower() == "auto" else args.lang
    cache_path = dest_dir / ".whisper_cache.json"
    whisper_segs = transcribe_audio_chunked(
        audio_path=audio_path,
        cache_path=cache_path,
        model_name=args.model,
        lang=lang,
        device_pref=args.device,
        chunk_seconds=args.chunk_seconds,
        max_minutes=args.max_minutes,
        force=args.force,
        total_duration=duration,
    )

    if epub_sentences:
        aligned_segs, matched = align_epub_to_whisper(whisper_segs, epub_sentences)
        print(
            f"[EchoPage] EPUB alignment: {matched} official EPUB sentences aligned "
            f"({len(aligned_segs)} total output segments)"
        )
    else:
        aligned_segs = whisper_segs

    final_segs = assign_chapters(aligned_segs, meta["chapters"])

    sync_payload = {
        "version": 1,
        "title": meta["title"],
        "authors": meta["authors"],
        "narrators": meta["narrators"],
        "duration": meta["duration"],
        "chapters": meta["chapters"],
        "segments": final_segs,
    }
    (dest_dir / "sync.json").write_text(
        json.dumps(sync_payload, ensure_ascii=False), encoding="utf-8"
    )
    (dest_dir / "metadata.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    if cover_path:
        dest_cover = dest_dir / f"cover{cover_path.suffix.lower()}"
        shutil.copy2(cover_path, dest_cover)
    elif epub_cover:
        cover_bytes, ext = epub_cover
        (dest_dir / f"cover{ext}").write_bytes(cover_bytes)

    if not args.no_copy_audio:
        dest_audio = dest_dir / audio_path.name
        if not dest_audio.is_file() or dest_audio.stat().st_size != audio_path.stat().st_size:
            print(f"[EchoPage] Copying audio to {dest_audio.name} ...", flush=True)
            shutil.copy2(audio_path, dest_audio)

    if args.zip:
        zip_path = out_root / f"{book_name}.zip"
        build_zip_bundle(dest_dir, zip_path)

    print(f"[EchoPage] Done! Ready in {dest_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
