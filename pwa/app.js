(() => {
  "use strict";

  const AUDIO_EXT_RE = /\.(m4b|mp3|m4a|aac|ogg|opus|flac)$/i;
  const COVER_EXT_RE = /\.(jpg|jpeg|png|webp)$/i;
  const SPEEDS = [1.0, 1.2, 1.5, 1.75, 2.0];

  // DOM Elements
  const libraryView = document.getElementById("libraryView");
  const playerView = document.getElementById("playerView");
  const booksList = document.getElementById("booksList");
  const bookCount = document.getElementById("bookCount");
  const emptyLibrary = document.getElementById("emptyLibrary");

  const btnImportZip = document.getElementById("btnImportZip");
  const btnImportFiles = document.getElementById("btnImportFiles");
  const importZipInput = document.getElementById("importZipInput");
  const importFilesInput = document.getElementById("importFilesInput");

  const btnBackLibrary = document.getElementById("btnBackLibrary");
  const playerBookTitle = document.getElementById("playerBookTitle");
  const playerChapterTitle = document.getElementById("playerChapterTitle");
  const btnSpeed = document.getElementById("btnSpeed");
  const btnChapters = document.getElementById("btnChapters");

  const textContainer = document.getElementById("textContainer");
  const chapterHeading = document.getElementById("chapterHeading");
  const segmentsList = document.getElementById("segmentsList");
  const btnResumeScroll = document.getElementById("btnResumeScroll");

  const timeCurrent = document.getElementById("timeCurrent");
  const timeRemaining = document.getElementById("timeRemaining");
  const seekSlider = document.getElementById("seekSlider");
  const btnPrevChapter = document.getElementById("btnPrevChapter");
  const btnSkipBack = document.getElementById("btnSkipBack");
  const btnPlayPause = document.getElementById("btnPlayPause");
  const btnSkipFwd = document.getElementById("btnSkipFwd");
  const btnNextChapter = document.getElementById("btnNextChapter");

  const chaptersModal = document.getElementById("chaptersModal");
  const chaptersBackdrop = document.getElementById("chaptersBackdrop");
  const btnCloseChapters = document.getElementById("btnCloseChapters");
  const chaptersList = document.getElementById("chaptersList");

  const loadingOverlay = document.getElementById("loadingOverlay");
  const loadingText = document.getElementById("loadingText");
  const toastEl = document.getElementById("toast");
  const audio = document.getElementById("audioPlayer");

  // State
  let currentBook = null; // { meta, data, progress }
  let audioObjectUrl = null;
  let coverObjectUrl = null;
  let renderedChapterId = null;
  let activeSegId = -1;
  let autoScroll = true;
  let programmaticScroll = false;
  let isSeekingSlider = false;
  let lastSaveTs = 0;
  let toastTimer = null;
  const coverUrlCache = new Map();

  // Utilities
  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const s = Math.floor(sec);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const mm = hrs > 0 ? String(mins).padStart(2, "0") : String(mins);
    const ss = String(secs).padStart(2, "0");
    return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function showToast(msg, ms = 3000) {
    toastEl.textContent = msg;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), ms);
  }

  function setLoading(active, msg = "Caricamento...") {
    loadingText.textContent = msg;
    loadingOverlay.classList.toggle("hidden", !active);
  }

  const AUDIO_CACHE = "echopage-audio-v1";

  function audioCacheUrl(bookId) {
    return new URL(`./__audio__/${encodeURIComponent(bookId)}`, location.href).href;
  }

  async function saveAudioToCache(bookId, blob, mime) {
    if (!("caches" in window)) return false;
    try {
      const cache = await caches.open(AUDIO_CACHE);
      const url = audioCacheUrl(bookId);
      const typedBlob = blob.type ? blob : blob.slice(0, blob.size, mime || "audio/mp4");
      const resp = new Response(typedBlob, {
        headers: {
          "Content-Type": mime || typedBlob.type || "audio/mp4",
          "Content-Length": String(typedBlob.size),
          "Accept-Ranges": "bytes"
        }
      });
      await cache.put(url, resp);
      return true;
    } catch (err) {
      console.warn("Cache API save fallback:", err);
      return false;
    }
  }

  async function hasAudioInCache(bookId) {
    if (!("caches" in window)) return false;
    try {
      const cache = await caches.open(AUDIO_CACHE);
      return !!(await cache.match(audioCacheUrl(bookId)));
    } catch (_) {
      return false;
    }
  }

  async function readAudioFromCache(bookId) {
    if (!("caches" in window)) return null;
    try {
      const cache = await caches.open(AUDIO_CACHE);
      const resp = await cache.match(audioCacheUrl(bookId));
      return resp ? await resp.blob() : null;
    } catch (_) {
      return null;
    }
  }

  async function deleteAudioFromCache(bookId) {
    const url = audioCacheUrl(bookId);
    if (navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({ type: "EVICT_AUDIO", url });
    }
    if (!("caches" in window)) return;
    try {
      const cache = await caches.open(AUDIO_CACHE);
      await cache.delete(url);
    } catch (_) {}
  }

  function guessAudioMime(name) {
    const lower = name.toLowerCase();
    if (lower.endsWith(".m4b") || lower.endsWith(".m4a")) return "audio/mp4";
    if (lower.endsWith(".mp3")) return "audio/mpeg";
    if (lower.endsWith(".ogg")) return "audio/ogg";
    if (lower.endsWith(".opus")) return "audio/opus";
    if (lower.endsWith(".aac")) return "audio/aac";
    if (lower.endsWith(".flac")) return "audio/flac";
    return "audio/mp4";
  }

  function makeBookId(title, duration) {
    const slug = (title || "book")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const durPart = Math.round(duration || 0);
    return `${slug || "book"}-${durPart}`;
  }

  // Binary search O(log n) for active segment
  function findSegmentIndex(segments, time) {
    if (!segments || segments.length === 0) return -1;
    let lo = 0;
    let hi = segments.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid].start <= time) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (ans === -1) return 0;
    return ans;
  }

  function findChapterIndex(chapters, time) {
    if (!chapters || chapters.length === 0) return 0;
    let lo = 0;
    let hi = chapters.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (chapters[mid].start <= time) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  // Library Rendering
  async function renderLibrary() {
    for (const url of coverUrlCache.values()) {
      URL.revokeObjectURL(url);
    }
    coverUrlCache.clear();

    const books = await window.EchoPageDB.listBooks();
    bookCount.textContent = String(books.length);
    booksList.innerHTML = "";
    emptyLibrary.classList.toggle("hidden", books.length > 0);

    for (const book of books) {
      const card = document.createElement("div");
      card.className = "book-card";

      const img = document.createElement("img");
      img.className = "book-cover";
      img.alt = book.title;
      if (book.coverBlob) {
        const url = URL.createObjectURL(book.coverBlob);
        coverUrlCache.set(book.id, url);
        img.src = url;
      } else {
        img.src = "./icon.svg";
      }

      const info = document.createElement("div");
      info.className = "book-info";

      const title = document.createElement("div");
      title.className = "book-title";
      title.textContent = book.title;

      const author = document.createElement("div");
      author.className = "book-author";
      author.textContent = book.author || "Audiolibro";

      const dur = book.duration || 0;
      const pos = book.progress?.currentTime || 0;
      const pct = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0;

      const track = document.createElement("div");
      track.className = "progress-track";
      const fill = document.createElement("div");
      fill.className = "progress-fill";
      fill.style.width = `${pct}%`;
      track.appendChild(fill);

      const metaRow = document.createElement("div");
      metaRow.className = "book-meta-row";
      metaRow.innerHTML = `<span>${pct}% completato</span><span>${formatTime(Math.max(0, dur - pos))} rimasti</span>`;

      const actions = document.createElement("div");
      actions.className = "book-actions";

      const playBtn = document.createElement("button");
      playBtn.className = "btn btn-primary btn-sm";
      playBtn.textContent = pos > 5 ? "▶ Continua" : "▶ Ascolta";
      playBtn.addEventListener("click", () => openBook(book.id));

      const delBtn = document.createElement("button");
      delBtn.className = "btn btn-danger btn-sm";
      delBtn.textContent = "Elimina";
      delBtn.addEventListener("click", async () => {
        if (confirm(`Eliminare "${book.title}" dalla memoria offline?`)) {
          await window.EchoPageDB.deleteBook(book.id);
          await deleteAudioFromCache(book.id);
          await renderLibrary();
          showToast("Libro rimosso.");
        }
      });

      actions.append(playBtn, delBtn);
      info.append(title, author, track, metaRow, actions);
      card.append(img, info);
      booksList.appendChild(card);
    }
  }

  // Import Handlers
  async function importFromEntries(entriesMap) {
    // entriesMap: array of { name, getText(), getBlob(mime) }
    const cleanEntries = entriesMap.filter((e) => {
      const base = e.name.split("/").pop();
      return !e.name.startsWith("__MACOSX/") && !base.startsWith("._");
    });
    const syncEntry = cleanEntries.find((e) => e.name.split("/").pop().toLowerCase() === "sync.json");
    if (!syncEntry) {
      throw new Error("Manca sync.json nella selezione.");
    }
    const audioEntry = cleanEntries.find((e) => AUDIO_EXT_RE.test(e.name));
    if (!audioEntry) {
      throw new Error("Manca il file audio (.m4b, .mp3, .m4a...) nella selezione.");
    }

    setLoading(true, "Lettura sync.json...");
    const syncData = JSON.parse(await syncEntry.getText());

    const metaEntry = cleanEntries.find((e) => e.name.split("/").pop().toLowerCase() === "metadata.json");
    let extraMeta = {};
    if (metaEntry) {
      try {
        extraMeta = JSON.parse(await metaEntry.getText());
      } catch (_) {}
    }

    const coverEntry = cleanEntries.find((e) => COVER_EXT_RE.test(e.name));
    let coverBlob = null;
    if (coverEntry) {
      setLoading(true, "Lettura copertina...");
      const cLower = coverEntry.name.toLowerCase();
      const coverMime = cLower.endsWith(".png") ? "image/png" : cLower.endsWith(".webp") ? "image/webp" : "image/jpeg";
      coverBlob = await coverEntry.getBlob(coverMime);
    }

    setLoading(true, "Salvataggio audio offline (può richiedere qualche secondo)...");
    const audioName = audioEntry.name.split("/").pop();
    const audioMime = guessAudioMime(audioName);
    const audioBlob = await audioEntry.getBlob(audioMime);

    const title = syncData.title || extraMeta.title || audioName.replace(AUDIO_EXT_RE, "");
    const authors = syncData.authors || extraMeta.authors || [];
    const author = Array.isArray(authors) ? authors.join(", ") : String(authors || "");
    const duration = Number(syncData.duration || extraMeta.duration || 0);
    const chapters = syncData.chapters || extraMeta.chapters || [];
    const segments = syncData.segments || [];
    const id = makeBookId(title, duration);

    const bookMeta = {
      id,
      title,
      author,
      narrator: Array.isArray(syncData.narrators) ? syncData.narrators.join(", ") : "",
      duration,
      chapters,
      coverBlob,
      segmentsCount: segments.length,
      addedAt: Date.now(),
      lastPlayedAt: Date.now()
    };

    // L'audio vive solo nella Cache API (letta dal service worker): niente copia in IndexedDB
    const cached = await saveAudioToCache(id, audioBlob, audioMime);
    if (!cached) {
      throw new Error("Impossibile salvare l'audio nella cache offline.");
    }

    const bookData = {
      id,
      audioMime,
      audioName,
      segments
    };

    await window.EchoPageDB.saveBook(bookMeta, bookData);
    await renderLibrary();
    showToast(`"${title}" importato con successo!`);
  }

  btnImportZip.addEventListener("click", () => importZipInput.click());
  btnImportFiles.addEventListener("click", () => importFilesInput.click());

  importZipInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      setLoading(true, "Apertura archivio .zip...");
      const entries = await window.EchoPageZip.readEntries(file);
      await importFromEntries(entries);
    } catch (err) {
      console.error(err);
      showToast(`Errore importazione: ${err.message}`, 4500);
    } finally {
      setLoading(false);
    }
  });

  importFilesInput.addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (files.length === 0) return;
    try {
      const entries = files.map((f) => ({
        name: f.name,
        async getText() {
          return await f.text();
        },
        async getBlob(mime) {
          return f.type ? f : f.slice(0, f.size, mime);
        }
      }));
      await importFromEntries(entries);
    } catch (err) {
      console.error(err);
      showToast(`Errore importazione: ${err.message}`, 4500);
    } finally {
      setLoading(false);
    }
  });

  // Player Logic
  async function openBook(bookId) {
    setLoading(true, "Caricamento audiolibro...");
    try {
      const full = await window.EchoPageDB.getBookFull(bookId);
      if (!full) {
        showToast("Libro non trovato.");
        return;
      }

      cleanupAudioUrls();
      currentBook = full;
      renderedChapterId = null;
      activeSegId = -1;
      autoScroll = true;
      btnResumeScroll.classList.add("hidden");

      const { meta, data, progress } = full;
      playerBookTitle.textContent = meta.title;

      const mime = data.audioMime || guessAudioMime(data.audioName || "audio.m4b");
      // Libri importati con versioni precedenti hanno ancora audioBlob in IndexedDB: li migro in cache
      const legacyBlob = data.audioBlob || null;
      let audioInCache = await hasAudioInCache(meta.id);
      if (!audioInCache && legacyBlob) {
        audioInCache = await saveAudioToCache(meta.id, legacyBlob, mime);
      }

      if (audioInCache && navigator.serviceWorker?.controller) {
        audio.src = audioCacheUrl(meta.id);
      } else {
        const audioBlob = legacyBlob || (await readAudioFromCache(meta.id));
        if (!audioBlob) {
          throw new Error("File audio non trovato. Reimporta il libro.");
        }
        const safeBlob = audioBlob.type ? audioBlob : new Blob([audioBlob], { type: mime });
        audioObjectUrl = URL.createObjectURL(safeBlob);
        audio.src = audioObjectUrl;
      }

      if (audioInCache && legacyBlob) {
        // Rimuove la copia duplicata da IndexedDB: lo spazio occupato si dimezza
        const { audioBlob: _dropped, ...rest } = data;
        await window.EchoPageDB.saveBook(meta, rest);
      }

      if (meta.coverBlob) {
        coverObjectUrl = URL.createObjectURL(meta.coverBlob);
      }
      const savedRate = progress.playbackRate || 1.0;
      const savedTime = progress.currentTime || 0;

      audio.playbackRate = savedRate;
      btnSpeed.textContent = `${savedRate}x`;

      await new Promise((resolve, reject) => {
        const cleanup = () => {
          audio.removeEventListener("loadedmetadata", onLoaded);
          audio.removeEventListener("error", onError);
        };
        const onLoaded = () => {
          cleanup();
          resolve();
        };
        const onError = () => {
          cleanup();
          reject(new Error("Impossibile decodificare il file audio su questo dispositivo."));
        };
        audio.addEventListener("loadedmetadata", onLoaded);
        audio.addEventListener("error", onError);
        audio.load();
      });

      const maxDur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : meta.duration;
      seekSlider.max = String(maxDur || 100);
      audio.currentTime = Math.min(savedTime, Math.max(0, maxDur - 0.5));
      seekSlider.value = String(audio.currentTime);

      libraryView.classList.remove("active");
      playerView.classList.add("active");

      updateUIForTime(audio.currentTime, true);
      updateMediaSessionMetadata();
      updatePlayButton();
    } catch (err) {
      console.error(err);
      showToast(`Errore apertura libro: ${err.message}`, 4000);
    } finally {
      setLoading(false);
    }
  }

  function cleanupAudioUrls() {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (audioObjectUrl) {
      URL.revokeObjectURL(audioObjectUrl);
      audioObjectUrl = null;
    }
    if (coverObjectUrl) {
      URL.revokeObjectURL(coverObjectUrl);
      coverObjectUrl = null;
    }
  }

  function renderChapterSegments(chapter) {
    const segments = currentBook.data.segments;
    const chapters = currentBook.meta.chapters || [];
    const hasChapters = chapters.length > 0 && chapter;

    renderedChapterId = hasChapters ? chapter.id : 0;
    chapterHeading.textContent = hasChapters ? chapter.title : currentBook.meta.title;
    segmentsList.innerHTML = "";

    const filtered = hasChapters
      ? segments.filter((s) => s.chapterId === chapter.id)
      : segments;

    const frag = document.createDocumentFragment();
    for (const seg of filtered) {
      const div = document.createElement("div");
      div.className = "segment-item";
      div.dataset.segId = String(seg.id);
      div.textContent = seg.text;
      div.addEventListener("click", () => {
        audio.currentTime = seg.start;
        autoScroll = true;
        btnResumeScroll.classList.add("hidden");
        audio.play().catch(() => {});
        updateUIForTime(seg.start, true);
        persistProgress(true);
      });
      frag.appendChild(div);
    }
    segmentsList.appendChild(frag);
  }

  function updateUIForTime(time, forceScroll = false) {
    if (!currentBook) return;
    const { meta, data } = currentBook;
    const chapters = meta.chapters || [];
    const chIdx = findChapterIndex(chapters, time);
    const activeChapter = chapters[chIdx] || null;

    playerChapterTitle.textContent = activeChapter ? activeChapter.title : "Audiolibro";

    if (activeChapter && renderedChapterId !== activeChapter.id) {
      renderChapterSegments(activeChapter);
      updateMediaSessionMetadata();
    } else if (!activeChapter && renderedChapterId === null) {
      renderChapterSegments(null);
    }

    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : meta.duration;
    timeCurrent.textContent = formatTime(time);
    timeRemaining.textContent = `-${formatTime(Math.max(0, dur - time))}`;
    if (!isSeekingSlider) {
      seekSlider.value = String(time);
    }

    const segments = data.segments;
    const segIdx = findSegmentIndex(segments, time);
    if (segIdx !== -1) {
      const seg = segments[segIdx];
      if (seg.id !== activeSegId || forceScroll) {
        const prevEl = segmentsList.querySelector(".segment-item.active");
        if (prevEl) prevEl.classList.remove("active");

        activeSegId = seg.id;
        const nextEl = segmentsList.querySelector(`[data-seg-id="${seg.id}"]`);
        if (nextEl) {
          nextEl.classList.add("active");
          if (autoScroll || forceScroll) {
            programmaticScroll = true;
            nextEl.scrollIntoView({ behavior: forceScroll ? "auto" : "smooth", block: "center" });
            setTimeout(() => {
              programmaticScroll = false;
            }, 350);
          }
        }
      }
    }

    updateMediaSessionPosition();
  }

  function updatePlayButton() {
    btnPlayPause.textContent = audio.paused ? "▶" : "⏸";
  }

  function persistProgress(force = false) {
    if (!currentBook) return;
    const now = Date.now();
    if (!force && now - lastSaveTs < 3000) return;
    lastSaveTs = now;
    window.EchoPageDB.saveProgress(currentBook.meta.id, audio.currentTime, audio.playbackRate).catch(
      () => {}
    );
  }

  // MediaSession (iOS Lock Screen & Background Audio)
  function updateMediaSessionMetadata() {
    if (!("mediaSession" in navigator) || !currentBook) return;
    const { meta } = currentBook;
    const chapters = meta.chapters || [];
    const ch = chapters[findChapterIndex(chapters, audio.currentTime)];
    const artwork = coverObjectUrl
      ? [{ src: coverObjectUrl, sizes: "512x512", type: "image/jpeg" }]
      : [];

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: ch ? ch.title : meta.title,
        artist: meta.author || "EchoPage",
        album: meta.title,
        artwork
      });
    } catch (_) {}
  }

  function updateMediaSessionPosition() {
    if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
    const dur = audio.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: audio.playbackRate || 1.0,
        position: Math.min(dur, Math.max(0, audio.currentTime || 0))
      });
    } catch (_) {}
  }

  if ("mediaSession" in navigator) {
    const safeHandler = (action, fn) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch (_) {}
    };
    safeHandler("play", () => audio.play().catch(() => {}));
    safeHandler("pause", () => audio.pause());
    safeHandler("seekbackward", (d) => skipSeconds(-(d?.seekOffset || 15)));
    safeHandler("seekforward", (d) => skipSeconds(d?.seekOffset || 15));
    safeHandler("previoustrack", () => jumpChapter(-1));
    safeHandler("nexttrack", () => jumpChapter(1));
    safeHandler("seekto", (d) => {
      if (typeof d.seekTime === "number") {
        audio.currentTime = d.seekTime;
        updateUIForTime(audio.currentTime, true);
        persistProgress(true);
      }
    });
  }

  // Controls
  function skipSeconds(delta) {
    const dur = Number.isFinite(audio.duration) ? audio.duration : currentBook?.meta.duration || 0;
    const next = Math.max(0, Math.min(dur, audio.currentTime + delta));
    audio.currentTime = next;
    updateUIForTime(next, true);
    persistProgress(true);
  }

  function jumpChapter(delta) {
    if (!currentBook) return;
    const chapters = currentBook.meta.chapters || [];
    if (chapters.length === 0) return;
    const idx = findChapterIndex(chapters, audio.currentTime);
    let targetIdx = idx;
    if (delta < 0) {
      if (audio.currentTime - chapters[idx].start > 3.5 || idx === 0) {
        audio.currentTime = chapters[idx].start;
        updateUIForTime(audio.currentTime, true);
        persistProgress(true);
        return;
      }
      targetIdx = Math.max(0, idx - 1);
    } else {
      targetIdx = Math.min(chapters.length - 1, idx + 1);
    }
    audio.currentTime = chapters[targetIdx].start;
    autoScroll = true;
    btnResumeScroll.classList.add("hidden");
    updateUIForTime(audio.currentTime, true);
    persistProgress(true);
  }

  btnPlayPause.addEventListener("click", () => {
    if (audio.paused) {
      audio.play().catch((err) => showToast(`Impossibile avviare audio: ${err.message}`));
    } else {
      audio.pause();
    }
  });

  btnSkipBack.addEventListener("click", () => skipSeconds(-15));
  btnSkipFwd.addEventListener("click", () => skipSeconds(15));
  btnPrevChapter.addEventListener("click", () => jumpChapter(-1));
  btnNextChapter.addEventListener("click", () => jumpChapter(1));

  btnSpeed.addEventListener("click", () => {
    const cur = audio.playbackRate || 1.0;
    const idx = SPEEDS.findIndex((s) => Math.abs(s - cur) < 0.05);
    const next = SPEEDS[(idx + 1) % SPEEDS.length];
    audio.playbackRate = next;
    if (currentBook) {
      currentBook.progress = currentBook.progress || {};
      currentBook.progress.playbackRate = next;
    }
    btnSpeed.textContent = `${next}x`;
    persistProgress(true);
    updateMediaSessionPosition();
  });

  seekSlider.addEventListener("input", () => {
    isSeekingSlider = true;
    timeCurrent.textContent = formatTime(Number(seekSlider.value));
  });
  seekSlider.addEventListener("change", () => {
    isSeekingSlider = false;
    audio.currentTime = Number(seekSlider.value);
    updateUIForTime(audio.currentTime, true);
    persistProgress(true);
  });

  // Scroll detection
  textContainer.addEventListener("scroll", () => {
    if (programmaticScroll) return;
    if (autoScroll) {
      autoScroll = false;
      btnResumeScroll.classList.remove("hidden");
    }
  });

  btnResumeScroll.addEventListener("click", () => {
    autoScroll = true;
    btnResumeScroll.classList.add("hidden");
    updateUIForTime(audio.currentTime, true);
  });

  // Chapters Modal
  function openChaptersModal() {
    if (!currentBook) return;
    const chapters = currentBook.meta.chapters || [];
    const activeIdx = findChapterIndex(chapters, audio.currentTime);
    chaptersList.innerHTML = "";
    chapters.forEach((ch, idx) => {
      const btn = document.createElement("button");
      btn.className = `chapter-row${idx === activeIdx ? " active" : ""}`;
      const titleSpan = document.createElement("span");
      titleSpan.textContent = ch.title;
      const timeSpan = document.createElement("span");
      timeSpan.className = "chapter-time";
      timeSpan.textContent = formatTime(ch.start);
      btn.append(titleSpan, timeSpan);
      btn.addEventListener("click", () => {
        audio.currentTime = ch.start;
        autoScroll = true;
        btnResumeScroll.classList.add("hidden");
        closeChaptersModal();
        updateUIForTime(ch.start, true);
        audio.play().catch(() => {});
        persistProgress(true);
      });
      chaptersList.appendChild(btn);
    });
    chaptersModal.classList.remove("hidden");
  }

  function closeChaptersModal() {
    chaptersModal.classList.add("hidden");
  }

  btnChapters.addEventListener("click", openChaptersModal);
  btnCloseChapters.addEventListener("click", closeChaptersModal);
  chaptersBackdrop.addEventListener("click", closeChaptersModal);

  btnBackLibrary.addEventListener("click", async () => {
    persistProgress(true);
    cleanupAudioUrls();
    currentBook = null;
    playerView.classList.remove("active");
    libraryView.classList.add("active");
    await renderLibrary();
  });

  // Audio Events
  audio.addEventListener("play", () => {
    if (currentBook && currentBook.progress?.playbackRate) {
      const targetRate = currentBook.progress.playbackRate;
      if (Math.abs(audio.playbackRate - targetRate) > 0.01) {
        audio.playbackRate = targetRate;
      }
    }
    updatePlayButton();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  });
  audio.addEventListener("pause", () => {
    updatePlayButton();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    persistProgress(true);
  });
  audio.addEventListener("timeupdate", () => {
    updateUIForTime(audio.currentTime, false);
    persistProgress(false);
  });
  audio.addEventListener("seeked", () => persistProgress(true));
  audio.addEventListener("ended", () => {
    persistProgress(true);
    updatePlayButton();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") persistProgress(true);
  });
  window.addEventListener("pagehide", () => persistProgress(true));

  // Init
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
  renderLibrary();
})();
