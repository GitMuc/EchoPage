# EchoPage

**EchoPage** (*"Listen to the story, follow the page"*) is a lightweight, offline-first audiobook player designed as an installable **iOS Safari PWA** with synchronized text, chapter navigation, playback speed control, and iOS Lock Screen (`MediaSession`) integration.

---

## Features

- **Offline Library (IndexedDB):** Imports books directly from your device (*Files* / *iCloud Drive*) and stores audio, cover art, chapters, synchronized text, and exact playback position locally.
- **Synchronized Text:** Highlights the active sentence in real time, auto-scrolls smoothly, and lets you tap any sentence to jump straight to that moment in the audio.
- **EPUB + Whisper Hybrid Alignment:** If your audiobook folder includes an `.epub`, `prepare_book.py` aligns Whisper's word-level/segment timestamps with the official ebook sentences. If no `.epub` is present, it falls back to Whisper's transcription.
- **Chapter Navigation & Speed Control:** Previous/Next chapter buttons, full chapter list drawer, ±15s skip, and `1.0x`–`2.0x` playback speed.
- **Background Audio & Lock Screen Controls:** Works with the screen locked on iOS via HTML5 `<audio>` + `MediaSession` (Play/Pause, ±15s, Previous/Next chapter, and Lock Screen scrubber).
- **Selective Per-Book Import:** Import either a single `<BookName>.zip` bundle or select the files of a book folder together (`sync.json`, audio, cover, `metadata.json`).

---

## Repository Structure

```text
EchoPage/
├── prepare_book.py              # Non-destructive CLI tool to generate sync.json & .zip
├── pwa/                         # Installable PWA (deployable to GitHub Pages)
│   ├── index.html
│   ├── style.css
│   ├── app.js
│   ├── db.js
│   ├── zip.js
│   ├── sw.js
│   ├── manifest.json
│   └── icon.svg
├── .github/workflows/pages.yml  # Automatic GitHub Pages deployment for pwa/
└── README.md
```

---

## 1. Preparing an Audiobook (`prepare_book.py`)

### Quick Start (from GitHub)

```bash
git clone https://github.com/GitMuc/EchoPage.git
cd EchoPage
pip install faster-whisper lxml av numpy
```

### Requirements
- Python 3.10+
- `faster-whisper`, `lxml`, `av`, `numpy` (`pip install faster-whisper lxml av numpy`)

### Expected Source Folder Layout
Your original audiobook folder is **never modified** (read-only):

```text
My Audiobook/
├── book.m4b            # (or .mp3, .m4a, .aac, .ogg, .opus, .flac)
├── book.epub           # Optional: provides official text for hybrid alignment
├── metadata.json       # Optional: chapters & book metadata (falls back to M4B chapters)
└── cover.jpg           # Optional: cover.jpg / cover.png (falls back to EPUB cover)
```

### Usage

```bash
python prepare_book.py "/path/to/My Audiobook" --out "/path/to/EchoPage_Ready" --zip
```

Common options:
- `--model small` (or `small.en`, `base`, `medium`, etc.)
- `--lang en` (or `it`, `auto`, etc.)
- `--device auto` (`auto`, `cuda`, `cpu`)
- `--zip` creates `<BookName>.zip` in `--out` for single-tap import on iOS
- `--max-minutes 10` optional limit for quick testing

`prepare_book.py` writes a `.whisper_cache.json` checkpoint every 5 minutes of audio so interrupted runs can resume automatically without re-transcribing completed chunks.

---

## 2. Hosting & Installing on Mobile

### Ready-to-Use Hosted App (No Setup Required)
You can use the hosted version directly at:
**https://gitmuc.github.io/EchoPage/**

All imported audiobooks and playback positions stay **100% local on your device** (IndexedDB) — nothing is uploaded to GitHub. You only need to fork/self-host if you want to modify the code or maintain your own independent URL.

### Hosting Your Own Copy on GitHub Pages (optional)
1. **Fork** this repository to your GitHub account (or push your local copy if you are deploying it for the first time).
2. In your repository settings, go to **Settings → Pages → Build and deployment → Source: GitHub Actions** (uses `.github/workflows/pages.yml` to publish `pwa/`).
3. GitHub will generate your HTTPS URL (`https://<username>.github.io/<repo-name>/`).

### Installing on iPhone (iOS Safari)
1. Open the HTTPS URL in **Safari** on your iPhone.
2. Tap **Share → Add to Home Screen**.
3. Transfer your `<BookName>.zip` (or the prepared book folder) to iCloud Drive / iPhone *Files*, open **EchoPage**, and tap **Importa .zip libro** (or **Seleziona file cartella**).

### Installing on Android (Chrome)
1. Open the HTTPS URL in **Chrome** on your Android device (recommended for best `.m4b` support; Edge, Brave, and Samsung Internet also work).
2. Tap the **⋮** menu → **Install app** (or **Add to Home screen**).
3. Transfer your `<BookName>.zip` (or the prepared book folder) to your phone, open **EchoPage**, and tap **Importa .zip libro** (or **Seleziona file cartella**).
