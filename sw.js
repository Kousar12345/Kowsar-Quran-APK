"use strict";
importScripts("/offline-store.js", "/quran-index.js", "/quran-inflate.js", "/quran-archive.js");
const storage = self.KowsarStore;
const migrationPrefix = "kowsar-reader-shell-";
const migrationCache = migrationPrefix + self.KowsarShellVersion;

function savedApk(files) {
  return files?.find(file => file.sha256 === self.KowsarQuranIndex.sha256 && file.url.endsWith(".apk"));
}

function readerShellAsset(path) {
  return path === "/" || path === "/quran/" || /\.(?:html|js|css)$/.test(path);
}

async function migrateReaderShell() {
  const snapshot = (await storage.get("library").catch(() => null))?.active;
  // A first-time visitor downloads the full release only via the existing save command.
  if (!savedApk(snapshot?.files)) return;
  if (snapshot.version.split(":")[0] === self.KowsarShellVersion) return;
  const options = {cache:"no-store", credentials:"same-origin", redirect:"error"};
  const inventoryResponse = await fetch("/offline-assets.json", options);
  if (!inventoryResponse.ok) throw new Error("Offline inventory unavailable");
  const inventory = await inventoryResponse.json();
  if (inventory.version !== self.KowsarShellVersion) throw new Error("Release changed during update");
  const oldFiles = new Map(snapshot.files.map(file => [file.url, file]));
  const changed = inventory.assets.filter(entry =>
    readerShellAsset(entry.url) && oldFiles.get(entry.url)?.sha256 !== entry.sha256);
  // Install this small update atomically with its worker. A failed or interrupted
  // install leaves the old worker, saved APK and verified snapshot available.
  const cache = await caches.open(migrationCache);
  for (const entry of changed) {
    const response = await fetch(entry.downloadUrl || entry.url, options);
    if (!response.ok) throw new Error("Reader update unavailable");
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== entry.bytes || await storage.digest(bytes) !== entry.sha256) {
      throw new Error("Reader update verification failed");
    }
    const headers = new Headers(response.headers);
    headers.delete("Content-Encoding");
    headers.delete("Transfer-Encoding");
    headers.set("Content-Length", String(bytes.byteLength));
    if (entry.url === "/" || entry.url === "/quran/") headers.set("Content-Type", "text/html; charset=utf-8");
    await cache.put(entry.url, new Response(bytes, {headers}));
  }
  const manifest = await fetch("/manifest.webmanifest", options);
  if (!manifest.ok) throw new Error("Manifest update unavailable");
  const updated = await manifest.json();
  // Retain the icon set that this device has actually saved.
  const previous = await savedResponse(new Request(new URL("/manifest.webmanifest", location.origin)), oldFiles.get("/manifest.webmanifest"));
  if (previous) {
    const savedManifest = await previous.json();
    if (Array.isArray(savedManifest.icons)) updated.icons = savedManifest.icons;
  }
  await cache.put("/manifest.webmanifest", new Response(JSON.stringify(updated), {
    headers:{"Content-Type":"application/manifest+json; charset=utf-8"}
  }));
}

self.addEventListener("install", event => event.waitUntil(migrateReaderShell().then(() => self.skipWaiting())));
self.addEventListener("activate", event => event.waitUntil((async () => {
  for (const name of await caches.keys()) {
    if (name.startsWith(migrationPrefix) && name !== migrationCache) await caches.delete(name);
  }
  await self.clients.claim();
})()));

function rangeFor(header, total) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2]) || !total) return null;
  const first = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
  const last = match[1] && match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first > last || first >= total) return null;
  return {first, last};
}

async function savedResponse(request, file) {
  if (!file) return null;
  const cache = await caches.open(storage.cacheName);
  const headers = new Headers(file.headers);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Type", file.type || "application/octet-stream");
  headers.set("Cache-Control", "no-store");
  const range = request.headers.get("Range");
  const ifRange = request.headers.get("If-Range");
  const partial = range && (!ifRange || ifRange === headers.get("ETag") || ifRange === headers.get("Last-Modified"));
  const bounds = partial ? rangeFor(range, file.bytes) : {first:0, last:file.bytes - 1};
  if (!bounds) {
    headers.set("Content-Range", "bytes */" + file.bytes);
    return new Response(null, {status:416, headers});
  }
  const {first, last} = bounds;
  const status = partial ? 206 : 200;
  headers.set("Content-Length", String(last - first + 1));
  if (partial) headers.set("Content-Range", "bytes " + first + "-" + last + "/" + file.bytes);
  if (request.method === "HEAD" || !file.bytes) return new Response(null, {status, headers});
  let index = Math.floor(first / storage.chunkSize);
  let chunk = await cache.match(storage.key(file, index));
  if (!chunk) return null;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const part = chunk || await cache.match(storage.key(file, index));
        if (!part) throw new Error("Saved media part is missing.");
        chunk = null;
        const data = new Uint8Array(await part.arrayBuffer());
        const offset = index * storage.chunkSize;
        controller.enqueue(data.subarray(Math.max(first - offset, 0), Math.min(last - offset + 1, data.byteLength)));
        index++;
        if (index * storage.chunkSize > last) controller.close();
      } catch (error) { controller.error(error); }
    }
  });
  return new Response(body, {status, headers});
}

async function fromSavedApk(request, file) {
  return self.KowsarQuran.respond(request, self.KowsarQuranIndex, async (offset, length) => {
    if (!length) return new Blob([]).stream();
    const end = offset + length - 1;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || offset < 0 || end < offset || end >= file.bytes) {
      throw new Error("Archive entry exceeds saved APK");
    }
    const slice = new Request(new URL(file.url, location.origin), {headers:{Range:"bytes=" + offset + "-" + end}});
    const response = await savedResponse(slice, file);
    if (response?.status !== 206 || !response.body) throw new Error("Saved APK unavailable");
    return response.body;
  });
}

async function respond(request, path) {
  const library = await storage.get("library").catch(() => null);
  const files = library?.active?.files;
  if (path.startsWith("/quran/content/")) {
    const apk = savedApk(files);
    if (apk) {
      try { return await fromSavedApk(request, apk); } catch { /* Recover from evicted device storage online. */ }
    }
    return fetch(request);
  }
  const file = files?.find(entry => entry.url === path || entry.aliases?.includes(path));
  const hasCurrentSnapshot = library?.active?.version?.split(":")[0] === self.KowsarShellVersion;
  let migration = !hasCurrentSnapshot && files && (readerShellAsset(path) || path === "/manifest.webmanifest")
    ? await caches.match(new URL(path, location.origin), {cacheName:migrationCache}) : null;
  if (migration && request.method === "HEAD") migration = new Response(null, {headers:migration.headers});
  if (!file && !migration) return fetch(request);
  // Uploaded media have immutable addresses. Serve them directly, including Safari byte probes.
  if (path.startsWith("/media/") || (file?.immutable && file.url === path)) {
    const local = await savedResponse(request, file);
    if (local) return local;
  }
  let timer;
  try {
    const response = await Promise.race([
      fetch(request),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Offline fallback")), 4500); })
    ]);
    if (response.status < 500) return response;
    return migration || await savedResponse(request, file) || response;
  } catch (error) {
    const local = migration || await savedResponse(request, file);
    if (!local) throw error;
    return local;
  } finally { clearTimeout(timer); }
}

self.addEventListener("fetch", event => {
  const req = event.request, url = new URL(req.url);
  if (url.origin !== location.origin || !["GET","HEAD"].includes(req.method) || req.headers.has("X-Kowsar-Network")) return;
  if (url.pathname === "/admin" || url.pathname === "/admin.js" || url.pathname.startsWith("/admin/")) return;
  if (url.pathname.startsWith("/api/") && url.pathname !== "/api/content") return;
  if (url.pathname === "/quran") {
    url.pathname = "/quran/";
    event.respondWith(Response.redirect(url.href, 308));
    return;
  }
  let path = url.pathname + url.search;
  if (req.mode === "navigate") {
    if (url.pathname === "/" || url.pathname === "/index.html") path = "/";
    if (url.pathname === "/quran/" || url.pathname === "/quran/index.html") path = "/quran/";
  }
  event.respondWith(respond(req, path));
});
