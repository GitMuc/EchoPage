const CACHE_NAME = "echopage-shell-v4";
const AUDIO_CACHE = "echopage-audio-v1";
const MAX_RANGE_CHUNK = 2 * 1024 * 1024; // 2 MB per Range response for instant iOS seeking
const audioBlobCache = new Map();
const ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./zip.js",
  "./db.js",
  "./app.js",
  "./manifest.json",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png"
];

self.addEventListener("install", (event) => {
  // Un asset mancante non deve far fallire l'installazione: gli altri vengono salvati comunque
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        ASSETS.map((url) =>
          fetch(url, { cache: "reload" }).then((resp) => {
            if (resp.ok) return cache.put(url, resp);
          })
        )
      )
    )
  );
  self.skipWaiting();
});

async function staleWhileRevalidate(event) {
  const req = event.request;
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req, { ignoreSearch: true });
  const network = fetch(req).then((resp) => {
    if (resp && resp.status === 200 && resp.type === "basic") {
      cache.put(req, resp.clone());
    }
    return resp;
  });
  if (cached) {
    event.waitUntil(network.catch(() => {}));
    return cached;
  }
  try {
    return await network;
  } catch (_) {
    if (req.mode === "navigate") {
      const shell = await cache.match("./index.html", { ignoreSearch: true });
      if (shell) return shell;
    }
    return Response.error();
  }
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== AUDIO_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "EVICT_AUDIO" && event.data.url) {
    audioBlobCache.delete(event.data.url);
  }
});

async function getAudioBlob(url) {
  const mem = audioBlobCache.get(url);
  if (mem) return mem;

  const cache = await caches.open(AUDIO_CACHE);
  const cached = await cache.match(url);
  if (!cached) return null;

  const blob = await cached.blob();
  const contentType = cached.headers.get("Content-Type") || blob.type || "audio/mp4";
  const entry = { blob, contentType };
  audioBlobCache.set(url, entry);
  return entry;
}

// Formato a pezzi (import recenti): ogni richiesta legge solo il pezzo che serve,
// così il service worker non carica mai l'intero audio in memoria.
const PIECE_SIZE = 2 * 1024 * 1024; // deve coincidere con AUDIO_PIECE_SIZE in app.js

function parseRange(header, size) {
  let start = 0;
  let end = size - 1;
  const m = header ? /bytes=(\d*)-(\d*)/.exec(header) : null;
  if (m) {
    if (m[1] === "" && m[2] !== "") {
      start = Math.max(0, size - parseInt(m[2], 10));
    } else {
      if (m[1] !== "") start = parseInt(m[1], 10);
      if (m[2] !== "") end = Math.min(size - 1, parseInt(m[2], 10));
    }
  }
  if (size <= 0 || start < 0 || start >= size || start > end) return null;
  return { start, end };
}

async function handlePiecewiseAudio(request, cache, base, meta) {
  const range = parseRange(request.headers.get("range"), meta.size);
  if (!range) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${meta.size}` } });
  }
  const idx = Math.floor(range.start / PIECE_SIZE);
  const pieceStart = idx * PIECE_SIZE;
  const end = Math.min(range.end, pieceStart + PIECE_SIZE - 1);
  const pieceResp = await cache.match(`${base}__p${idx}`);
  if (!pieceResp) {
    return new Response("Audio piece missing", { status: 404 });
  }
  const piece = await pieceResp.blob();
  const sliced = piece.slice(range.start - pieceStart, end - pieceStart + 1, meta.type);
  return new Response(sliced, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": meta.type,
      "Content-Length": String(sliced.size),
      "Content-Range": `bytes ${range.start}-${end}/${meta.size}`,
      "Accept-Ranges": "bytes"
    }
  });
}

async function handleAudioRequest(request) {
  const base = request.url;
  const cache = await caches.open(AUDIO_CACHE);
  const metaResp = await cache.match(`${base}__meta`);
  if (metaResp) {
    return handlePiecewiseAudio(request, cache, base, await metaResp.json());
  }
  return handleLegacyAudioRequest(request);
}

// Formato legacy: intero file in una sola voce di cache (import precedenti)
async function handleLegacyAudioRequest(request) {
  const entry = await getAudioBlob(request.url);
  if (!entry) {
    return new Response("Audio not found", { status: 404 });
  }

  const { blob, contentType } = entry;
  const total = blob.size;
  const rangeHeader = request.headers.get("range");
  if (!rangeHeader) {
    return new Response(blob, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(total),
        "Accept-Ranges": "bytes"
      }
    });
  }

  const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
  if (!match) {
    return new Response(blob, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(total),
        "Accept-Ranges": "bytes"
      }
    });
  }

  let start = match[1] ? parseInt(match[1], 10) : 0;
  let end = match[2] ? parseInt(match[2], 10) : Math.min(total - 1, start + MAX_RANGE_CHUNK - 1);
  if (Number.isNaN(start) || start < 0) start = 0;
  if (Number.isNaN(end) || end >= total) end = total - 1;
  if (end - start + 1 > MAX_RANGE_CHUNK) {
    end = start + MAX_RANGE_CHUNK - 1;
  }
  if (start > end || start >= total) {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${total}` }
    });
  }

  const sliced = blob.slice(start, end + 1, contentType);
  return new Response(sliced, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(sliced.size),
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Accept-Ranges": "bytes"
    }
  });
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  if (event.request.url.includes("/__audio__/")) {
    event.respondWith(handleAudioRequest(event.request));
    return;
  }
  // Stale-while-revalidate: risposta immediata dalla cache (funziona offline e con rete lenta),
  // mentre in background si scarica la versione nuova per il prossimo avvio.
  event.respondWith(staleWhileRevalidate(event));
});
