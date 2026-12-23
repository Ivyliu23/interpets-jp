const SHELL_CACHE = 'interpets-jp-shell-v4';
const AUDIO_CACHE = 'interpets-jp-audio-v2';
const BASE = '/interpets-jp/';

const CORE_ASSETS = [
  BASE,
  `${BASE}index.html`,
  `${BASE}manifest.webmanifest`,
  `${BASE}data/curriculum.json`,
  `${BASE}data/cheat_sheet.json`,
  `${BASE}data/kana.json`,
  `${BASE}icons/icon-192.png`,
  `${BASE}icons/apple-touch-icon.png`,
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(CORE_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith('interpets-jp-') && k !== SHELL_CACHE && k !== AUDIO_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

/**
 * Properly serve HTTP Range (206 Partial Content) from a cached MP3 response.
 * Crucial for iOS Safari <audio> offline playback, seeking, and lock-screen playback.
 */
async function serveRangeResponse(request, cachedResponse) {
  const rangeHeader = request.headers.get('range');
  if (!rangeHeader) {
    return cachedResponse;
  }
  const arrayBuffer = await cachedResponse.arrayBuffer();
  const total = arrayBuffer.byteLength;
  const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
  if (!match) {
    return new Response(arrayBuffer, {
      status: 200,
      headers: {
        'Content-Type': cachedResponse.headers.get('Content-Type') || 'audio/mpeg',
        'Content-Length': String(total),
        'Accept-Ranges': 'bytes',
      },
    });
  }
  const start = parseInt(match[1], 10);
  const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
  if (start >= total || start > end) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }
  const slice = arrayBuffer.slice(start, end + 1);
  return new Response(slice, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': cachedResponse.headers.get('Content-Type') || 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(slice.byteLength),
      'Accept-Ranges': 'bytes',
    },
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) {
    return;
  }

  // Audio MP3 files: Cache-First with full Range/206 support
  if (url.pathname.endsWith('.mp3')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(AUDIO_CACHE);
        const canonicalKey = new Request(url.href);
        let cached = await cache.match(canonicalKey);
        if (!cached) {
          try {
            const netRes = await fetch(canonicalKey);
            if (netRes && netRes.status === 200) {
              await cache.put(canonicalKey, netRes.clone());
              cached = netRes;
            } else {
              return netRes;
            }
          } catch {
            return new Response('Offline audio not cached yet', { status: 503 });
          }
        }
        return serveRangeResponse(req, cached);
      })()
    );
    return;
  }

  // JSON data: Network-First with Cache fallback (so Milestone 2 updates smoothly when online)
  if (url.pathname.endsWith('.json')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        try {
          const netRes = await fetch(req);
          if (netRes && netRes.status === 200) {
            cache.put(req, netRes.clone());
          }
          return netRes;
        } catch {
          const cached = await cache.match(req);
          return cached || new Response('{}', { status: 503 });
        }
      })()
    );
    return;
  }

  // Navigation / index.html: Network-First with cache fallback so future updates never load stale hashed JS/CSS
  if (req.mode === 'navigate' || url.pathname === BASE || url.pathname.endsWith('.html')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        try {
          const netRes = await fetch(req, { cache: 'no-cache' });
          if (netRes && netRes.status === 200) {
            cache.put(`${BASE}index.html`, netRes.clone());
            cache.put(BASE, netRes.clone());
          }
          return netRes;
        } catch {
          return (
            (await cache.match(req)) ||
            (await cache.match(`${BASE}index.html`)) ||
            (await cache.match(BASE)) ||
            new Response('Offline', { status: 503 })
          );
        }
      })()
    );
    return;
  }

  // Hashed JS / CSS / static icons: Cache-First + background revalidate
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(req);
      const fetchPromise = fetch(req)
        .then((netRes) => {
          if (netRes && netRes.status === 200) {
            cache.put(req, netRes.clone());
          }
          return netRes;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(fetchPromise);
        return cached;
      }
      const net = await fetchPromise;
      if (net) return net;
      return new Response('Offline', { status: 503 });
    })()
  );
});

self.addEventListener('message', (event) => {
  const { type, urls, keepUrls, requestId } = event.data || {};
  const reply = (payload) => {
    if (event.source && event.source.postMessage) {
      event.source.postMessage({ requestId, ...payload });
    }
  };

  if (type === 'CACHE_AUDIO_URLS' && Array.isArray(urls)) {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(AUDIO_CACHE);
        let done = 0;
        let failed = 0;
        for (const u of urls) {
          const fullUrl = new URL(u, self.location.origin).href;
          const existing = await cache.match(fullUrl);
          if (!existing) {
            try {
              const res = await fetch(fullUrl);
              if (res.status === 200) {
                await cache.put(fullUrl, res);
              } else {
                failed++;
              }
            } catch {
              failed++;
            }
          }
          done++;
          if (done % 5 === 0 || done === urls.length) {
            reply({ type: 'CACHE_PROGRESS', done, total: urls.length, failed });
          }
        }
        reply({ type: 'CACHE_DONE', done, total: urls.length, failed });
      })()
    );
  } else if (type === 'CLEAR_UNUSED_AUDIO' && Array.isArray(keepUrls)) {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(AUDIO_CACHE);
        const keepSet = new Set(keepUrls.map((u) => new URL(u, self.location.origin).href));
        const keys = await cache.keys();
        let removed = 0;
        for (const req of keys) {
          if (!keepSet.has(req.url)) {
            await cache.delete(req);
            removed++;
          }
        }
        reply({ type: 'CLEAR_DONE', removed });
      })()
    );
  } else if (type === 'GET_CACHE_STATS') {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(AUDIO_CACHE);
        const keys = await cache.keys();
        let totalBytes = 0;
        for (const req of keys) {
          const res = await cache.match(req);
          if (res) {
            const cl = res.headers.get('Content-Length');
            if (cl) {
              totalBytes += parseInt(cl, 10) || 0;
            } else {
              const buf = await res.clone().arrayBuffer();
              totalBytes += buf.byteLength;
            }
          }
        }
        reply({ type: 'CACHE_STATS', count: keys.length, bytes: totalBytes });
      })()
    );
  }
});
