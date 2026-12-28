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
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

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

async function handleAudioRequest(request) {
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
  // Network-first: con rete si ottiene sempre la versione più recente;
  // offline si ricorre alla copia in cache.
  event.respondWith(
    fetch(event.request).then((resp) => {
      if (resp && resp.status === 200 && resp.type === "basic") {
        const clone = resp.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
      }
      return resp;
    }).catch(() =>
      caches.match(event.request).then((cached) => cached || caches.match("./index.html"))
    )
  );
});
