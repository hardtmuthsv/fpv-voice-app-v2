importScripts("./pwa-assets.js");

const CACHE_VERSION = "1";
const SCOPE = new URL(self.registration.scope);
const ASSETS = new Set(self.PWA_ASSETS.map((asset) => new URL(asset, SCOPE).href));
const STORE = "assets";

// v1 clears Cache Storage across the GitHub Pages origin when it activates.
const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("fpv-voice-app-v2-offline", 1);
  request.onupgradeneeded = () => request.result.createObjectStore(STORE);
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
}

async function installAssets() {
  const assets = await Promise.all([...ASSETS].map(async (url) => {
    const response = await fetch(url, { cache: "reload" });
    if (!response.ok || response.status !== 200) throw new Error(`Cannot cache ${url}`);
    return [url, await response.blob()];
  }));
  const transaction = (await database).transaction(STORE, "readwrite");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(STORE);
  for (const [url, blob] of assets) store.put(blob, [CACHE_VERSION, url]);
  store.put(true, [CACHE_VERSION, "ready"]);
  await done;
}

async function deleteOldAssets() {
  const transaction = (await database).transaction(STORE, "readwrite");
  const done = transactionDone(transaction);
  const request = transaction.objectStore(STORE).openCursor();
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    if (cursor.key[0] !== CACHE_VERSION) cursor.delete();
    cursor.continue();
  };
  await done;
}

async function readAsset(url) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).get([CACHE_VERSION, url]);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function audioResponse(blob, range) {
  const headers = { "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes" };
  if (!range) return new Response(blob, { headers: { ...headers, "Content-Length": blob.size } });

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, blob.size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), blob.size - 1) : blob.size - 1;
    if (start <= end) {
      const slice = blob.slice(start, end + 1);
      return new Response(slice, { status: 206, headers: {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${blob.size}`,
        "Content-Length": slice.size,
      } });
    }
  }
  return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${blob.size}` } });
}

self.addEventListener("install", (event) => {
  event.waitUntil(installAssets().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    await deleteOldAssets();
    await self.clients.claim();
    const clients = await self.clients.matchAll();
    clients.forEach((client) => client.postMessage({ type: "OFFLINE_CACHE_STATUS", status: "Ready" }));
  })());
});

self.addEventListener("message", (event) => {
  if (event.data?.type !== "CHECK_OFFLINE_CACHE") return;
  event.waitUntil((async () => {
    const ready = await readAsset("ready").catch(() => false);
    event.source?.postMessage({ type: "OFFLINE_CACHE_STATUS", status: ready ? "Ready" : "Error" });
  })());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  const asset = request.mode === "navigate" ? url.origin + url.pathname : url.href;
  if (!ASSETS.has(asset)) return;

  event.respondWith((async () => {
    const blob = await readAsset(asset).catch(() => null);
    if (!blob) return fetch(request);
    if (url.pathname.endsWith(".mp3")) return audioResponse(blob, request.headers.get("Range"));
    const type = url.pathname.endsWith(".js") ? "text/javascript" : blob.type;
    return new Response(blob, { headers: { "Content-Type": type } });
  })());
});
