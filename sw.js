// =====================================================================
// Tokyo Transit Guard — 離線快取（Service Worker）
// 有網路時：網頁一律抓最新版，同時存一份；沒網路時：用存下來的那份。
// 改了這個檔案要讓手機更新，就把 VERSION 的數字加 1。
// =====================================================================
const VERSION = 'v1';
const SHELL_CACHE = `tg-shell-${VERSION}`;
const RUNTIME_CACHE = `tg-runtime-${VERSION}`;
const TILE_CACHE = `tg-tiles-${VERSION}`;
const DATA_CACHE = `tg-data-${VERSION}`;
const MAX_TILES = 1500;

// App 本體
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];
// 外部程式庫與字型（第一次開啟就先存起來）
const CDN = [
  'https://cdn.tailwindcss.com',
  'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css',
  'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js',
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800&family=Noto+Sans+TC:wght@400;500;700;900&display=swap'
];

// 這些是即時連線（資料庫、登入、AI），不要快取
const BYPASS_HOSTS = [
  'firebaseio.com', 'firebasedatabase.app', 'identitytoolkit.googleapis.com', 'securetoken.googleapis.com',
  'firebaseinstallations.googleapis.com', 'www.googleapis.com', 'apis.google.com', 'accounts.google.com',
  'firebaseapp.com', 'workers.dev'
];
// 天氣、匯率：有網路抓新的，沒網路用上次的
const DATA_HOSTS = ['api.open-meteo.com', 'archive-api.open-meteo.com', 'open.er-api.com'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL_CACHE);
    await Promise.all(SHELL.map(u => shell.add(u).catch(() => {})));
    const rt = await caches.open(RUNTIME_CACHE);
    await Promise.all(CDN.map(u => cacheOne(rt, u)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keep = [SHELL_CACHE, RUNTIME_CACHE, TILE_CACHE, DATA_CACHE];
    for (const k of await caches.keys()) if (!keep.includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

// 網頁把「已經載入過的資源」清單傳過來，補存起來（字型、地圖樣式等）
self.addEventListener('message', event => {
  const { type, urls } = event.data || {};
  if (type !== 'CACHE_URLS' || !Array.isArray(urls)) return;
  event.waitUntil((async () => {
    const rt = await caches.open(RUNTIME_CACHE);
    const tiles = await caches.open(TILE_CACHE);
    for (const u of urls.slice(0, 400)) {
      let url;
      try { url = new URL(u); } catch { continue; }
      if (!/^https?:$/.test(url.protocol) || isBypass(url) || DATA_HOSTS.includes(url.hostname)) continue;
      const target = url.hostname === 'tiles.openfreemap.org' ? tiles : rt;
      if (!(await target.match(u))) await cacheOne(target, u);
    }
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (!/^https?:$/.test(url.protocol) || isBypass(url)) return;

  if (req.mode === 'navigate') { event.respondWith(networkFirstPage(req)); return; }
  if (DATA_HOSTS.includes(url.hostname)) { event.respondWith(networkFirst(req, DATA_CACHE)); return; }
  if (url.hostname === 'tiles.openfreemap.org') { event.respondWith(staleWhileRevalidate(req, TILE_CACHE, MAX_TILES)); return; }
  event.respondWith(staleWhileRevalidate(req, RUNTIME_CACHE));
});

function isBypass(url) {
  return BYPASS_HOSTS.some(h => url.hostname === h || url.hostname.endsWith(`.${h}`));
}

async function cacheOne(cache, u) {
  try {
    let res = await fetch(u, { mode: 'cors', credentials: 'omit' });
    if (!res.ok) throw new Error(res.status);
    await cache.put(u, res);
  } catch {
    try { const res = await fetch(u, { mode: 'no-cors' }); await cache.put(u, res); } catch { /* 沒網路就算了 */ }
  }
}

async function networkFirstPage(req) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put('./index.html', res.clone());
    return res;
  } catch {
    return (await cache.match('./index.html')) || (await cache.match('./')) ||
      new Response('<h1 style="font-family:sans-serif;padding:24px">沒有網路，而且這台手機還沒存過離線版。請連上網路打開一次。</h1>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw new Error('offline');
  }
}

async function staleWhileRevalidate(req, cacheName, maxEntries = 0) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  const update = fetch(req).then(async res => {
    if (res.ok || res.type === 'opaque') {
      await cache.put(req, res.clone());
      if (maxEntries) trim(cache, maxEntries);
    }
    return res;
  }).catch(() => null);
  if (hit) { update; return hit; }
  const res = await update;
  return res || new Response('', { status: 504, statusText: 'offline' });
}

async function trim(cache, max) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}
