// ============================================================
// === KAERI EDTECH QUIZ ENGINE - HYBRID MASTER (v11.9 MERGED) ===
// === Server-Side Access + Local Content + Doc Delivery + KaTeX + Smart TTS + Markdown ===
// === Enhanced with Silent Revalidation, Expiry Display, and Analytics ===
// === NEW: Professional Revision Kit Generator (Branded Covers + Session Metadata) ===
// === ADDITIVE SAFE UPDATES: Subscription guide idempotency + extra plan info helper ===
// === v1.1 PATCH: KAERI_CONFIG + PRICE_MAP consolidation (behavior unchanged) ===
// === v1.2 PATCH: MCQ manifest loader (per-term lazy loading; demo contract unchanged) ===
// === v1.3 PATCH: SYSTEM_CONFIG from getSystemConfig + MCQ wrong-answer pool (no PRICE_MAP live) ===
// === v1.4 PATCH: no hardcoded prices/durations anywhere; race-free plan cards; streak-based MCQ pool + banner ===
// === v1.5 PATCH: reader (voice/speed/pause/replay), pool right/wrong tally + building, ghost functions wired or removed ===
// === v1.6 PATCH: naturalSort applied to unit and sub-topic ordering ===
// === v1.7 PATCH: STRICTLY TWO BACKENDS ONLY (Gatekeeper & AMB-PAY) ===
// === v1.8 PATCH: PWA layer - installable, app-shell cache, offline page, update notice (video worker untouched) ===
// ============================================================


// ── App version (PWA) ───────────────────────────────────────────────────────
// RELEASE RULE: change this value, and the matching <meta name="kaeri-app-version"> in index.html,
// every time ANY app file changes (index.html, script.js, ExamCountdown.js ...). Editing this line also
// changes script.js, and that is what makes browsers notice that a new service worker exists.
const KAERI_APP_VERSION = '2026.12.30-disclaimer2';

// ============================================================================
// === VIDEO SERVICE WORKER (merged) ==========================================
// This same file is also registered as the service worker (see _vidEnsureSW).
// In the worker, the page code below cannot run (no DOM), so we only install
// harmless shims and the video range proxy, then every UI statement is inert.
// ============================================================================
const _IS_SW = (typeof ServiceWorkerGlobalScope !== 'undefined') && (self instanceof ServiceWorkerGlobalScope);
if (_IS_SW) {
    (function () {
        const noop = function () {};
        const fakeEl = function () { return { style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: function () { return false; } }, setAttribute: noop, appendChild: noop, addEventListener: noop, querySelector: function () { return null; }, querySelectorAll: function () { return []; } }; };
        const store = function () { return { getItem: function () { return null; }, setItem: noop, removeItem: noop, clear: noop, key: function () { return null; }, length: 0 }; };
        self.window = self;
        self.document = { hidden: false, readyState: 'complete', addEventListener: noop, removeEventListener: noop, getElementById: function () { return null; }, querySelector: function () { return null; }, querySelectorAll: function () { return []; }, createElement: fakeEl, head: fakeEl(), body: fakeEl(), documentElement: fakeEl() };
        try { self.localStorage = store(); } catch (e) {}
        try { self.sessionStorage = store(); } catch (e) {}
        if (typeof self.MutationObserver === 'undefined') self.MutationObserver = function () { return { observe: noop, disconnect: noop }; };
    })();
    (function () {
        const CHUNK = 3 * 1024 * 1024;
        const CACHE = 'kaeri-video-chunks-v1';
        const SCOPE = self.registration.scope;

        const metaMem = {};     // fileId → { total, mime }
        const ctxMem = {};      // fileId → { u, c, e, d }
        const inflight = {};    // "fileId:idx" → Promise<Uint8Array>
        const stopFlags = {};   // fileId → true while a background fill must stop

        self.addEventListener('install', function () { self.skipWaiting(); });
        self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

        function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
        function keyFor(kind, id, idx) {
          var p = '__' + kind + '__/' + encodeURIComponent(id) + (idx === undefined ? '' : '/' + idx);
          return new Request(new URL(p, SCOPE).href);
        }
        function b64ToBytes(b64) {
          var bin = atob(b64), out = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
          return out;
        }
        function replyCode(j) { return j && (j.code || (j.data && j.data.code)); }
        function isDenial(j) {
          var c = replyCode(j);
          return !!j && (c === 'SESSION_INVALID' || c === 'SCOPE_DENIED' || c === 'DRIVE_UNAVAILABLE' ||
            /revoked|expired|mismatch|not found|denied|unavailable|different account/i.test(String(j.message || '')));
        }
        function post(msg) {
          return self.clients.matchAll({ includeUncontrolled: true }).then(function (cs) {
            cs.forEach(function (c) { c.postMessage(msg); });
          });
        }
        function failWith(id, e) {
          var reply = (e && e.reply) || { success: false, message: (e && e.message) || 'Download failed' };
          return post({ type: 'VID_FAIL', id: id, reply: reply });
        }

        async function getCtx(id) {
          if (ctxMem[id]) return ctxMem[id];
          var hit = await (await caches.open(CACHE)).match(keyFor('kctx', id));
          if (hit) { ctxMem[id] = await hit.json(); return ctxMem[id]; }
          var err = new Error('Session required'); err.reply = { success: false, message: 'Session required', code: 'SESSION_INVALID' };
          throw err;
        }

        // One Gatekeeper call = one chunk (3 attempts, stops early when the answer is a real denial).
        async function callGatekeeper(ctx, id, idx) {
          var last = null;
          for (var a = 0; a < 3; a++) {
            try {
              var res = await fetch(ctx.u, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({ action: 'get_video_chunk', file_id: id, start: idx * CHUNK, length: CHUNK,
                  session: { code: ctx.c, email: ctx.e, device_fp: ctx.d } })
              });
              var j = await res.json();
              if (j && j.success && j.data && typeof j.data.base64 === 'string') return j;
              last = j;
              if (isDenial(j)) break;
            } catch (e) { last = { success: false, message: 'Network error' }; }
            await sleep(800 * (a + 1));
          }
          var err = new Error((last && last.message) || 'Download failed');
          err.reply = last;
          throw err;
        }

        async function storeChunk(id, idx, j, bytes) {
          metaMem[id] = { total: j.data.total, mime: j.data.mimeType || 'video/mp4' };
          try {
            var cache = await caches.open(CACHE);
            await cache.put(keyFor('kmeta', id), new Response(JSON.stringify(metaMem[id]), { headers: { 'Content-Type': 'application/json' } }));
            await cache.put(keyFor('kchunk', id, idx), new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));
          } catch (e) { /* storage full: playback still works, it just is not saved */ }
        }

        async function getChunk(id, idx, ctx) {
          var cache = await caches.open(CACHE);
          var hit = await cache.match(keyFor('kchunk', id, idx));
          if (hit) return new Uint8Array(await hit.arrayBuffer());
          var fk = id + ':' + idx;
          if (inflight[fk]) return inflight[fk];
          var p = (async function () {
            var j = await callGatekeeper(ctx, id, idx);
            var bytes = b64ToBytes(j.data.base64);
            await storeChunk(id, idx, j, bytes);
            return bytes;
          })();
          inflight[fk] = p;
          try { return await p; } finally { delete inflight[fk]; }
        }

        async function getMeta(id, ctx) {
          if (metaMem[id]) return metaMem[id];
          var hit = await (await caches.open(CACHE)).match(keyFor('kmeta', id));
          if (hit) { metaMem[id] = await hit.json(); return metaMem[id]; }
          await getChunk(id, 0, ctx);
          if (!metaMem[id]) {   // chunk 0 was cached but meta was lost: ask the Gatekeeper once
            var j = await callGatekeeper(ctx, id, 0);
            await storeChunk(id, 0, j, b64ToBytes(j.data.base64));
          }
          return metaMem[id];
        }

        async function handle(req, id) {
          var ctx, meta;
          try { ctx = await getCtx(id); meta = await getMeta(id, ctx); }
          catch (e) { failWith(id, e); return new Response('Forbidden', { status: 403 }); }

          var total = meta.total, start = 0, end = total - 1;
          var rh = req.headers.get('range');
          var m = rh && /^bytes=(\d*)-(\d*)$/.exec(rh.trim());
          if (m) {
            if (m[1] === '' && m[2] !== '') start = Math.max(0, total - parseInt(m[2], 10));
            else { start = parseInt(m[1], 10); if (m[2] !== '') end = Math.min(parseInt(m[2], 10), total - 1); }
          }
          if (!(start >= 0) || start >= total || end < start) {
            return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + total } });
          }

          var firstIdx = Math.floor(start / CHUNK), lastIdx = Math.floor(end / CHUNK);
          var idx = firstIdx, cancelled = false;

          var body = new ReadableStream({
            async pull(controller) {
              if (cancelled) return;
              try {
                for (var k = 1; k <= 2; k++) if (idx + k <= lastIdx) getChunk(id, idx + k, ctx).catch(function () {});   // download ahead
                var bytes = await getChunk(id, idx, ctx);
                var base = idx * CHUNK;
                var from = Math.max(start, base) - base;
                var to = Math.min(end + 1, base + bytes.length) - base;
                controller.enqueue(bytes.subarray(from, to));
                idx++;
                if (idx > lastIdx) controller.close();
              } catch (e) { failWith(id, e); controller.error(e); }
            },
            cancel: function () { cancelled = true; }
          });

          var headers = { 'Content-Type': meta.mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), 'Cache-Control': 'no-store' };
          if (m) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
          return new Response(body, { status: m ? 206 : 200, headers: headers });
        }

        async function fillAll(id) {
          stopFlags[id] = false;
          var ctx, meta;
          try { ctx = await getCtx(id); meta = await getMeta(id, ctx); } catch (e) { failWith(id, e); return; }
          var count = Math.ceil(meta.total / CHUNK);
          var cache = await caches.open(CACHE);
          var missing = [];
          for (var i = 0; i < count; i++) if (!(await cache.match(keyFor('kchunk', id, i)))) missing.push(i);
          var done = count - missing.length;
          await post({ type: 'VID_FILL', id: id, done: done, count: count });
          var next = 0;
          async function worker() {
            while (!stopFlags[id]) {
              var n = next++;
              if (n >= missing.length) return;
              try { await getChunk(id, missing[n], ctx); }
              catch (e) { failWith(id, e); stopFlags[id] = true; return; }
              done = Math.min(count, done + 1);
              await post({ type: 'VID_FILL', id: id, done: done, count: count });
            }
          }
          await Promise.all([worker(), worker()]);
        }

        self.addEventListener('fetch', function (event) {
          var url = new URL(event.request.url);
          if (url.origin !== self.location.origin) return;
          var m = /\/__kvid__\/([^\/]+)\.mp4$/.exec(url.pathname);
          if (!m) return;
          event.respondWith(handle(event.request, decodeURIComponent(m[1])));
        });

        self.addEventListener('message', function (event) {
          var d = event.data || {};
          if (d.type === 'VID_CLAIM') { event.waitUntil(self.clients.claim()); return; }
          if (d.type === 'VID_CTX') {
            ctxMem[d.id] = d.ctx;
            event.waitUntil((async function () {
              try { await (await caches.open(CACHE)).put(keyFor('kctx', d.id), new Response(JSON.stringify(d.ctx))); } catch (e) {}
              if (event.ports && event.ports[0]) event.ports[0].postMessage('ok');
            })());
          } else if (d.type === 'VID_FILL') {
            event.waitUntil(fillAll(d.id));
          } else if (d.type === 'VID_STOP') {
            stopFlags[d.id] = true;
          }
        });
    })();
    // ── PWA APP-SHELL LAYER (v1.8) ───────────────────────────────────────────
    // Adds a versioned app-shell cache, an offline page, and runtime caches for learning content and
    // CDN libraries. It does NOT touch the video worker above: it never answers /__kvid__/ requests,
    // never touches 'kaeri-video-chunks-v1' or 'kaeri-doc-chunks-v1', and never caches Gatekeeper,
    // PAY-AMB or Google Drive traffic (those are other origins and are left to the network).
    (function () {
        const SCOPE = self.registration.scope;                 // e.g. https://x.github.io/KaeriEdTech/
        const BASE_PATH = new URL(SCOPE).pathname;
        const APP_PREFIX = 'kaeri-app-';
        const APP_CACHE = APP_PREFIX + KAERI_APP_VERSION;      // app code: replaced on every release
        const CONTENT_CACHE = 'kaeri-content-v1';              // assets/mcq, assets/terms, assets/flashcards ...: refreshed in the background
        const VENDOR_CACHE = 'kaeri-vendor-v1';                // KaTeX, pdf.js, SweetAlert2, web fonts
        const VENDOR_HOSTS = { 'cdn.jsdelivr.net': 1, 'cdnjs.cloudflare.com': 1, 'fonts.googleapis.com': 1, 'fonts.gstatic.com': 1 };
        const MUST_HAVE = ['index.html', 'script.js'];
        const SHELL = MUST_HAVE.concat(['offline.html', 'manifest.json', 'assets/logo.png',
            'assets/icons/icon-192.png', 'assets/icons/icon-512.png', 'assets/icons/icon-maskable-512.png',
            'ExamCountdown.js', 'ScoreCelebration.js', 'Advanced_SA.js']);
        const SHELL_SET = {};
        SHELL.forEach(function (p) { SHELL_SET[p] = 1; });
        const abs = function (p) { return new URL(p, SCOPE).href; };

        function broadcast(msg) {
            return self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (cs) {
                cs.forEach(function (c) { c.postMessage(msg); });
            });
        }

        // Install never fails because of a missing optional file or a weak connection: whatever is not
        // saved here is simply fetched from the network when it is needed, as before.
        async function precache() {
            const cache = await caches.open(APP_CACHE);
            await Promise.all(SHELL.map(async function (p) {
                try {
                    const res = await fetch(new Request(abs(p), { cache: 'reload' }));
                    if (res && res.ok) await cache.put(abs(p), res);
                } catch (e) {}
            }));
        }
        self.addEventListener('install', function (event) { event.waitUntil(precache()); });

        // Older app caches are removed only once this version has index.html and script.js saved.
        self.addEventListener('activate', function (event) {
            event.waitUntil((async function () {
                try {
                    const cur = await caches.open(APP_CACHE);
                    let complete = true;
                    for (let i = 0; i < MUST_HAVE.length; i++) { if (!(await cur.match(abs(MUST_HAVE[i])))) complete = false; }
                    if (complete) {
                        const keys = await caches.keys();
                        await Promise.all(keys.filter(function (k) { return k.indexOf(APP_PREFIX) === 0 && k !== APP_CACHE; })
                            .map(function (k) { return caches.delete(k); }));
                    }
                } catch (e) {}
                try { await broadcast({ type: 'KAERI_SW_ACTIVE', version: KAERI_APP_VERSION }); } catch (e) {}
            })());
        });

        // App code: saved copy first, so index.html and script.js always come from the same release.
        async function shellFirst(req) {
            const cache = await caches.open(APP_CACHE);
            const hit = await cache.match(req, { ignoreSearch: true });
            if (hit) return hit;
            const res = await fetch(req);
            if (res && res.ok) { try { await cache.put(req, res.clone()); } catch (e) {} }
            return res;
        }

        // Pages: the app itself (also with ?course= / ?ref= links) from the saved copy; any other page from the network.
        async function navigate(req, url) {
            const rel = url.pathname.slice(BASE_PATH.length);
            if (rel === '' || rel === 'index.html') {
                const cache = await caches.open(APP_CACHE);
                const hit = await cache.match(abs('index.html'));
                if (hit) return hit;
            }
            try { return await fetch(req); }
            catch (e) {
                const off = await caches.match(abs('offline.html'));
                return off || new Response('You are offline.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
            }
        }

        // Content and libraries: answer from the saved copy at once, refresh it in the background.
        // Only 200 responses are saved, so a missing file (404) is never stored and still reaches the page as a 404.
        async function refresh(event, req, cacheName, cors) {
            const cache = await caches.open(cacheName);
            const key = req.url;
            const hit = await cache.match(key, { ignoreVary: true });
            // CDN files are re-requested in CORS mode so the saved copy is a normal response, not an opaque one.
            const network = (async function () {
                const res = await fetch(cors ? new Request(req.url, { mode: 'cors', credentials: 'omit' }) : req);
                if (res && res.status === 200) { try { await cache.put(key, res.clone()); } catch (e) {} }
                return res;
            })();
            if (hit) { event.waitUntil(network.catch(function () {})); return hit; }
            try { return await network; } catch (e) { return Response.error(); }
        }

        self.addEventListener('fetch', function (event) {
            const req = event.request;
            if (req.method !== 'GET' || req.headers.has('range')) return;
            let url;
            try { url = new URL(req.url); } catch (e) { return; }
            if (url.origin === self.location.origin) {
                if (url.href.indexOf(SCOPE) !== 0) return;                 // other projects on the same github.io origin
                if (url.pathname.indexOf('/__kvid__/') !== -1) return;     // owned by the video worker above
                if (req.mode === 'navigate') { event.respondWith(navigate(req, url)); return; }
                const rel = url.pathname.slice(BASE_PATH.length);
                if (SHELL_SET[rel]) { event.respondWith(shellFirst(req)); return; }
                event.respondWith(refresh(event, req, CONTENT_CACHE, false));
                return;
            }
            if (VENDOR_HOSTS[url.hostname]) event.respondWith(refresh(event, req, VENDOR_CACHE, true));
        });

        // The page that loaded before this worker took control tells us what it already used, so the
        // second visit can work offline without waiting for a third.
        function target(href) {
            try {
                const u = new URL(href);
                if (u.origin === self.location.origin) {
                    if (u.href.indexOf(SCOPE) !== 0 || u.pathname.indexOf('/__kvid__/') !== -1) return null;
                    const rel = u.pathname.slice(BASE_PATH.length);
                    if (!rel || /\.html?$/i.test(rel) || SHELL_SET[rel]) return null;
                    return { name: CONTENT_CACHE, cors: false, url: u.href };
                }
                if (VENDOR_HOSTS[u.hostname]) return { name: VENDOR_CACHE, cors: true, url: u.href };
            } catch (e) {}
            return null;
        }
        async function warm(urls) {
            for (let i = 0; i < urls.length; i++) {
                const t = target(urls[i]);
                if (!t) continue;
                try {
                    const cache = await caches.open(t.name);
                    if (await cache.match(t.url, { ignoreVary: true })) continue;
                    const res = await fetch(t.cors ? new Request(t.url, { mode: 'cors', credentials: 'omit' }) : t.url);
                    if (res && res.status === 200) await cache.put(t.url, res);
                } catch (e) {}
            }
        }
        self.addEventListener('message', function (event) {
            const d = event.data || {};
            if (d.type === 'KAERI_WARM' && Array.isArray(d.urls)) event.waitUntil(warm(d.urls.slice(0, 120)));
            else if (d.type === 'KAERI_GET_VERSION' && event.ports && event.ports[0]) event.ports[0].postMessage({ version: KAERI_APP_VERSION });
        });
    })();
    // ── end PWA APP-SHELL LAYER ──
}

// --- CONFIGURATION ---

const KAERI_CONFIG = {
    // Brand
    brandName:          'Kaeri EdTech',
    brandTagline:       'Empowering Learners Through Smart Educational Technology',
    brandShort:         'KAERI EDTECH',
    siteUrl:            'https://kaerikalmar.github.io/KaeriEdTech',

    // ─── THE ONLY TWO ACTIVE BACKENDS ───
    
    // 1. Gatekeeper Backend (Auth, Docs, Analytics)
    gatekeeperUrl:      "https://script.google.com/macros/s/AKfycbwRmBTUA28fwMiL0yQ6hKsurrrJv85XVodn3eNSu_YPh1FNAHfaCVpXgyfQ4iz1cLDDaA/exec",
    
    // 2. AMB-PAY Backend (Payments, Config, Bridge)
    ambPayUrl:          "https://script.google.com/macros/s/AKfycbwYr_WvR3-14KFVk0jvL1TH31tYSHylrK8cXJoKJOzG2Q65HcRgTxZoRkjE0hBvoN7wJg/exec",

    // Ambassador cross-app.
    ambassadorPortalUrl: "AMB-PORTAL.html", 
    ambassadorApiUrl:    "",                

    // Limits and timers
    demoAttemptLimit:           20,
    revalidationMs:             300000,
    configSyncMs:               300000,   // silent live-config sync (App Config tab changes reach students within ~5 min)
    revalidationWarmupMs:       5000,
    courseLoadDelayMs:          100,
    paymentRetries:             3,
    paymentRetryGapMs:          1000,
    paymentTimeoutMs:           30000,
    maxPaymentScreenshotBytes:  5 * 1024 * 1024,
    printPopupBlockDelayMs:     60000
};

// --- LEGACY ALIASES (Mapped to the 2 active URLs) ---
// The rest of this file relies on these specific names. 
// Do NOT add new URLs. Everything below maps strictly to your two backends.
const APPS_SCRIPT_URL       = KAERI_CONFIG.gatekeeperUrl;    // Gatekeeper
const DOCS_SCRIPT_URL       = KAERI_CONFIG.gatekeeperUrl;    // Gatekeeper
const PAYMENT_SCRIPT_URL    = KAERI_CONFIG.ambPayUrl;        // AMB-PAY
const AMBASSADOR_PORTAL_URL = KAERI_CONFIG.ambassadorPortalUrl;
const AMBASSADOR_API_URL    = KAERI_CONFIG.ambassadorApiUrl;

// ============================================================
// === LIVE SYSTEM CONFIG: prices + durations ===
// Single source of truth = AppConfig sheet (via getSystemConfig).
// NOTHING in this file hardcodes a price or a duration. If the live
// config is not available the UI shows "—" instead of guessing.
// ============================================================
let SYSTEM_CONFIG = { inventory: {}, durations: {}, maxDevices: {}, demoAttemptLimit: null, loaded: false, loadedAt: 0, error: '' };
let _configInflight = null;
const CONFIG_FRESH_MS = 60 * 1000;   // reuse a fetched config for 60s, then refresh in the background
let purchaseIntent = null;           // { course, term } requested by a plan card, consumed once by renderPaymentForm()

function _up(v) { return String(v || '').trim().toUpperCase(); }

function _cfgNumber(map, course, term) {
    try {
        const row = map && map[_up(course)];
        if (row && row[_up(term)] != null) {
            const n = Number(row[_up(term)]);
            if (isFinite(n)) return n;
        }
    } catch (e) {}
    return null;
}

/** Live price or null (never a guess). */
function getPriceFor(course, term) {
    const n = _cfgNumber(SYSTEM_CONFIG.inventory, course, term);
    return (n !== null && n >= 0) ? n : null;
}

/** Live duration in days or null (never a guess). */
function getDurationFor(course, term) {
    const n = _cfgNumber(SYSTEM_CONFIG.durations, course, term);
    return (n !== null && n > 0) ? n : null;
}

function getMaxDevicesFor(course, term) {
    const n = _cfgNumber(SYSTEM_CONFIG.maxDevices, course, term);
    return (n !== null && n > 0) ? n : null;
}

function formatPrice(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    return 'K' + (Math.round(n) === n ? n : n.toFixed(2));
}

function formatDays(n) {
    if (n === null || n === undefined || !isFinite(n)) return '';
    return n + (n === 1 ? ' day' : ' days');
}

/** Course/term currently open in the study view (set synchronously by loadCourse). */
function getViewedScope() {
    return {
        course: _up(document.body.getAttribute('data-course')),
        term: _up(document.body.getAttribute('data-term'))
    };
}

function payScopeLabel(course, term) {
    const c = _up(course), t = _up(term);
    if (c === 'ALL' && t === 'ALL') return '🌍 Global Access · all courses';
    if (t === 'ALL') return c + ' · Full Course (all terms)';
    return c + ' ' + t;
}

/** Live demo limit from AppConfig (DemoAttemptLimit). Falls back to the hardcoded default when offline/unset. */
function getDemoLimit(type) {
    if (type) {
        const own = localStorage.getItem(`demo_lim_${type}_${currentTermKey}`) ?? localStorage.getItem('demo_lim_own');
        if (own !== null && own !== '') return Number(own);
    }
    const live = SYSTEM_CONFIG && SYSTEM_CONFIG.demoAttemptLimit;
    return (typeof live === 'number' && isFinite(live) && live >= 0) ? live : KAERI_CONFIG.demoAttemptLimit;
}

/** Fetch live inventory/durations/maxDevices. Safe to call often (cached + single-flight). */
function loadSystemConfig(force, isSilent) {
    if (!force && !isSilent && SYSTEM_CONFIG.loaded && (Date.now() - SYSTEM_CONFIG.loadedAt) < CONFIG_FRESH_MS) {
        return Promise.resolve(SYSTEM_CONFIG);
    }
    if (_configInflight) return _configInflight;
    _configInflight = callPaymentApi('getSystemConfig', {})
        .then(function (res) {
            if (!res || !res.success) throw new Error((res && res.message) || 'Could not load prices.');
            SYSTEM_CONFIG.inventory  = res.inventory  || {};
            SYSTEM_CONFIG.durations  = res.durations  || {};
            SYSTEM_CONFIG.maxDevices = res.maxDevices || {};
            SYSTEM_CONFIG.demoAttemptLimit = (typeof res.demoAttemptLimit === 'number') ? res.demoAttemptLimit : null;
            SYSTEM_CONFIG.loaded = true;
            SYSTEM_CONFIG.loadedAt = Date.now();
            SYSTEM_CONFIG.error = '';
            inventory = SYSTEM_CONFIG.inventory;     // the payment form's dropdowns read this
            refreshPriceUI();
            return SYSTEM_CONFIG;
        })
        .catch(function (err) {
            if (isSilent) return SYSTEM_CONFIG;   // silent sync: keep the last known config, never surface an error
            SYSTEM_CONFIG.error = (err && err.message) || 'offline';
            throw err;
        })
        .then(function (v) { _configInflight = null; return v; },
              function (e) { _configInflight = null; throw e; });
    return _configInflight;
}

// Silent background sync: no spinner, no errors shown. Pauses while the tab is hidden.
let _configSyncTimer = null;
function startConfigSync() {
    if (_configSyncTimer) clearInterval(_configSyncTimer);
    _configSyncTimer = setInterval(function () {
        if (document.hidden) return;
        loadSystemConfig(true, true).catch(function () {});
    }, KAERI_CONFIG.configSyncMs);
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden && SYSTEM_CONFIG.loaded &&
            (Date.now() - SYSTEM_CONFIG.loadedAt) > KAERI_CONFIG.configSyncMs) {
            loadSystemConfig(true, true).catch(function () {});
        }
    });
}

/** Banner + pricing text inside the course view. Never unhides the banner (full-access users keep it hidden). */
function renderCourseBanner(course, term) {
    const price = getPriceFor(course, term);
    const days = getDurationFor(course, term);
    currentPrice = price;

    let bannerText, valText;
    if (price === null) {
        bannerText = SYSTEM_CONFIG.error && !SYSTEM_CONFIG.loaded ? 'Price unavailable (offline)'
                   : SYSTEM_CONFIG.loaded ? 'Price unavailable' : 'Loading price…';
        valText = '—';
    } else {
        bannerText = formatPrice(price) + (days ? ' · ' + formatDays(days) : '');
        valText = formatPrice(price) + (days ? ' for ' + formatDays(days) : '');
    }
    const banner = document.getElementById('price-banner');
    if (banner) banner.textContent = bannerText;
    const priceVal = document.getElementById('price-val');
    if (priceVal) priceVal.textContent = valText;
    const priceDesc = document.getElementById('price-desc');
    if (priceDesc) priceDesc.textContent = course + ' Term ' + String(term).replace(/^T/i, '');
}

/** Re-render every price/duration surface from the live config. */
function refreshPriceUI() {
    try {
        const v = getViewedScope();
        if (v.course && v.term) renderCourseBanner(v.course, v.term);
        updatePlanCards();
        const modal = document.getElementById('payment-modal');
        if (modal && modal.classList.contains('show')) updatePrice();
    } catch (e) { console.warn('[refreshPriceUI]', e); }
}

function _setPlanCard(kind, price, days, baseText, hasContext) {
    const key = kind === 'full' ? 'full-course' : 'global';
    const card = document.querySelector('[data-plan-card="' + kind + '"]');
    // Hide a card only when we KNOW the plan is not sold (config loaded, context known, no price).
    const unavailable = SYSTEM_CONFIG.loaded && hasContext && price === null;
    if (card) card.style.display = unavailable ? 'none' : '';
    document.querySelectorAll('[data-plan="' + key + '"]').forEach(function (el) {
        el.textContent = formatPrice(price);
    });
    document.querySelectorAll('[data-plan-duration="' + key + '"]').forEach(function (el) {
        el.textContent = baseText + (days ? ' · ' + formatDays(days) : '');
    });
}

/** Full Course + Global cards: live price AND live duration. The Full Course card follows the course in view / selected. */
function updatePlanCards(course) {
    const cs = document.getElementById('courseSelect');
    const selected = cs ? _up(cs.value) : '';
    const c = _up(course) || (selected && selected !== 'ALL' ? selected : '') || getViewedScope().course || _up(currentCourse);
    _setPlanCard('full',
        c ? getPriceFor(c, 'ALL') : null,
        c ? getDurationFor(c, 'ALL') : null,
        c ? 'All terms' : 'Pick a course first',
        !!c);
    _setPlanCard('global', getPriceFor('ALL', 'ALL'), getDurationFor('ALL', 'ALL'), 'Every course', true);
}

/** Which course should the Full Course card buy? Dropdown choice → course in view → last opened. */
function _resolveFullCourse() {
    const cs = document.getElementById('courseSelect');
    const picked = cs ? _up(cs.value) : '';
    if (picked && picked !== 'ALL') return picked;
    return getViewedScope().course || _up(currentCourse) || '';
}

function onFullCourseClick() {
    const course = _resolveFullCourse();
    if (!course) {
        showAppNotification('Choose a course in the form above first, then tap Full Course.', 'info', 3500);
        const cs = document.getElementById('courseSelect');
        if (cs) { try { cs.focus(); } catch (e) {} }
        return;
    }
    if (SYSTEM_CONFIG.loaded && getPriceFor(course, 'ALL') === null) {
        showAppNotification('⚠️ Full Course is not available for ' + course + ' right now.', 'warning', 3500);
        return;
    }
    openPaymentModal({ course: course, term: 'ALL' });
}

function onGlobalClick() {
    if (SYSTEM_CONFIG.loaded && getPriceFor('ALL', 'ALL') === null) {
        showAppNotification('⚠️ Global Access is not available right now.', 'warning', 3500);
        return;
    }
    openPaymentModal({ course: 'ALL', term: 'ALL' });
}


// --- STATE ---

let ttsEnabled = false;
let printContentData = null;
let hasFullAccess = false;
let currentPrice = null; // set by loadCourse from SYSTEM_CONFIG / fallback
let isSubmissionLocked = false; 

// --- User session data (for silent revalidation & analytics) ---
let userEmail = '';
let userCode = '';
let deviceFP = '';

// --- DATA CONTAINERS ---
// NOTE: allMcqData removed — MCQ now loads per-term via the manifest (see Section 1).
let allShortData = [], allEssayData = [], allFlashcards = {};
let currentMcqData = [], currentShortData = [], currentEssayData = [], currentFlashcardTopics = {};

// --- SESSION CONTEXT ---
let currentCourse = null, currentTerm = null, currentTermKey = null;
let currentQuizType = null, currentQuestionIndex = 0, currentScore = 0, currentQuizData = [];
let currentEssay = null, currentStepIndex = 0, essayScore = 0;
let currentEssayIndex = -1; // index into currentEssayData of the running essay (currentEssay is a shuffled copy)

// Flashcard Specific Contexts
let currentFlashcardTopic = null, currentFlashcards = [], currentCardIndex = 0, isCardFront = true;
let currentFlashcardMode = 'linear'; // 'linear' or 'srs'
let srsQueue = []; 

// Silent revalidation timer
let revalidationInterval = null;

// ============================================================
// === 0. UNIVERSAL PARSER (Markdown -> HTML) ===
// ============================================================

// ── Pipe tables ────────────────────────────────────────────────
// GitHub-style tables:   | A | B |   then   |---|:-:|   then the rows.
// Alignment comes from the separator row (:--- left, :-: centre, --: right).
// A literal pipe inside a cell is written \|  (needed for things like |x| in maths).
// NOTE: deliberately free of regex backslashes — this function is embedded (via toString)
// into the revision-kit print document, so the table logic lives in exactly one place.
// speech = true returns a plain-text reading of the table instead of HTML (used by read-aloud).
function kaeriConvertTables(text, inline, speech) {
    var NL = String.fromCharCode(10), BS = String.fromCharCode(92);
    var lines = String(text).split(NL);
    var out = [];

    function splitRow(line) {
        var s = line.trim(), cells = [], cur = '', i, ch;
        if (s.charAt(0) === '|') s = s.slice(1);
        for (i = 0; i < s.length; i++) {
            ch = s.charAt(i);
            if (ch === BS && s.charAt(i + 1) === '|') { cur += '|'; i++; }
            else if (ch === '|') { cells.push(cur.trim()); cur = ''; }
            else cur += ch;
        }
        if (cur.trim() !== '' || cells.length === 0) cells.push(cur.trim());
        return cells;
    }
    function isRow(line) { return line.indexOf('|') !== -1 && line.trim() !== ''; }
    function isSep(line) {
        if (line.indexOf('|') === -1) return false;
        var c = splitRow(line), k;
        for (k = 0; k < c.length; k++) { if (!/^:?-+:?$/.test(c[k])) return false; }
        return c.length > 0;
    }
    function cellHtml(tag, content, align) {
        return '<' + tag + ' style="text-align:' + align + '">' + (inline ? inline(content) : content) + '</' + tag + '>';
    }
    function tableHtml(head, aligns, rows) {
        var h = '<div class="kaeri-table-wrap"><table class="kaeri-table"><thead><tr>', k;
        for (k = 0; k < head.length; k++) h += cellHtml('th', head[k], aligns[k]);
        h += '</tr></thead><tbody>';
        rows.forEach(function (r) {
            h += '<tr>';
            for (k = 0; k < head.length; k++) h += cellHtml('td', r[k] === undefined ? '' : r[k], aligns[k]);
            h += '</tr>';
        });
        return h + '</tbody></table></div>';
    }
    function sayCell(c, ctx) {
        // Bit strings are read digit by digit, so 0010 is not heard as "ten".
        // A cell made only of 0s and 1s is a bit string when it starts with 0 (nobody writes 0010 for ten)
        // or when its column or row is about bits. Otherwise 10, 11 or 101 is an ordinary number and is read as one.
        if (!/^[01]{2,}$/.test(c)) return c;
        return (/^0/.test(c) || /bit|binary|pattern|group/i.test(String(ctx || ''))) ? c.split('').join(' ') : c;
    }
    function joinSpoken(list) {
        return list.length < 2 ? list.join('') : list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
    }
    function tableSpeech(head, rows) {
        var compare = String(head[0]).toLowerCase() === 'feature';
        var s = NL + (compare ? 'Here is a comparison of ' + joinSpoken(head.slice(1)) + '.'
                              : 'Here is a table showing ' + joinSpoken(head) + '.') + NL;
        rows.forEach(function (r, n) {
            var lead = n === 0 ? 'First' : (n === rows.length - 1 ? 'Finally' : 'Next');
            if (rows.length === 1) lead = 'There is one row';
            var parts = [];
            head.forEach(function (hd, k) {
                var cell = r[k] === undefined ? '' : r[k];
                if (cell === '' || (compare && k === 0)) return;
                parts.push(compare ? 'for ' + hd + ', ' + sayCell(cell, hd + ' ' + (r[0] || '')) : (hd ? hd + ', ' : '') + sayCell(cell, hd + ' ' + (r[0] || '')));
            });
            s += NL + lead + (compare ? ', ' + sayCell(r[0] || '', head[0]) : '') + ': ' + parts.join('; ') + '.';
        });
        return s + NL + NL + 'That is the end of the table.' + NL;
    }


    // ── Punnett squares ──────────────────────────────────────────────
    // Write a cross on a line of its own:
    //     [punnett Aa x Aa]
    //     [punnett AaBb x AaBb | colors=phenotype | results=both]
    //   colors : genotype | phenotype | allele | none      (default: genotype for one gene, phenotype for two)
    //   results: auto | genotype | phenotype | both | off  (auto = the counts a teacher would put under the square)
    //   custom colours: AA=#d1fae5  (genotype mode) or A_B_=#d1fae5  (phenotype mode)
    // A pipe table whose top-left header cell is empty (or x) is drawn as a Punnett square too.
    // Capital letters are dominant. Each parent gives 2 (one gene) or 4 (two genes) equally likely gamete slots,
    // so every box is 1 in 4 or 1 in 16 and the counts can be read straight off the grid.
    // Colour is never the only signal: every box shows its letters, and there is a legend.
    var PK_UP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', PK_HEX = '0123456789abcdefABCDEF';
    function pkIsLetter(c) { return c.length === 1 && (PK_UP.indexOf(c.toUpperCase()) !== -1); }
    function pkIsCap(c) { return PK_UP.indexOf(c) !== -1; }
    function pkEsc(s) { return String(s).split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;'); }
    function pkAllLetters(s) { var k; if (!s) return false; for (k = 0; k < s.length; k++) { if (!pkIsLetter(s.charAt(k))) return false; } return true; }
    function pkParse(tok) {                       // 'Aa' or 'AaBb'  ->  [['A','a'], ['B','b']]   (capital first)
        var genes = [], k, a, b;
        if (tok.length !== 2 && tok.length !== 4) return null;
        for (k = 0; k < tok.length; k += 2) {
            a = tok.charAt(k); b = tok.charAt(k + 1);
            if (!pkIsLetter(a) || !pkIsLetter(b) || a.toLowerCase() !== b.toLowerCase()) return null;
            genes.push(a < b ? [a, b] : [b, a]);
        }
        if (genes.length === 2 && genes[0][0].toLowerCase() === genes[1][0].toLowerCase()) return null;
        return genes;
    }
    function pkAlign(g1, g2) {                    // put parent 2's genes in parent 1's order
        var out = [], k, m, hit;
        if (g1.length !== g2.length) return null;
        for (k = 0; k < g1.length; k++) {
            hit = null;
            for (m = 0; m < g2.length; m++) { if (g2[m][0].toLowerCase() === g1[k][0].toLowerCase()) hit = g2[m]; }
            if (!hit) return null;
            out.push(hit);
        }
        return out;
    }
    function pkSlots(genes) {
        var s = [''], k, n;
        for (k = 0; k < genes.length; k++) {
            n = [];
            s.forEach(function (x) { n.push(x + genes[k][0]); n.push(x + genes[k][1]); });
            s = n;
        }
        return s;
    }
    function pkJoin(col, row, n) {                // one box: letters from both gametes, capital first within each gene
        var g = '', k, a, b;
        for (k = 0; k < n; k++) { a = col.charAt(k); b = row.charAt(k); g += (a < b) ? a + b : b + a; }
        return g;
    }
    function pkPheno(geno) {
        var p = '', k, a;
        for (k = 0; k < geno.length; k += 2) { a = geno.charAt(k); p += pkIsCap(a) ? a + '_' : a + a; }
        return p;
    }
    function pkCaps(s) { var k, n = 0; for (k = 0; k < s.length; k++) { if (pkIsCap(s.charAt(k))) n++; } return n; }
    function pkSort(list) {                       // most dominant first, so the same genotype always gets the same colour
        return list.slice().sort(function (a, b) { return (pkCaps(b) - pkCaps(a)) || (a < b ? -1 : (a > b ? 1 : 0)); });
    }
    function pkPhenoSort(list) {
        function dom(s) { var k, n = 0; for (k = 0; k < s.length; k++) { if (s.charAt(k) === '_') n++; } return n; }
        return list.slice().sort(function (a, b) { return (dom(b) - dom(a)) || (a < b ? -1 : (a > b ? 1 : 0)); });
    }
    function pkPhenoText(key) {
        var parts = [], k, a;
        for (k = 0; k < key.length; k += 2) { a = key.charAt(k); parts.push(a + (key.charAt(k + 1) === '_' ? ' dominant' : ' recessive')); }
        return parts.join(', ');
    }
    function pkGcd(a, b) { return b === 0 ? a : pkGcd(b, a % b); }
    function pkChance(n, t) {
        var g = pkGcd(n, t), p = Math.round(n / t * 10000) / 100;
        return (n / g) + '/' + (t / g) + ' (' + p + '%)';
    }
    function pkIsHex(v) {
        var k;
        if (v.charAt(0) !== '#' || (v.length !== 4 && v.length !== 7)) return false;
        for (k = 1; k < v.length; k++) { if (PK_HEX.indexOf(v.charAt(k)) === -1) return false; }
        return true;
    }
    function pkInk(hex) {                         // readable text on a custom background
        var h = hex.length === 4 ? '#' + hex.charAt(1) + hex.charAt(1) + hex.charAt(2) + hex.charAt(2) + hex.charAt(3) + hex.charAt(3) : hex;
        var r = parseInt(h.substr(1, 2), 16), g = parseInt(h.substr(3, 2), 16), b = parseInt(h.substr(5, 2), 16);
        return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#111111' : '#ffffff';
    }
    function pkOptions(parts) {
        var o = { mode: '', results: 'auto', custom: {} }, k, p, eq, key, val;
        for (k = 0; k < parts.length; k++) {
            p = parts[k].trim(); eq = p.indexOf('=');
            if (eq < 0) { if (p.toLowerCase() === 'noresults') o.results = 'off'; continue; }
            key = p.slice(0, eq).trim(); val = p.slice(eq + 1).trim();
            var lk = key.toLowerCase(), lv = val.toLowerCase();
            if (lk === 'colors' || lk === 'colours' || lk === 'color' || lk === 'colour') {
                if (lv.indexOf('geno') === 0) o.mode = 'genotype';
                else if (lv.indexOf('pheno') === 0) o.mode = 'phenotype';
                else if (lv.indexOf('allele') === 0) o.mode = 'allele';
                else if (lv === 'none' || lv === 'neutral' || lv === 'plain' || lv === 'off') o.mode = 'none';
            } else if (lk === 'results') {
                if (lv === 'auto' || lv === 'genotype' || lv === 'phenotype' || lv === 'both' || lv === 'off') o.results = lv;
            } else if (pkIsHex(val)) { o.custom[key] = val; }
        }
        return o;
    }

    // ---- build the cross --------------------------------------------------
    function pkBuild(p1, p2, opts) {
        var g1 = pkParse(p1), g2 = g1 ? pkParse(p2) : null;
        if (!g1 || !g2) return null;
        g2 = pkAlign(g1, g2);
        if (!g2) return null;
        var n = g1.length, cols = pkSlots(g1), rows = pkSlots(g2), cells = [], counts = {}, phenos = {}, r, k, geno, ph;
        var mode = opts.mode || (n === 1 ? 'genotype' : 'phenotype');
        for (r = 0; r < rows.length; r++) {
            cells.push([]);
            for (k = 0; k < cols.length; k++) {
                geno = pkJoin(cols[k], rows[r], n); ph = pkPheno(geno);
                cells[r].push(geno);
                counts[geno] = (counts[geno] || 0) + 1;
                phenos[ph] = (phenos[ph] || 0) + 1;
            }
        }
        return { p1: p1, p2: p2, n: n, cols: cols, rows: rows, cells: cells, counts: counts, phenos: phenos,
                 total: rows.length * cols.length, mode: mode, opts: opts,
                 gKeys: pkSort(Object.keys(counts)), pKeys: pkPhenoSort(Object.keys(phenos)) };
    }

    // colour for a box: a palette slot (kp-c0 ... kp-c8) or the author's own colour
    function pkPaint(c, geno) {
        var key, list, idx, hex;
        if (c.mode !== 'genotype' && c.mode !== 'phenotype') return { cls: '', style: '' };
        key = c.mode === 'genotype' ? geno : pkPheno(geno);
        list = c.mode === 'genotype' ? c.gKeys : c.pKeys;
        hex = c.opts.custom[key];
        if (hex) return { cls: '', style: ' style="background:' + hex + ';color:' + pkInk(hex) + '"' };
        idx = list.indexOf(key);
        return { cls: ' kp-c' + (idx % 9), style: '' };
    }
    function pkAlleleHtml(c, r, k) {              // letters coloured by which parent gave them
        var out = '', g, a, b, x, y;
        for (g = 0; g < c.n; g++) {
            a = c.cols[k].charAt(g); b = c.rows[r].charAt(g);
            if (a < b) { x = '<span class="kp-a1">' + a + '</span>'; y = '<span class="kp-a2">' + b + '</span>'; }
            else if (b < a) { x = '<span class="kp-a2">' + b + '</span>'; y = '<span class="kp-a1">' + a + '</span>'; }
            else { x = '<span class="kp-a1">' + a + '</span>'; y = '<span class="kp-a2">' + b + '</span>'; }
            out += x + y;
        }
        return out;
    }
    function pkLegend(c) {
        var h = '<div class="kp-legend">', keys, paint;
        if (c.mode === 'allele') {
            return h + '<span><span class="kp-a1 kp-key">A</span> from parent 1 (top)</span><span><span class="kp-a2 kp-key">a</span> from parent 2 (side)</span></div>';
        }
        if (c.mode !== 'genotype' && c.mode !== 'phenotype') return '';
        keys = c.mode === 'genotype' ? c.gKeys : c.pKeys;
        keys.forEach(function (key) {
            var geno = c.mode === 'genotype' ? key : null, i, probe = key;
            if (c.mode === 'phenotype') {          // find one box with this phenotype so it is painted like the grid
                for (i = 0; i < c.gKeys.length; i++) { if (pkPheno(c.gKeys[i]) === key) { probe = c.gKeys[i]; break; } }
            }
            paint = pkPaint(c, probe);
            h += '<span><span class="kp-chip' + paint.cls + '"' + paint.style + '>' + pkEsc(key) + '</span>' +
                 (c.mode === 'phenotype' ? ' ' + pkEsc(pkPhenoText(key)) : '') + '</span>';
        });
        return h + '</div>';
    }

    function pkResultsHtml(c) {
        var mode = c.opts.results, h = '', tables = [], lines = [], needNote = (c.mode === 'phenotype');
        if (mode === 'off') return '';
        if (mode === 'auto') { if (c.n === 1) { tables = ['g']; lines = ['g', 'p']; } else { tables = ['p']; lines = ['p']; } }
        else if (mode === 'genotype') { tables = ['g']; lines = ['g']; }
        else if (mode === 'phenotype') { tables = ['p']; lines = ['p']; }
        else { tables = ['g', 'p']; lines = ['g', 'p']; }
        if (tables.indexOf('g') !== -1) {
            h += tableHtml(['Genotype', 'Count', 'Chance'], ['left', 'center', 'center'],
                c.gKeys.map(function (k) { return [k, String(c.counts[k]), pkChance(c.counts[k], c.total)]; })
                    .concat([['Total', String(c.total), '1']]));
        }
        if (tables.indexOf('p') !== -1) {
            h += tableHtml(['Phenotype group', 'Count', 'Chance'], ['left', 'center', 'center'],
                c.pKeys.map(function (k) { return [k + ' (' + pkPhenoText(k) + ')', String(c.phenos[k]), pkChance(c.phenos[k], c.total)]; })
                    .concat([['Total', String(c.total), '1']]));
        }
        if (lines.indexOf('g') !== -1) {
            h += '<div class="kp-ratio">Genotype ratio ' + c.gKeys.map(function (k) { return c.counts[k]; }).join(' : ') +
                 ' (' + c.gKeys.map(pkEsc).join(' : ') + ')</div>';
        }
        if (lines.indexOf('p') !== -1) {
            needNote = true;
            h += '<div class="kp-ratio">Phenotype ratio ' + c.pKeys.map(function (k) { return c.phenos[k]; }).join(' : ') +
                 ' (' + c.pKeys.map(pkEsc).join(' : ') + ')</div>';
        }
        if (needNote) h += '<div class="kp-note">Phenotype results assume complete dominance (a capital letter is dominant) and independent assortment.</div>';
        return h;
    }

    // one grid, used by the [punnett ...] line and by hand-written Punnett tables
    function pkGridHtml(label, cols, rows, cellFn, mode, legend, results) {
        var h = '<div class="kp-wrap kp-m-' + mode + '" role="group" aria-label="Punnett square, cross ' + pkEsc(label) + '">';
        var r, k;
        if (label) h += '<div class="kp-cross">Cross: ' + pkEsc(label) + '</div>';
        h += '<div class="kaeri-table-wrap"><table class="kaeri-table kaeri-punnett-grid"><caption class="kp-sr">Punnett square' +
             (label ? ' for the cross ' + pkEsc(label) : '') + '. Gametes from parent 1 run across the top, from parent 2 down the side.</caption>' +
             '<thead><tr><th scope="col" class="kp-corner">×</th>';
        for (k = 0; k < cols.length; k++) h += '<th scope="col" class="kp-gam">' + pkEsc(cols[k]) + '</th>';
        h += '</tr></thead><tbody>';
        for (r = 0; r < rows.length; r++) {
            h += '<tr><th scope="row" class="kp-gam">' + pkEsc(rows[r]) + '</th>';
            for (k = 0; k < cols.length; k++) h += cellFn(r, k);
            h += '</tr>';
        }
        return h + '</tbody></table></div>' + (legend || '') + (results || '') + '</div>';
    }
    function pkHtml(c) {
        var label = c.p1 + ' × ' + c.p2;
        var cellFn = function (r, k) {
            var geno = c.cells[r][k], paint = pkPaint(c, geno);
            return '<td class="kp-cell' + paint.cls + '"' + paint.style + '>' + (c.mode === 'allele' ? pkAlleleHtml(c, r, k) : geno) + '</td>';
        };
        return pkGridHtml(label, c.cols, c.rows, cellFn, c.mode, pkLegend(c), pkResultsHtml(c));
    }

    // ---- reading aloud ----------------------------------------------------
    function pkSayGeno(g) {                       // Aa -> "capital A, small A": letters and case are always clear
        var parts = [], k, ch;
        if (!pkAllLetters(g)) return g;
        for (k = 0; k < g.length; k++) { ch = g.charAt(k); parts.push((pkIsCap(ch) ? 'capital ' : 'small ') + ch.toUpperCase()); }
        return parts.join(', ');
    }
    function pkUniq(list) { var o = []; list.forEach(function (x) { if (o.indexOf(x) === -1) o.push(x); }); return o; }
    function pkOr(list) { return list.length < 2 ? list.join('') : list.slice(0, -1).join(', ') + ' or ' + list[list.length - 1]; }
    function pkSpeech(c) {
        var s = NL + 'Punnett square for the cross ' + pkSayGeno(c.p1) + ', times, ' + pkSayGeno(c.p2) + '.' + NL;
        s += NL + 'Parent 1 can pass on ' + pkOr(pkUniq(c.cols).map(pkSayGeno)) + '. Parent 2 can pass on ' + pkOr(pkUniq(c.rows).map(pkSayGeno)) + '.';
        if (c.n === 1) {
            s += NL + NL + 'The four boxes, row by row, are: ' + c.cells.map(function (r) { return r.map(pkSayGeno).join('; '); }).join('; ') + '.';
            s += NL + 'Genotype counts: ' + c.gKeys.map(function (k) { return pkSayGeno(k) + ', ' + c.counts[k]; }).join('; ') + '.';
        } else {
            s += NL + NL + 'The ' + c.total + ' boxes are shown in the table on screen.';
        }
        s += NL + 'Phenotype ratio: ' + c.pKeys.map(function (k) { return c.phenos[k]; }).join(' to ') + ', assuming complete dominance.';
        return s + NL + NL + 'That is the end of the Punnett square.' + NL;
    }

    // ---- the [punnett ...] line -------------------------------------------
    function pkLine(line) {
        var s = line.trim(), body, parts, toks, k, cross, o, c;
        if (s.length < 9 || s.charAt(0) !== '[' || s.charAt(s.length - 1) !== ']') return null;
        body = s.slice(1, -1).trim();
        if (body.toLowerCase().indexOf('punnett') !== 0) return null;
        body = body.slice(7);
        while (body.length && (body.charAt(0) === ' ' || body.charAt(0) === ':')) body = body.slice(1);
        parts = body.split('|');
        toks = parts[0].split('×').join(' ').split(' ').filter(function (t) {
            return t !== '' && t !== 'x' && t !== 'X' && t !== '*';
        });
        o = pkOptions(parts.slice(1));
        if (toks.length === 2) { c = pkBuild(toks[0], toks[1], o); if (c) return c; }
        return { error: parts[0].trim() };
    }
    function pkError(e) {
        return '<div class="kp-error">Punnett square: could not read the cross "' + pkEsc(e.error) + '". Write it like [punnett Aa x Aa].</div>';
    }

    // ---- a hand-written pipe table with a blank top-left cell --------------
    function pkManual(head, rows) {
        // Only a true Punnett square qualifies: gametes are letters, and every box is exactly the combination of its row and column gamete.
        var k, r, n, norm, labels = [], cols = [], cells = [], genes;
        var c0 = String(head[0]).trim().toLowerCase();
        if (head.length < 3 || head.length > 5 || rows.length !== head.length - 1) return null;
        if (c0 !== '' && c0 !== 'x' && c0 !== '×') return null;
        n = String(head[1]).length;
        if (n !== 1 && n !== 2) return null;
        for (k = 1; k < head.length; k++) { if (!pkAllLetters(head[k]) || head[k].length !== n) return null; cols.push(head[k]); }
        for (r = 0; r < rows.length; r++) {
            if (rows[r].length < head.length || !pkAllLetters(rows[r][0]) || rows[r][0].length !== n) return null;
            labels.push(rows[r][0]); cells.push([]);
            for (k = 1; k < head.length; k++) {
                genes = pkParse(String(rows[r][k]));
                if (!genes) return null;
                norm = genes.map(function (g) { return g[0] + g[1]; }).join('');
                if (norm !== pkJoin(cols[k - 1], rows[r][0], n)) return null;
                cells[r].push(norm);
            }
        }
        return { cols: cols, rows: labels, cells: cells };
    }
    function pkManualPaint(m) {                   // genotype colours, most dominant first
        var distinct = [], r, k;
        for (r = 0; r < m.cells.length; r++) for (k = 0; k < m.cells[r].length; k++) {
            if (distinct.indexOf(m.cells[r][k]) === -1) distinct.push(m.cells[r][k]);
        }
        return pkSort(distinct);
    }
    function pkManualHtml(m) {
        var keys = pkManualPaint(m), legend = '';
        var cellFn = function (r, k) {
            var g = m.cells[r][k], i = keys ? keys.indexOf(g) : -1;
            return '<td class="kp-cell' + (i >= 0 ? ' kp-c' + (i % 9) : '') + '">' + pkEsc(g) + '</td>';
        };
        if (keys) {
            legend = '<div class="kp-legend">' + keys.map(function (g, i) { return '<span><span class="kp-chip kp-c' + (i % 9) + '">' + pkEsc(g) + '</span></span>'; }).join('') + '</div>';
        }
        return pkGridHtml('', m.cols, m.rows, cellFn, keys ? 'genotype' : 'none', legend, '');
    }
    function pkManualSpeech(m) {
        var s = NL + 'Punnett square. Across the top: ' + joinSpoken(m.cols.map(pkSayGeno)) + '. Down the side: ' + joinSpoken(m.rows.map(pkSayGeno)) + '.' + NL;
        m.rows.forEach(function (lab, r) {
            s += NL + 'With ' + pkSayGeno(lab) + ': ' + m.cols.map(function (cc, k) { return pkSayGeno(cc) + ' gives ' + pkSayGeno(m.cells[r][k]); }).join('; ') + '.';
        });
        return s + NL + NL + 'That is the end of the Punnett square.' + NL;
    }

    var i = 0;
    while (i < lines.length) {
        var pkc = pkLine(lines[i]);
        if (pkc) {
            if (out.length && out[out.length - 1].trim() === '') out.pop();
            out.push(pkc.error !== undefined ? (speech ? '' : pkError(pkc)) : (speech ? pkSpeech(pkc) : pkHtml(pkc)));
            i++;
            if (i < lines.length && lines[i].trim() === '') i++;
            continue;
        }
        if (isRow(lines[i]) && i + 1 < lines.length && isSep(lines[i + 1])) {
            var head = splitRow(lines[i]), seps = splitRow(lines[i + 1]);
            if (head.length === seps.length) {
                var aligns = seps.map(function (c) {
                    var l = c.charAt(0) === ':', r = c.charAt(c.length - 1) === ':';
                    return (l && r) ? 'center' : (r ? 'right' : 'left');
                });
                var rows = [], j = i + 2;
                while (j < lines.length && isRow(lines[j])) { rows.push(splitRow(lines[j])); j++; }
                if (out.length && out[out.length - 1].trim() === '') out.pop();   // the table brings its own spacing
                var pkm = pkManual(head, rows);
                out.push(pkm ? (speech ? pkManualSpeech(pkm) : pkManualHtml(pkm)) : (speech ? tableSpeech(head, rows) : tableHtml(head, aligns, rows)));
                i = j;
                if (i < lines.length && lines[i].trim() === '') i++;
                continue;
            }
        }
        out.push(lines[i]);
        i++;
    }
    return out.join(NL);
}

// Bold / underline / italic — shared by the body text and table cells.
function _kaeriInline(t) {
    // Bold (**text**)
    t = t.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
    // Underline (__text__)
    t = t.replace(/__(.*?)__/g, "<u>$1</u>");
    // Italic (*text*) - careful regex to avoid breaking Math symbols
    t = t.replace(/(?<!\\)\*([^\s].*?)(?<!\\)\*/g, "<em>$1</em>");
    return t;
}

function parseKaeriMarkdown(text) {
    if (!text) return "";
    let t = text;

    // 0. Tables (| a | b |) — converted first so their rows are not mangled by the rules below
    t = kaeriConvertTables(t, _kaeriInline);

    // 1. Headers (# H1, ## H2)
    t = t.replace(/^## (.*$)/gim, "<h3 style='margin:10px 0; color:#72efdd;'>$1</h3>");
    t = t.replace(/^# (.*$)/gim, "<h2 style='margin:15px 0; color:#fff;'>$1</h2>");

    // 2. Blockquotes (> text)
    t = t.replace(/^> (.*$)/gim, "<blockquote style='border-left:4px solid #72efdd; margin:10px 0; padding-left:15px; color:#a0a8b4; font-style:italic;'>$1</blockquote>");

    // 3. Bullet Lists (- item)
    t = t.replace(/^- (.*$)/gim, "<li style='margin-left:20px;'>$1</li>");

    // 4-6. Bold, underline, italic
    t = _kaeriInline(t);

    // 7. Line Breaks (Convert newlines to HTML breaks)
    t = t.replace(/\n/g, "<br>");

    return t;
}

// ============================================================
// === 1. INITIALIZATION & DATA LOADING ===
// ============================================================

// ── PAYMENT CONFIGURATION & STATE (ADDED) ──
const PAYMENT_API_URL = KAERI_CONFIG.ambPayUrl;  // UPDATED: Points to AMB-PAY backend
let inventory = {};
let isSubmitting = false;
let isChecking = false;

// ────────────────────────────────────────────────────────────
// ── MCQ MANIFEST + PER-TERM LOADER ─────────────────────────
// ────────────────────────────────────────────────────────────
// Term datasets self-register on `window.__MCQ__[termKey]`. The loader injects
// the mapped file once per term, reads back the registered array, filters by
// moderation status, and caches the result.

const MCQ_MANIFEST = {
    "BI110_T1": "assets/mcq/BI110_T1.js",
    "BI110_T2": "assets/mcq/BI110_T2.js",
    "BI110_T3": "assets/mcq/BI110_T3.js",
    "BI111_T1": "assets/mcq/BI111_T1.js",
    "BI111_T2": "assets/mcq/BI111_T2.js",
    "BI111_T3": "assets/mcq/BI111_T3.js",
    "CS110_T1": "assets/mcq/CS110_T1.js",
    "CS110_T2": "assets/mcq/CS110_T2.js",
    "CS110_T3": "assets/mcq/CS110_T3.js",
    "CH110_T1": "assets/mcq/CH110_T1.js",
    "CH110_T2": "assets/mcq/CH110_T2.js",
    "CH110_T3": "assets/mcq/CH110_T3.js",
    "PH110_T1": "assets/mcq/PH110_T1.js",
    "PH110_T2": "assets/mcq/PH110_T2.js",
    "PH110_T3": "assets/mcq/PH110_T3.js",
    "MA110_T1": "assets/mcq/MA110_T1.js",
    "MA110_T2": "assets/mcq/MA110_T2.js",
    "MA110_T3": "assets/mcq/MA110_T3.js",
    "LA111_T1": "assets/mcq/LA111_T1.js",
    "LA111_T2": "assets/mcq/LA111_T2.js",
    "LA111_T3": "assets/mcq/LA111_T3.js",
    // --- GEOLOGY YEARS 2-5 ---
    "CH210_T1": "assets/mcq/CH210_T1.js",
    "CH210_T2": "assets/mcq/CH210_T2.js",
    "CH210_T3": "assets/mcq/CH210_T3.js",
    "GM220_T1": "assets/mcq/GM220_T1.js",
    "GM220_T2": "assets/mcq/GM220_T2.js",
    "GM220_T3": "assets/mcq/GM220_T3.js",
    "MA210_T1": "assets/mcq/MA210_T1.js",
    "MA210_T2": "assets/mcq/MA210_T2.js",
    "MA210_T3": "assets/mcq/MA210_T3.js",
    "MI213_T1": "assets/mcq/MI213_T1.js",
    "MI213_T2": "assets/mcq/MI213_T2.js",
    "MI213_T3": "assets/mcq/MI213_T3.js",
    "MT221_T1": "assets/mcq/MT221_T1.js",
    "MT221_T2": "assets/mcq/MT221_T2.js",
    "MT221_T3": "assets/mcq/MT221_T3.js",
    "PH210_T1": "assets/mcq/PH210_T1.js",
    "PH210_T2": "assets/mcq/PH210_T2.js",
    "PH210_T3": "assets/mcq/PH210_T3.js",
    "GM310_T1": "assets/mcq/GM310_T1.js",
    "GM310_T2": "assets/mcq/GM310_T2.js",
    "GM310_T3": "assets/mcq/GM310_T3.js",
    "GM311_T1": "assets/mcq/GM311_T1.js",
    "GM311_T2": "assets/mcq/GM311_T2.js",
    "GM311_T3": "assets/mcq/GM311_T3.js",
    "GM312_T1": "assets/mcq/GM312_T1.js",
    "GM312_T2": "assets/mcq/GM312_T2.js",
    "GM312_T3": "assets/mcq/GM312_T3.js",
    "GM313_T1": "assets/mcq/GM313_T1.js",
    "GM313_T2": "assets/mcq/GM313_T2.js",
    "GM313_T3": "assets/mcq/GM313_T3.js",
    "GM314_T1": "assets/mcq/GM314_T1.js",
    "GM314_T2": "assets/mcq/GM314_T2.js",
    "GM314_T3": "assets/mcq/GM314_T3.js",
    "GM315_T1": "assets/mcq/GM315_T1.js",
    "GM315_T2": "assets/mcq/GM315_T2.js",
    "GM315_T3": "assets/mcq/GM315_T3.js",
    "GM320_T1": "assets/mcq/GM320_T1.js",
    "GM320_T2": "assets/mcq/GM320_T2.js",
    "GM320_T3": "assets/mcq/GM320_T3.js",
    "GM321_T1": "assets/mcq/GM321_T1.js",
    "GM321_T2": "assets/mcq/GM321_T2.js",
    "GM321_T3": "assets/mcq/GM321_T3.js",
    "GM410_T1": "assets/mcq/GM410_T1.js",
    "GM410_T2": "assets/mcq/GM410_T2.js",
    "GM410_T3": "assets/mcq/GM410_T3.js",
    "GM411_T1": "assets/mcq/GM411_T1.js",
    "GM411_T2": "assets/mcq/GM411_T2.js",
    "GM411_T3": "assets/mcq/GM411_T3.js",
    "GM412_T1": "assets/mcq/GM412_T1.js",
    "GM412_T2": "assets/mcq/GM412_T2.js",
    "GM412_T3": "assets/mcq/GM412_T3.js",
    "GM420_T1": "assets/mcq/GM420_T1.js",
    "GM420_T2": "assets/mcq/GM420_T2.js",
    "GM420_T3": "assets/mcq/GM420_T3.js",
    "GM430_T1": "assets/mcq/GM430_T1.js",
    "GM430_T2": "assets/mcq/GM430_T2.js",
    "GM430_T3": "assets/mcq/GM430_T3.js",
    "GM440_T1": "assets/mcq/GM440_T1.js",
    "GM440_T2": "assets/mcq/GM440_T2.js",
    "GM440_T3": "assets/mcq/GM440_T3.js",
    "GM500_T1": "assets/mcq/GM500_T1.js",
    "GM500_T2": "assets/mcq/GM500_T2.js",
    "GM500_T3": "assets/mcq/GM500_T3.js",
    "GM512_T1": "assets/mcq/GM512_T1.js",
    "GM512_T2": "assets/mcq/GM512_T2.js",
    "GM512_T3": "assets/mcq/GM512_T3.js",
    "GM520_T1": "assets/mcq/GM520_T1.js",
    "GM520_T2": "assets/mcq/GM520_T2.js",
    "GM520_T3": "assets/mcq/GM520_T3.js",
    "GM521_T1": "assets/mcq/GM521_T1.js",
    "GM521_T2": "assets/mcq/GM521_T2.js",
    "GM521_T3": "assets/mcq/GM521_T3.js",
    "GM522_T1": "assets/mcq/GM522_T1.js",
    "GM522_T2": "assets/mcq/GM522_T2.js",
    "GM522_T3": "assets/mcq/GM522_T3.js",
    "GM523_T1": "assets/mcq/GM523_T1.js",
    "GM523_T2": "assets/mcq/GM523_T2.js",
    "GM523_T3": "assets/mcq/GM523_T3.js",
    "GM524_T1": "assets/mcq/GM524_T1.js",
    "GM524_T2": "assets/mcq/GM524_T2.js",
    "GM524_T3": "assets/mcq/GM524_T3.js",
    "GM531_T1": "assets/mcq/GM531_T1.js",
    "GM531_T2": "assets/mcq/GM531_T2.js",
    "GM531_T3": "assets/mcq/GM531_T3.js"
};

const _mcqCache = {};

function loadMcqForTermKey(termKey) {
    return new Promise(function (resolve) {
        if (_mcqCache[termKey]) { resolve(_mcqCache[termKey]); return; }

        const path = MCQ_MANIFEST[termKey];
        if (!path) { _mcqCache[termKey] = []; resolve([]); return; }

        const existing = document.querySelector('script[data-mcq-term="' + termKey + '"]');
        if (existing) {
            existing.addEventListener('load', function () { resolve(_mcqCache[termKey] || []); });
            existing.addEventListener('error', function () { resolve([]); });
            return;
        }

        const script = document.createElement('script');
        script.src = path;
        script.setAttribute('data-mcq-term', termKey);
        script.onload = function () {
            window.__MCQ__ = window.__MCQ__ || {};
            const raw = window.__MCQ__[termKey] || [];
            const usable = raw.filter(function (q) {
                return !q.flagged && (q.status === undefined || q.status === 'approved');
            });
            _mcqCache[termKey] = usable;
            _setModeFailed(termKey, 'mcq', false);
            resolve(usable);
        };
        script.onerror = function () {
            script.remove();
            // A file that fails to load is treated as "no data" (hidden, no retry) unless the device is
            // genuinely offline - the only case where retrying can help.
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                _setModeFailed(termKey, 'mcq', true);
            } else {
                _mcqCache[termKey] = [];
                _setModeFailed(termKey, 'mcq', false);
            }
            resolve([]);
        };
        document.head.appendChild(script);
    });
}

// ── ESSAY PER-TERM LOADER ───────────────────────────────────
// Essay simulations load from assets/terms/<COURSE>_<TERM>.js, which self-registers on
// window.__TERM__[termKey].essay (course / term / year are implicit, not on the items).
// If a term has no file (or no essay in it), fall back to the legacy global essayData.
const _essayTermCache = {};

function loadEssayForTermKey(termKey, course, term) {
    return new Promise(function (resolve) {
        if (_essayTermCache[termKey]) { resolve(_essayTermCache[termKey]); return; }

        function finish(offlineFail) {
            window.__TERM__ = window.__TERM__ || {};
            const raw = (window.__TERM__[termKey] || {}).essay;
            let essays = Array.isArray(raw) ? raw : [];
            if (essays.length === 0) {
                essays = filterDataByCourseAndTerm(typeof essayData !== 'undefined' ? essayData : [], course, term);
            }
            if (offlineFail === true) { _setModeFailed(termKey, 'essay', true); }   // offline ≠ empty: don't cache
            else { _essayTermCache[termKey] = essays; _setModeFailed(termKey, 'essay', false); }
            resolve(essays);
        }

        const existing = document.querySelector('script[data-term="' + termKey + '"]');
        if (existing) {
            if (existing.getAttribute('data-done')) { finish(); return; }
            existing.addEventListener('load', finish);
            existing.addEventListener('error', finish);
            return;
        }

        const script = document.createElement('script');
        script.src = 'assets/terms/' + termKey + '.js';
        script.setAttribute('data-term', termKey);
        script.onload  = function () { script.setAttribute('data-done', '1'); finish(); };
        script.onerror = function () {
            // A missing file is normal (term has no essays yet); being offline is a failed load.
            if (!navigator.onLine) { script.remove(); finish(true); return; }
            script.setAttribute('data-done', '1'); finish();
        };
        document.head.appendChild(script);
    });
}

// ── FLASHCARD PER-TERM LOADER ───────────────────────────────
// Flashcards load from assets/flashcards/<COURSE>_<TERM>.js (one independent file per term), which
// self-registers on window.__FLASHCARDS__[termKey] as { "Parent: Child": [ {front, back}, … ] }.
// Course / term are implicit in the file name. Topic names are the SRS keys — never rename them.
// If a term has no file (or it is empty), fall back to the legacy global `flashcards` object.
const _flashcardTermCache = {};

function loadFlashcardsForTermKey(termKey, course, term) {
    return new Promise(function (resolve) {
        if (_flashcardTermCache[termKey]) { resolve(_flashcardTermCache[termKey]); return; }

        function finish(offlineFail) {
            window.__FLASHCARDS__ = window.__FLASHCARDS__ || {};
            const raw = window.__FLASHCARDS__[termKey];
            let topics = (raw && typeof raw === 'object') ? raw : {};
            if (Object.keys(topics).length === 0) {
                topics = filterFlashcardsByCourseAndTerm(
                    (typeof allFlashcards !== 'undefined') ? allFlashcards : {}, course, term);
            }
            if (offlineFail === true) { _setModeFailed(termKey, 'flashcard', true); }   // offline ≠ empty: don't cache
            else { _flashcardTermCache[termKey] = topics; _setModeFailed(termKey, 'flashcard', false); }
            resolve(topics);
        }

        const existing = document.querySelector('script[data-fc-term="' + termKey + '"]');
        if (existing) {
            if (existing.getAttribute('data-done')) { finish(); return; }
            existing.addEventListener('load', finish);
            existing.addEventListener('error', finish);
            return;
        }

        const script = document.createElement('script');
        script.src = 'assets/flashcards/' + termKey + '.js';
        script.setAttribute('data-fc-term', termKey);
        script.onload  = function () { script.setAttribute('data-done', '1'); finish(); };
        script.onerror = function () {
            // A missing file is normal (term has no flashcards yet); being offline is a failed load.
            if (!navigator.onLine) { script.remove(); finish(true); return; }
            script.setAttribute('data-done', '1'); finish();
        };
        document.head.appendChild(script);
    });
}

// ── MODE AVAILABILITY (data-driven kill switch) ────────────
// A study-mode button exists only while the current course/term has data for that mode.
// Add the data file → the mode appears on the next load. No code change, no "soon" labels.
// _modeLoadFailed marks a FAILED load (offline / manifest file unreachable) so a network
// problem is never mistaken for "no data": a failed mode stays visible and is retried.
const _modeLoadFailed = {};   // termKey → { mcq, essay, flashcard, documents }
const _docsLocked = {};      // termKey → number of documents the server is hiding from free users (undefined = not hidden)
const _videosLocked = {};    // same for videos
/** The student's session for list/thumbnail requests, or undefined in free mode. */
function _sessionForDocs() { return (hasFullAccess && userCode && userEmail) ? { code: userCode, email: userEmail, device_fp: deviceFP || localStorage.getItem('device_fp') || '' } : undefined; }
const _docsCache = {};        // termKey → documents list from the Gatekeeper ([] = this term has none)
const _videosCache = {};      // termKey → videos list from the Gatekeeper ([] = this term has none)

// Terms that have content but no MCQ file (e.g. documents only). Add "COURSE_TERM": true here;
// everything else is judged by MCQ_MANIFEST. Leave empty until you need it.
const EXTRA_TERMS = {};
const _MODE_FNS = ['renderQuiz', 'renderShortAnswers', 'renderEssaySimulation', 'renderFlashcardTopics'];

// While a term's modes are still loading, the mode grid shows the app's own shimmering skeleton
// (the .skeleton class used by the Documents library) instead of sitting empty.
let _modesLoading = false;       // true from the moment a term is tapped until its data is confirmed
let _docsPendingFor = null;      // termKey whose Documents list is still being fetched
let _videosPendingFor = null;    // termKey whose Videos list is still being fetched

// IMPORTANT: must stay idempotent — it removes any existing tiles first and rebuilds from state, because
// it is called from hideModeButtons, applyModeAvailability, _loadDocsAvailability and the retry paths.
function _renderModeSkeleton() {
    const grid = document.querySelector('.mode-buttons');
    if (!grid) return;
    grid.querySelectorAll('.mode-skel').forEach(function (el) { el.remove(); });
    const docsPending = !_modesLoading && !!_docsPendingFor && _docsPendingFor === currentTermKey;
    const videosPending = !_modesLoading && !!_videosPendingFor && _videosPendingFor === currentTermKey;
    if (_modesLoading || docsPending || videosPending) grid.setAttribute('aria-busy', 'true'); else grid.removeAttribute('aria-busy');

    function tile(first) {
        const t = document.createElement('div');
        t.className = 'skeleton mode-skel';
        t.setAttribute('aria-hidden', 'true');
        // Appended (never prepended) so the positional insert of the Documents button in
        // initializeCourseLogic (children[1]) still lands on the right slot; order:-1 draws them first.
        t.style.cssText = 'height:52px; min-height:52px; width:100%; border-radius:8px;' + (first ? ' order:-1;' : '');
        return t;
    }
    if (_modesLoading) {
        for (let i = 0; i < 4; i++) grid.appendChild(tile(true));
    } else if (docsPending) {
        // One tile in the Documents button's own slot until its list is known.
        const docsBtn = document.getElementById('docs-btn');
        if (docsBtn && docsBtn.parentNode === grid) grid.insertBefore(tile(false), docsBtn);
        else grid.appendChild(tile(false));
    }
    if (videosPending) {
        // Same treatment for Videos: one tile in the Videos button's own slot (right after Documents)
        // until its list is known, so it shimmers in exactly like every other mode instead of popping up.
        const videosBtn = document.getElementById('videos-btn');
        if (videosBtn && videosBtn.parentNode === grid) grid.insertBefore(tile(false), videosBtn);
        else grid.appendChild(tile(false));
    }
}

function _setModeFailed(termKey, kind, val) {
    (_modeLoadFailed[termKey] = _modeLoadFailed[termKey] || {})[kind] = !!val;
}

function _modeAvailability() {
    const f = _modeLoadFailed[currentTermKey] || {};
    return {
        renderQuiz:            (currentMcqData || []).length > 0 || !!f.mcq,
        renderShortAnswers:    (currentShortData || []).length > 0,
        renderEssaySimulation: (currentEssayData || []).length > 0 || !!f.essay,
        renderFlashcardTopics: Object.keys(currentFlashcardTopics || {}).length > 0 || !!f.flashcard,
        renderDocuments:       (_docsCache[currentTermKey] || []).length > 0 || (_docsLocked[currentTermKey] || 0) > 0 || !!f.documents,
        renderVideos:          (_videosCache[currentTermKey] || []).length > 0 || (_videosLocked[currentTermKey] || 0) > 0
    };
}

function _modeFnOf(btn) {
    const m = (btn.getAttribute('onclick') || '').match(/^\s*(\w+)\s*\(/);
    return (m && _MODE_FNS.indexOf(m[1]) !== -1) ? m[1] : null;
}

// Dark the instant a term is tapped, until its data confirms what exists.
function hideModeButtons() {
    document.querySelectorAll('.mode-buttons button[onclick]').forEach(function (btn) {
        if (_modeFnOf(btn)) btn.style.display = 'none';
    });
    const docsBtn = document.getElementById('docs-btn');
    if (docsBtn) docsBtn.style.display = 'none';
    const videosBtn = document.getElementById('videos-btn');
    if (videosBtn) videosBtn.style.display = 'none';
    _modesLoading = true;
    _docsPendingFor = null;
    _videosPendingFor = null;
    _setTermEmpty(false);
    _renderModeSkeleton();
}

// "Content coming soon": shown only once EVERY data source for the term is settled and none has content.
function _setTermEmpty(on) {
    document.body.classList.toggle('term-empty', !!on);
    const box = document.getElementById('coming-soon');
    if (!box) return;
    box.style.display = on ? 'block' : 'none';
    if (!on) return;
    const t = String(currentTerm || '').replace(/^T/i, '');
    const label = document.getElementById('coming-soon-label');
    if (label) label.textContent = (currentCourse || '') + ' · Term ' + t;
    const ch = document.getElementById('coming-soon-channel');
    if (ch && typeof COMMUNITY_CONFIG !== 'undefined') ch.href = COMMUNITY_CONFIG.channel;
    try { window.scrollTo(0, 0); } catch (e) {}
}

function applyModeAvailability() {
    const has = _modeAvailability();
    document.querySelectorAll('.mode-buttons button[onclick]').forEach(function (btn) {
        const fn = _modeFnOf(btn);
        if (fn) btn.style.display = has[fn] ? '' : 'none';
    });
    const docsBtn = document.getElementById('docs-btn');
    if (docsBtn) docsBtn.style.display = has.renderDocuments ? '' : 'none';
    const videosBtn = document.getElementById('videos-btn');
    if (videosBtn) videosBtn.style.display = has.renderVideos ? '' : 'none';
    _modesLoading = false;
    // Settled = the documents list is known (even if empty) or its load failed (failed never counts as empty).
    const f = _modeLoadFailed[currentTermKey] || {};
    const docsSettled = Array.isArray(_docsCache[currentTermKey]) || !!f.documents;
    const videosSettled = Array.isArray(_videosCache[currentTermKey]) || !!f.videos;   // a video-only term must not flash "coming soon"
    const anyContent = Object.keys(has).some(function (k) { return has[k]; });
    _setTermEmpty(docsSettled && videosSettled && !anyContent);
    _renderModeSkeleton();
}

// "Switch Learning Mode" panels on finish screens: drop modes with no data.
// Returns true when at least one button is left (caller appends the panel only then).
function _pruneSwitchPanel(panel) {
    const has = _modeAvailability();
    let left = 0;
    panel.querySelectorAll('button[onclick]').forEach(function (btn) {
        const fn = _modeFnOf(btn);
        if (fn && !has[fn]) btn.remove(); else left++;
    });
    return left > 0;
}

// Progress dashboard: keep a row when the mode has data now OR the student has history in it.
function _dashModeVisible(fn, historical) {
    return !!_modeAvailability()[fn] || Number(historical) > 0;
}

// Documents live on the Gatekeeper, so availability needs one network call per term.
// Resolves to the list, or null when the request itself failed (network / bad response).
async function _fetchDocsForTerm(termKey, course, term) {
    if (_docsCache[termKey]) return _docsCache[termKey];
    try {
        let data = null;
        for (let pass = 0; pass < 2; pass++) {
            const session = _sessionForDocs();
            const response = await fetch(DOCS_SCRIPT_URL, {
                method: 'POST',
                redirect: 'follow',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({ action: 'GET_STUDENT_DOCS', course: course, term: term, session: session })
            });
            if (!response.ok) throw new Error('docs http ' + response.status);
            data = await response.json();
            const hidden = !!(data && data.success && data.data && data.data.locked);
            if (hidden && !session && _sessionForDocs()) continue;   // access arrived while this request was in flight
            break;
        }
        const d = (data && data.data) || {};
        const list = (data && data.success)
            ? (data.documents || d.documents || [])
            : [];
        if (d.locked) _docsLocked[termKey] = Number(d.count) || 0; else delete _docsLocked[termKey];
        _docsCache[termKey] = list;
        _rememberDocs(termKey, list);
        _setModeFailed(termKey, 'documents', false);
        return list;
    } catch (e) {
        _setModeFailed(termKey, 'documents', true);   // failed ≠ empty: button stays, retry below
        return null;
    }
}

async function _loadDocsAvailability(termKey, course, term, attempt) {
    attempt = attempt || 1;
    if (!_docsCache[termKey]) { _docsPendingFor = termKey; _renderModeSkeleton(); }   // one shimmer tile until Documents is known
    const list = await _fetchDocsForTerm(termKey, course, term);
    if (_docsPendingFor === termKey) _docsPendingFor = null;
    if (currentTermKey !== termKey) return;
    applyModeAvailability();
    if (list === null && attempt < 3) {
        setTimeout(function () {
            if (currentTermKey === termKey) _loadDocsAvailability(termKey, course, term, attempt + 1);
        }, 6000);
    }
}

// Videos live on the Gatekeeper too (separate "Videos" sheet). Same contract as documents:
// resolves to the list, or null when the request itself failed. The last good list is kept on the
// device so the Videos button and the saved (offline) videos still work without a connection.
async function _fetchVideosForTerm(termKey, course, term) {
    const failed = !!(_modeLoadFailed[termKey] && _modeLoadFailed[termKey].videos);
    if (_videosCache[termKey] && !failed) return _videosCache[termKey];
    try {
        let data = null;
        for (let pass = 0; pass < 2; pass++) {
            const session = _sessionForDocs();
            const response = await fetch(DOCS_SCRIPT_URL, {
                method: 'POST',
                redirect: 'follow',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({ action: 'GET_STUDENT_VIDEOS', course: course, term: term, session: session })
            });
            if (!response.ok) throw new Error('videos http ' + response.status);
            data = await response.json();
            if (!data || !data.success) throw new Error('videos not ok');
            const hidden = !!(data.data && data.data.locked);
            if (hidden && !session && _sessionForDocs()) continue;   // access arrived while this request was in flight
            break;
        }
        const list = (data.data && data.data.videos) || data.videos || [];
        const hiddenCount = (data.data && data.data.locked) ? (Number(data.data.count) || 0) : undefined;
        if (hiddenCount !== undefined) _videosLocked[termKey] = hiddenCount; else delete _videosLocked[termKey];
        _videosCache[termKey] = list;
        _setModeFailed(termKey, 'videos', false);
        if (hiddenCount === undefined) { try { localStorage.setItem('kaeri_videos_' + termKey, JSON.stringify(list)); } catch (e) {} }   // never save a hidden (empty) list over a real one
        return list;
    } catch (e) {
        _setModeFailed(termKey, 'videos', true);
        try {
            const saved = JSON.parse(localStorage.getItem('kaeri_videos_' + termKey) || 'null');
            if (Array.isArray(saved)) _videosCache[termKey] = saved;
        } catch (err) {}
        return null;
    }
}

async function _loadVideosAvailability(termKey, course, term, attempt) {
    attempt = attempt || 1;
    if (!_videosCache[termKey]) { _videosPendingFor = termKey; _renderModeSkeleton(); }   // one shimmer tile until Videos is known
    const list = await _fetchVideosForTerm(termKey, course, term);
    if (_videosPendingFor === termKey) _videosPendingFor = null;
    if (currentTermKey !== termKey) return;
    applyModeAvailability();
    if (list === null && attempt < 3) {
        setTimeout(function () {
            if (currentTermKey === termKey) _loadVideosAvailability(termKey, course, term, attempt + 1);
        }, 6000);
    }
}

// A failed load must not read as "empty": show a retrying note instead of the empty-state text.
function _emptyOrRetrying(kind, emptyHtml) {
    const f = _modeLoadFailed[currentTermKey] || {};
    return f[kind]
        ? '<h3>📡 Still loading</h3><p style="color:#a0a8b4;">Connection issue — retrying automatically…</p>'
        : emptyHtml;
}

// A failed load (not an empty one) retries quietly a few times, then the mode reveals itself.
function _healFailedLoads(termKey, attempt) {
    attempt = attempt || 1;
    const f = _modeLoadFailed[termKey];
    if (!f || !(f.mcq || f.essay || f.flashcard) || attempt > 3) return;
    setTimeout(async function () {
        if (currentTermKey !== termKey) return;
        const course = currentCourse, term = currentTerm;
        const mcq = f.mcq       ? await loadMcqForTermKey(termKey) : null;
        const es  = f.essay     ? await loadEssayForTermKey(termKey, course, term) : null;
        const fc  = f.flashcard ? await loadFlashcardsForTermKey(termKey, course, term) : null;
        if (currentTermKey !== termKey) return;   // moved to another term mid-retry: drop the results
        if (mcq) currentMcqData         = mcq;
        if (es)  currentEssayData       = es;
        if (fc)  currentFlashcardTopics = fc;
        applyModeAvailability();
        _healFailedLoads(termKey, attempt + 1);
    }, 6000);
}

// Disable any term button whose dataset file is not yet in the manifest.
function hideUnavailableTerms() {
    document.querySelectorAll('.term-buttons button').forEach(function (btn) {
        const onclick = btn.getAttribute('onclick') || '';
        const m = onclick.match(/loadCourse\('(\w+)',\s*'(\w+)'/);
        if (!m) return;
        const key = m[1] + '_' + m[2];
        if (!MCQ_MANIFEST[key] && !EXTRA_TERMS[key]) {
            btn.disabled = true;
            btn.style.display = 'none';   // no dataset → no button (no "soon" label)
        }
    });
    // Course level: no visible term → no course button (same rule, one level up).
    document.querySelectorAll('.course-section').forEach(function (sec) {
        const terms = sec.querySelectorAll('.term-buttons button');
        const anyVisible = Array.prototype.some.call(terms, function (b) { return b.style.display !== 'none'; });
        if (terms.length > 0 && !anyVisible) sec.style.display = 'none';
    });
}

function loadGlobalData() {
    // MCQ is loaded per-term via the manifest (see loadMcqForTermKey).
    // Short Answer, Essay, and Flashcards keep their legacy global arrays.
    allShortData  = typeof shortData  !== 'undefined' ? shortData  : [];
    allEssayData  = typeof essayData  !== 'undefined' ? essayData  : [];
    allFlashcards = typeof flashcards !== 'undefined' ? flashcards : {};
}

async function initializeCourseLogic() {
    loadGlobalData();
    
    // Initialize TTS
    ttsEnabled = ttsSupported && localStorage.getItem("ttsEnabled") === "true";
    const modeButtonsDiv = document.querySelector('.mode-buttons');
    
    if (modeButtonsDiv) {
        // Add TTS Button if missing
        if (!document.getElementById('tts-toggle-button')) {
            const ttsButton = document.createElement('button');
            ttsButton.id = 'tts-toggle-button';
            ttsButton.onclick = toggleTTS;
            modeButtonsDiv.appendChild(ttsButton);
            updateTtsButtonText();
        }
        // Reader settings (voice + speed) next to the toggle
        if (ttsSupported && !document.getElementById('tts-settings-button')) {
            const ttsSettingsBtn = document.createElement('button');
            ttsSettingsBtn.id = 'tts-settings-button';
            ttsSettingsBtn.textContent = '🎛️ Reader Settings';
            ttsSettingsBtn.onclick = openTtsSettings;
            modeButtonsDiv.appendChild(ttsSettingsBtn);
        }
        
        // Add Progress Dashboard Button if missing
        if (!document.getElementById('progress-btn')) {
            const progressBtn = document.createElement('button');
            progressBtn.id = 'progress-btn';
            progressBtn.innerHTML = "\uD83D\uDCCA My Progress";
            progressBtn.style.backgroundColor = "#6f42c1";
            progressBtn.style.color = "white";
            progressBtn.style.border = "none";
            progressBtn.style.padding = "15px 20px";
            progressBtn.style.fontSize = "1.1em";
            progressBtn.style.borderRadius = "8px";
            progressBtn.style.boxShadow = "0 4px 8px rgba(0,0,0,0.2)";
            progressBtn.style.cursor = "pointer";
            progressBtn.onclick = renderProgressDashboard;
            modeButtonsDiv.appendChild(progressBtn);
        }

        // Add Document Button if missing
        if (!document.getElementById('docs-btn')) {
            const docBtn = document.createElement('button');
            docBtn.id = 'docs-btn';
            docBtn.style.display = 'none';   // revealed by applyModeAvailability() once the term has documents
            docBtn.innerHTML = "📂 Course Documents";
            docBtn.style.backgroundColor = "#28a745"; 
            docBtn.style.color = "white";
            docBtn.style.border = "none";
            docBtn.style.padding = "15px 20px";
            docBtn.style.fontSize = "1.1em";
            docBtn.style.borderRadius = "8px";
            docBtn.style.boxShadow = "0 4px 8px rgba(0,0,0,0.2)";
            docBtn.style.cursor = "pointer";
            docBtn.onclick = renderDocuments;

            // Insert as second button
            if (modeButtonsDiv.children.length > 1) {
                modeButtonsDiv.insertBefore(docBtn, modeButtonsDiv.children[1]);
            } else {
                modeButtonsDiv.appendChild(docBtn);
            }
        }

        // Add Video Button if missing (sits right after Documents)
        if (!document.getElementById('videos-btn')) {
            const vidBtn = document.createElement('button');
            vidBtn.id = 'videos-btn';
            vidBtn.style.display = 'none';   // revealed by applyModeAvailability() once the term has videos
            vidBtn.innerHTML = "📺 Course Videos";
            vidBtn.style.backgroundColor = "#dc3545";
            vidBtn.style.color = "white";
            vidBtn.style.border = "none";
            vidBtn.style.padding = "15px 20px";
            vidBtn.style.fontSize = "1.1em";
            vidBtn.style.borderRadius = "8px";
            vidBtn.style.boxShadow = "0 4px 8px rgba(0,0,0,0.2)";
            vidBtn.style.cursor = "pointer";
            vidBtn.onclick = renderVideos;

            const afterDocs = document.getElementById('docs-btn');
            if (afterDocs && afterDocs.parentNode === modeButtonsDiv) {
                modeButtonsDiv.insertBefore(vidBtn, afterDocs.nextSibling);
            } else {
                modeButtonsDiv.appendChild(vidBtn);
            }
        }
    }

    // Context Setup
    const body = document.body;
    currentCourse = body.getAttribute('data-course');
    currentTerm = body.getAttribute('data-term');
    currentTermKey = `${currentCourse}_${currentTerm}`;

    // Filter Data — MCQ loads per-term from the manifest; the others use legacy globals.
    currentMcqData         = await loadMcqForTermKey(currentTermKey);
    currentShortData       = filterDataByCourseAndTerm(allShortData, currentCourse, currentTerm);
    currentEssayData       = await loadEssayForTermKey(currentTermKey, currentCourse, currentTerm);
    currentFlashcardTopics = await loadFlashcardsForTermKey(currentTermKey, currentCourse, currentTerm);

    // Mode kill switch: a study mode shows only when this course/term has data for it.
    applyModeAvailability();
    _healFailedLoads(currentTermKey);
    _loadDocsAvailability(currentTermKey, currentCourse, currentTerm);   // background; Documents appears when the list is non-empty
    _loadVideosAvailability(currentTermKey, currentCourse, currentTerm); // background; Videos appears when the list is non-empty

    // Inject Viewer HTML if missing
    if (!document.getElementById('smart-doc-viewer')) {
        injectDocViewerHTML();
    }

    // Security Check
    await checkAccessStatus();
    _demoWelcome();
}
// ============================================================
// === 2. UNIVERSAL RENDERING ENGINE (KaTeX) ===
// ============================================================

function renderMath(targetId = null) {
    if (typeof renderMathInElement !== 'function') return;

    const renderOptions = {
        delimiters: [
            {left: "$$", right: "$$", display: true},
            {left: "$", right: "$", display: false},
            {left: "\\(", right: "\\)", display: false},
            {left: "\\[", right: "\\]", display: true}
        ],
        throwOnError: false
    };

    if (targetId) {
        const el = document.getElementById(targetId);
        if (el) renderMathInElement(el, renderOptions);
    } else {
        const form = document.getElementById("quiz-form");
        const result = document.getElementById("result");
        if (form) renderMathInElement(form, renderOptions);
        if (result) renderMathInElement(result, renderOptions);
    }
}

// ============================================================
// === 3. DOCUMENT DELIVERY ENGINE (FROM BASE A - PRESERVED) ===
// === v1.2 PATCH: instant shimmer on tap; verify in background; then load iframe ===
// ============================================================

function injectDocViewerHTML() {
    if (document.getElementById('smart-doc-viewer')) return;

    const viewerHTML = `
    <div id="smart-doc-viewer" style="display:none;">
        <style>
            /* ---- Document viewer layout (portrait = framed card, landscape = true full screen) ---- */
            #smart-doc-viewer { position:fixed; top:0; left:0; right:0; bottom:0; width:100%; height:100%; height:100dvh; background:rgba(0,0,0,0.95); z-index:9999; align-items:center; justify-content:center; backdrop-filter:blur(5px); }
            #smart-doc-viewer .dv-box { background:#1a1a2e; width:95%; height:95%; border-radius:15px; padding:0; display:flex; flex-direction:column; box-shadow:0 10px 40px rgba(0,0,0,0.5); border:2px solid #72efdd; overflow:hidden; position:relative; box-sizing:border-box; }
            #smart-doc-viewer .dv-head { display:flex; justify-content:space-between; align-items:center; gap:10px; padding:0 20px; background:#0d1b2a; border-bottom:1px solid #3e506e; min-height:50px; box-sizing:border-box; flex:none; }
            #smart-doc-viewer #viewer-title { color:white; margin:0; font-size:1.1em; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex:1; min-width:0; }
            #smart-doc-viewer .dv-actions { display:flex; gap:8px; align-items:center; flex:none; }
            #smart-doc-viewer .dv-btn { background:#2b3a55; color:white; border:none; padding:6px 12px; border-radius:6px; cursor:pointer; font-weight:bold; font-size:0.9em; }
            #smart-doc-viewer .dv-close { background:#dc3545; padding:6px 15px; }
            #smart-doc-viewer #pdf-canvas-container { flex:1; min-height:0; overflow-y:auto; overflow-x:hidden; padding:20px; display:flex; flex-direction:column; align-items:center; background:#222; gap:15px; -webkit-overflow-scrolling:touch; }
            #smart-doc-viewer #pdf-canvas-container:focus { outline:none; }
            #smart-doc-viewer canvas.doc-page { flex:none; width:100%; max-width:980px; height:auto; background:#fff; box-shadow:0 4px 10px rgba(0,0,0,0.5); }
            #smart-doc-viewer canvas.doc-page:not([data-done="1"]) { background:linear-gradient(90deg,#f1f5f9 25%,#dbe3ec 37%,#f1f5f9 63%); background-size:400% 100%; animation:kvPage 1.4s ease infinite; }
            @keyframes kvPage { 0% { background-position:100% 0; } 100% { background-position:0 0; } }
            @media (prefers-reduced-motion:reduce) { #smart-doc-viewer canvas.doc-page { animation:none !important; } }
            #smart-doc-viewer .dv-foot { text-align:center; color:#888; font-size:0.75em; padding:5px; background:#0d1b2a; border-top:1px solid #3e506e; flex:none; }

            /* Landscape phones: IMMERSIVE. The page owns the whole screen; header + controls are
               overlays that appear on a tap on the page and fade away by themselves. */
            @media (orientation:landscape) and (max-height:520px) {
                #smart-doc-viewer .dv-box { width:100%; height:100%; border-radius:0; border:none; }
                #smart-doc-viewer #pdf-canvas-container { position:absolute; top:0; left:0; right:0; bottom:0; height:100%; padding:0 env(safe-area-inset-right) 0 env(safe-area-inset-left); gap:4px; }
                #smart-doc-viewer canvas.doc-page { max-width:none; box-shadow:none; }
                #smart-doc-viewer .dv-foot { display:none; }

                #smart-doc-viewer .dv-head { position:absolute; top:0; left:0; right:0; z-index:8; height:36px; min-height:0; padding:0 max(10px, env(safe-area-inset-right)) 0 max(10px, env(safe-area-inset-left)); background:rgba(13,27,42,.94); transform:translateY(-110%); transition:transform .2s ease; }
                #smart-doc-viewer #viewer-title { font-size:.85em; text-align:left; margin:0 !important; }
                #smart-doc-viewer .dv-btn { padding:0 10px !important; height:26px !important; min-height:0 !important; margin:0 !important; line-height:1 !important; font-size:.8em !important; }

                #smart-doc-viewer #doc-reader-bar { position:absolute; left:0; right:0; bottom:0; z-index:8; background:rgba(13,27,42,.94) !important; transform:translateY(110%); transition:transform .2s ease; }
                #smart-doc-viewer .dv-box.ui-on .dv-head, #smart-doc-viewer .dv-box.ui-on #doc-reader-bar { transform:none; }
                #doc-reader-bar .dr-row { flex-wrap:nowrap !important; padding:2px 10px !important; gap:5px !important; }
                #doc-reader-bar .dr-btn, #doc-reader-bar .dr-page { height:28px !important; min-height:0 !important; min-width:32px !important; padding:0 8px !important; margin:0 !important; line-height:1 !important; font-size:.85em !important; }
                #doc-reader-bar .dr-status { display:none !important; }
                #doc-reader-bar #doc-reader-settings { max-height:40dvh; overflow-y:auto; }
                #doc-reader-bar #dr-furn-row { display:none !important; }
                #doc-jump { max-height:70dvh; }
            }

            @media not all and (hover:hover) and (pointer:fine) { #dv-help { display:none; } }
            #doc-help.dh-hover { background:transparent; pointer-events:none; align-items:flex-start; justify-content:flex-end; padding-top:52px; }
            #doc-help.dh-hover .dh-card { pointer-events:auto; box-shadow:0 10px 30px rgba(0,0,0,.6); max-height:calc(100% - 8px); }
            #doc-help { display:none; position:absolute; top:0; left:0; right:0; bottom:0; z-index:20; background:rgba(5,10,20,.94); align-items:center; justify-content:center; padding:12px; box-sizing:border-box; }
            #doc-help .dh-card { background:#0d1b2a; border:1px solid #72efdd; border-radius:12px; padding:16px 20px; max-width:560px; width:100%; max-height:100%; overflow-y:auto; color:#e0e6ed; font-size:.9em; }
            #doc-help h4 { margin:0 0 10px; color:#72efdd; }
            #doc-help .dh-grid { display:grid; grid-template-columns:auto 1fr; gap:6px 14px; align-items:center; }
            #doc-help kbd { background:#1a1a2e; border:1px solid #3e506e; border-bottom-width:2px; border-radius:5px; padding:1px 7px; font:inherit; font-size:.85em; color:#fff; white-space:nowrap; }
            #doc-help .dh-note { color:#7d8797; font-size:.8em; margin-top:10px; }

            /* ---- TRUE FULL SCREEN (desktop / tablet button, F key): no frame, no rounded edges,
                   header + page controls are overlays that appear on a tap / mouse-to-edge and fade away ---- */
            #smart-doc-viewer.dv-fs { background:#000; backdrop-filter:none; -webkit-backdrop-filter:none; }
            #smart-doc-viewer.dv-fs .dv-box { width:100%; height:100%; border-radius:0; border:none; box-shadow:none; background:#000; }
            #smart-doc-viewer.dv-fs #pdf-canvas-container { position:absolute; top:0; left:0; right:0; bottom:0; height:100%; padding:0 env(safe-area-inset-right) 0 env(safe-area-inset-left); gap:6px; background:#111; }
            #smart-doc-viewer.dv-fs canvas.doc-page { max-width:min(100%, 1280px); box-shadow:none; }
            #smart-doc-viewer.dv-fs .dv-foot { display:none; }
            #smart-doc-viewer.dv-fs .dv-head { position:absolute; top:0; left:0; right:0; z-index:8; background:rgba(13,27,42,.94); border-bottom:none; transform:translateY(-130%); transition:transform .2s ease; }
            #smart-doc-viewer.dv-fs #doc-reader-bar { position:absolute; left:0; right:0; bottom:0; z-index:8; background:rgba(13,27,42,.94) !important; border-top:none !important; transform:translateY(130%); transition:transform .2s ease; }
            #smart-doc-viewer.dv-fs .dv-box.ui-on .dv-head, #smart-doc-viewer.dv-fs .dv-box.ui-on #doc-reader-bar { transform:none; }
            #smart-doc-viewer.dv-fs .dv-box:not(.ui-on) #pdf-canvas-container { cursor:none; }

            /* ---- Reading surface: textured charcoal, white sheets ---- */
            #smart-doc-viewer #pdf-canvas-container { background-color:#2b2d31; background-image:repeating-linear-gradient(0deg,rgba(255,255,255,.022) 0 1px,transparent 1px 3px),repeating-linear-gradient(90deg,rgba(0,0,0,.09) 0 1px,transparent 1px 4px); }
            #smart-doc-viewer canvas.doc-page { box-shadow:0 3px 14px rgba(0,0,0,.6); }
            #smart-doc-viewer.dv-focus #pdf-canvas-container { position:absolute; top:0; left:0; right:0; bottom:0; height:100%; padding:8px; gap:12px; }
            #smart-doc-viewer.dv-focus .dv-head { position:absolute; top:0; left:0; right:0; z-index:8; background:rgba(13,27,42,.95); transform:translateY(-110%); visibility:hidden; transition:transform .22s ease, visibility .22s; }
            #smart-doc-viewer.dv-focus #doc-reader-bar { position:absolute; left:0; right:0; bottom:0; z-index:8; background:rgba(13,27,42,.95) !important; transform:translateY(110%); visibility:hidden; transition:transform .22s ease, visibility .22s; }
            #smart-doc-viewer.dv-focus .dv-box.ui-on .dv-head, #smart-doc-viewer.dv-focus .dv-box.ui-on #doc-reader-bar { transform:none; visibility:visible; }
            #smart-doc-viewer.dv-focus .dv-foot { display:none; }
            #smart-doc-viewer.dv-focus #pdf-canvas-container { touch-action:pan-x pan-y; }   /* two fingers zoom the document, not the whole app */
            #smart-doc-viewer #pdf-canvas-container.kv-paged canvas.doc-page:not(.kv-cur) { display:none; }
            #smart-doc-viewer #pdf-canvas-container.kv-paged canvas.kv-cur { margin:auto 0; }

            /* ---- No printing while a document is open: the browser prints an empty page ---- */
            @media print {
                html, body.kv-doc-open { background:#fff !important; }
                body.kv-doc-open > * { display:none !important; }
                body.kv-doc-open::before { content:"Protected content - printing is disabled."; display:block; padding:48px 24px; font:20px/1.4 sans-serif; color:#000; text-align:center; }
            }

            /* ---- Download progress + jump-to-page panel ---- */
            .dp-track { height:10px; background:#2b3a55; border-radius:6px; overflow:hidden; }
            .dp-fill { height:100%; width:0%; background:linear-gradient(90deg,#72efdd,#4ea8de); border-radius:6px; transition:width .25s ease; }
            #doc-reader-bar { position:relative; flex:none; }
            #doc-reader-bar .dr-row { display:flex; align-items:center; justify-content:center; flex-wrap:wrap; gap:6px; padding:8px 10px; }
            #doc-reader-bar .dr-btn { min-width:40px; height:38px; padding:0 10px; border-radius:8px; border:1px solid #3e506e; background:#1a1a2e; color:#fff; font-size:1em; cursor:pointer; }
            #doc-reader-bar .dr-btn:disabled { opacity:.4; cursor:default; }
            #doc-reader-bar .dr-primary { background:#72efdd; color:#0d1b2a; border-color:#72efdd; font-weight:bold; min-width:46px; }
            #doc-reader-bar .dr-page { color:#e0e6ed; font-size:.85em; min-width:96px; text-align:center; background:#1a1a2e; border:1px dashed #72efdd; border-radius:8px; height:38px; padding:0 10px; cursor:pointer; }
            #doc-reader-bar .dr-status { color:#72efdd; font-size:.8em; }
            #doc-reader-bar .dr-chip { border:1px solid #3e506e; background:#1a1a2e; color:#72efdd; border-radius:14px; padding:4px 12px; font-size:.75em; cursor:pointer; }
            #doc-reader-bar .dr-chip.off { color:#a0a8b4; }
            #doc-reader-bar .dr-set label { display:block; color:#a0a8b4; font-size:.8em; margin:8px 0 4px; }
            #doc-reader-bar .dr-set select { width:100%; padding:9px; border-radius:8px; background:#1a1a2e; color:#fff; border:1px solid #3e506e; }
            #doc-reader-bar .dr-set input[type=range] { width:100%; }
            #doc-reader-bar.no-tts #dr-play, #doc-reader-bar.no-tts #dr-stop, #doc-reader-bar.no-tts #dr-speed, #doc-reader-bar.no-tts #dr-settings-btn, #doc-reader-bar.no-tts #dr-status { display:none; }
            @media (max-width:480px) { #doc-reader-bar .dr-status { display:none; } }

            #doc-jump { display:none; position:absolute; left:0; right:0; bottom:100%; background:#0d1b2a; border-top:2px solid #72efdd; box-shadow:0 -8px 24px rgba(0,0,0,.55); padding:10px 12px 12px; z-index:5; max-height:min(60dvh, 380px); flex-direction:column; box-sizing:border-box; }
            #doc-jump .dj-top { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
            #doc-jump .dj-lbl { color:#a0a8b4; font-size:.8em; }
            #doc-jump #dj-input { width:84px; padding:8px; border-radius:8px; background:#1a1a2e; color:#fff; border:1px solid #72efdd; font-size:1em; text-align:center; }
            #doc-jump #dj-of { color:#e0e6ed; font-size:.9em; }
            #doc-jump .dj-go { background:#72efdd; color:#0d1b2a; border:none; border-radius:8px; padding:9px 16px; font-weight:bold; cursor:pointer; }
            #doc-jump .dj-x { margin-left:auto; background:transparent; color:#a0a8b4; border:1px solid #3e506e; border-radius:8px; padding:8px 12px; cursor:pointer; }
            #doc-jump #dj-range { width:100%; margin:10px 0 6px; accent-color:#72efdd; }
            #doc-jump .dj-list { overflow-y:auto; display:grid; grid-template-columns:repeat(auto-fill,minmax(54px,1fr)); gap:6px; padding:2px 0; -webkit-overflow-scrolling:touch; }
            #doc-jump .dj-list button { padding:9px 0; border-radius:8px; border:1px solid #3e506e; background:#1a1a2e; color:#e0e6ed; font-size:.9em; cursor:pointer; }
            #doc-jump .dj-list button.cur { background:#72efdd; color:#0d1b2a; border-color:#72efdd; font-weight:bold; }
            #doc-jump .dj-list { grid-template-columns:repeat(auto-fill,minmax(72px,1fr)); }
            #doc-jump .dj-list button { display:flex; flex-direction:column; align-items:center; gap:3px; padding:5px 4px; font-size:.78rem; }
            #doc-jump .dj-list button > * { pointer-events:none; }
            #doc-jump .dj-list canvas { width:100%; max-width:64px; height:auto; aspect-ratio:3/4; object-fit:contain; background:#fff; border-radius:3px; }
            #dr-tools { display:flex; align-items:center; justify-content:center; flex-wrap:wrap; gap:8px; padding:4px 10px 0; color:#e0e6ed; font-size:.85em; }
            #dr-tools .dr-btn { min-width:40px; padding:4px 10px; }
        </style>
        <div class="dv-box">

            <!-- Header -->
            <div class="dv-head">
                <h3 id="viewer-title">Document</h3>
                <div class="dv-actions">
                    <button id="dv-help" class="dv-btn" onclick="docHelpToggle()" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">⌨</button>
                    <button id="dv-fs" class="dv-btn" onclick="docToggleFullscreen()" aria-label="Full screen" title="Full screen"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="display:block" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg></button>
                    <button id="dv-layout" class="dv-btn" onclick="docToggleLayout()" aria-label="Switch to page by page">⇆ Pages</button>
                    <button class="dv-btn dv-close" onclick="closeDocViewer()">✕ Close</button>
                </div>
            </div>

            <!-- Loading Skeleton Overlay (Visible initially) -->
            <div id="doc-loader-overlay" class="viewer-loader">
                <div class="viewer-skeleton-box"></div>
                <p id="doc-loader-text" style="color:#72efdd; margin-top:20px; font-size:0.9em;">Verifying access...</p>
                <!-- Download progress (shown only while a file is being downloaded) -->
                <div id="doc-progress-wrap" style="display:none; width:80%; max-width:420px; margin-top:12px; text-align:center;">
                    <div class="dp-track"><div id="doc-progress-fill" class="dp-fill"></div></div>
                    <div style="display:flex; justify-content:space-between; margin-top:6px; font-size:0.8em; color:#a0a8b4;">
                        <span id="doc-progress-pct">0%</span>
                        <span id="doc-progress-detail"></span>
                    </div>
                    <button onclick="closeDocViewer()" style="margin-top:10px; background:transparent; color:#a0a8b4; border:1px solid #3e506e; padding:5px 14px; border-radius:6px; cursor:pointer; font-size:0.8em;">Cancel</button>
                </div>
            </div>

            <!-- PDF.js canvas container (pages are drawn here) -->
            <div id="pdf-canvas-container" tabindex="-1">
                <!-- PDF.js will inject <canvas> elements here -->
            </div>

            <!-- Page navigation + document voice reader (TTS) -->
            <div id="doc-reader-bar" style="display:none; background:#0d1b2a; border-top:1px solid #3e506e;">
                <div id="doc-jump">
                    <div class="dj-top">
                        <span class="dj-lbl">Go to page</span>
                        <input id="dj-input" type="number" inputmode="numeric" min="1" step="1" placeholder="#" aria-label="Page number">
                        <span id="dj-of">/ 1</span>
                        <button class="dj-go" onclick="docJumpSubmit()">Go</button>
                        <button class="dj-x" onclick="docJumpClose()" aria-label="Close page list">✕</button>
                    </div>
                    <input id="dj-range" type="range" min="1" max="1" value="1" aria-label="Scrub through pages">
                    <div id="dj-list" class="dj-list"></div>
                </div>
                <div id="doc-reader-settings" class="dr-set" style="display:none; padding:6px 14px 10px; border-bottom:1px solid #3e506e;">
                    <label for="dr-voice">Voice</label>
                    <select id="dr-voice" onchange="setTtsVoice(this.value)"></select>
                    <label for="dr-rate">Speed: <span id="dr-rate-label">1×</span></label>
                    <input type="range" id="dr-rate" min="0.5" max="2" step="0.25" value="1" oninput="setTtsRate(this.value); _docReaderSyncUi();">
                    <div style="color:#7d8797; font-size:.72em; margin-top:6px;">Voice and speed changes apply from the next sentence.</div>
                    <div id="dr-furn-list"></div>
                </div>
                <div id="dr-furn-row" style="display:none; text-align:center; padding:6px 10px 0;">
                    <button id="dr-furn" class="dr-chip" onclick="docReaderToggleFurniture()"></button>
                </div>
                <div id="dr-tools">
                    <button class="dr-btn" onclick="docZoom(-1)" aria-label="Zoom out">−</button>
                    <span id="dr-zoom">100%</span>
                    <button class="dr-btn" onclick="docZoom(1)" aria-label="Zoom in">+</button>
                </div>
                <div class="dr-row">
                    <button id="dr-play" class="dr-btn dr-primary" onclick="docReaderToggle()" aria-label="Read aloud">▶</button>
                    <button id="dr-prev" class="dr-btn" onclick="docReaderStep(-1)" aria-label="Previous page">⏮</button>
                    <button id="dr-page" class="dr-page" onclick="docJumpToggle()" aria-label="Choose a page">Page 1 / 1 ▾</button>
                    <button id="dr-next" class="dr-btn" onclick="docReaderStep(1)" aria-label="Next page">⏭</button>
                    <button id="dr-speed" class="dr-btn" onclick="docReaderCycleSpeed()" aria-label="Reading speed">1×</button>
                    <button id="dr-settings-btn" class="dr-btn" onclick="docReaderToggleSettings()" aria-label="Reader settings">🎛️</button>
                    <span id="dr-status" class="dr-status">🎧 Read aloud</span>
                </div>
            </div>

            <div id="doc-help" onclick="docHelpToggle()">
                <div class="dh-card" onclick="event.stopPropagation()">
                    <h4>⌨ Keyboard shortcuts</h4>
                    <div class="dh-grid">
                        <span><kbd>↑</kbd> <kbd>↓</kbd> <kbd>PgUp</kbd> <kbd>PgDn</kbd> <kbd>Space</kbd></span><span>Scroll the document</span>
                        <span><kbd>→</kbd> / <kbd>N</kbd></span><span>Next page</span>
                        <span><kbd>←</kbd> / <kbd>P</kbd></span><span>Previous page</span>
                        <span><kbd>Home</kbd> / <kbd>End</kbd></span><span>First / last page</span>
                        <span><kbd>G</kbd> or <kbd>/</kbd></span><span>Go to page (type a number, then Enter)</span>
                        <span><kbd>K</kbd></span><span>Read aloud: play / pause</span>
                        <span><kbd>S</kbd></span><span>Stop reading</span>
                        <span><kbd>+</kbd> / <kbd>-</kbd></span><span>Reading speed faster / slower</span>
                        <span><kbd>F</kbd></span><span>Full screen on / off</span>
                        <span><kbd>V</kbd></span><span>Switch view: Scroll / Pages</span>
                        <span><kbd>Z</kbd> / <kbd>X</kbd></span><span>Zoom in / out</span>
                        <span><kbd>0</kbd></span><span>Zoom back to 100%</span>
                        <span><kbd>?</kbd> / <kbd>H</kbd></span><span>Show / hide this help</span>
                        <span><kbd>Esc</kbd></span><span>Close help, then the page list, then the document</span>
                    </div>
                    <div class="dh-note">Printing (Ctrl+P) is disabled for protected documents.</div>
                </div>
            </div>

            <div class="dv-foot">
                Protected Content - Kaeri EdTech
            </div>
        </div>
    </div>`;

    document.body.insertAdjacentHTML('beforeend', viewerHTML);

    // Hide the full-screen button where the browser can't do it (e.g. iPhone Safari); landscape still maximises via CSS
    if (!(document.fullscreenEnabled || document.webkitFullscreenEnabled)) {
        const fs = document.getElementById('dv-fs');
        if (fs) fs.style.display = 'none';
    }
    _docBindJumpInputs();
}

// ── Stage 1: show the modal + shimmer skeleton IMMEDIATELY (instant feedback on tap) ──
function showDocViewerLoading(title) {
    const viewer = document.getElementById('smart-doc-viewer');
    const container = document.getElementById('pdf-canvas-container');
    const titleEl = document.getElementById('viewer-title');
    const loader = document.getElementById('doc-loader-overlay');
    const loaderText = document.getElementById('doc-loader-text');
    
    if (!viewer || !container) {
        injectDocViewerHTML();
        setTimeout(() => showDocViewerLoading(title), 50);
        return;
    }
    
    _uvRelease();
    titleEl.textContent = title || "Document";
    document.body.classList.add('kv-doc-open');           // print is blanked while a document is open
    container.innerHTML = "";                             // Clear previous to prevent ghosting
    container.scrollTop = 0;
    _docQ.list = []; _docLastPage = 1; _docJump = null; _docFsTried = false;
    _docResetUi();                                        // clear progress bar + voice reader from any previous document
    if (loaderText) loaderText.textContent = 'Verifying access...';
    if (loader) loader.style.display = 'flex';            // Show shimmer right now
    viewer.style.display = 'flex';
    document.body.style.overflow = 'hidden';
}

// ── Offline document cache (IndexedDB) ──
const OFFLINE_DB_NAME = 'kaeri_offline_docs';
const STORE_NAME = 'documents';

function getDb() {
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error('IndexedDB not supported')); return; }
        const req = indexedDB.open(OFFLINE_DB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

let _lastOfflineError = null;      // why the last save failed (e.g. QuotaExceededError), for the student-facing message

/** Read an offline entry. Returns an ArrayBuffer (new format), a Base64 string (older saves) or null. */
async function getOfflineDoc(key) {
    let db = null;
    try {
        db = await getDb();
        return await new Promise((resolve) => {
            const req = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
    } catch (e) { return null; }
    finally { try { if (db) db.close(); } catch (e) {} }
}

/** Save an entry. Returns true only when the browser confirms the write; false (with _lastOfflineError set) otherwise. */
async function saveDocOffline(key, value) {
    let db = null;
    try {
        db = await getDb();
        return await new Promise((resolve) => {
            let tx;
            try {
                tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).put(value, key);
            } catch (e) { _lastOfflineError = e; resolve(false); return; }
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => { _lastOfflineError = tx.error; resolve(false); };
            tx.onabort = () => { _lastOfflineError = tx.error; resolve(false); };
        });
    } catch (e) { _lastOfflineError = e; return false; }
    finally { try { if (db) db.close(); } catch (e) {} }
}

/** Base64 -> bytes. Documents are stored as raw bytes: about 25% smaller than the Base64 text. */
function _b64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
}

/**
 * Ask the browser to keep this site's offline files. Without this, Chrome treats them as "best effort"
 * and can delete them when the phone runs low on space. Chrome grants it to bookmarked / installed sites.
 */
async function _ensurePersistentStorage() {
    try {
        if (!navigator.storage || !navigator.storage.persist) return false;
        if (navigator.storage.persisted && await navigator.storage.persisted()) return true;
        return !!(await navigator.storage.persist());
    } catch (e) { return false; }
}
window.addEventListener('load', function () { _ensurePersistentStorage(); });   // re-asks on every visit: granted once the site is bookmarked/installed

function _offlineTipOnce() {
    try {
        if (localStorage.getItem('kaeri_persist_tip')) return;
        localStorage.setItem('kaeri_persist_tip', '1');
    } catch (e) {}
    showAppNotification("💡 Tip: bookmark this page or add it to your home screen so your phone keeps your offline documents.", "info", 7000);
}

/** Tell the student what happened after a download: saved, or why not. */
async function _reportOfflineSave(saved) {
    if (saved) {
        const persisted = await _ensurePersistentStorage();
        showAppNotification("✅ Saved. This document now opens offline.", "info", 2500);
        if (!persisted) setTimeout(_offlineTipOnce, 3000);
        return;
    }
    const quota = _lastOfflineError && (_lastOfflineError.name === 'QuotaExceededError' || /quota/i.test(String(_lastOfflineError.message || '')));
    showAppNotification(quota
        ? "⚠️ Your phone is low on storage, so this document could not be saved for offline use. Free some space and open it again."
        : "⚠️ This document could not be saved for offline use. It will download again next time.", "warning", 6000);
}

/** Server replies that really mean "this session is over" (vs. an Apps Script hiccup such as "Validation error"). */
function _isDefinitiveSessionFailure(msg) {
    return /revoked|expired|mismatch|not found|different account|invalid/i.test(String(msg || ''));
}
function _isDefinitiveDenial(v) {
    return !!v && (v.code === 'SESSION_INVALID' || v.code === 'SCOPE_DENIED' ||
        /revoked|expired|mismatch|not found|denied|unavailable|different account/i.test(String(v.message || '')));
}
// ── Offline lease: a server-signed pass that lets saved files open without internet ──
const LEASE_PUBLIC_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvu8CIXX3/M+7TmVXLxfOXTBr+G8goIcfnYt4H0PGM6ZXZeNq87R+zrErNWXZCD6KOF9/d8Uj35cnaZikTU8I6jsNTeVU20ZBKaBsY5MeeZRiOk4bK+c6MgOiMYLBTlQ+Ds7r0Lp4XmF4ef/TvQpUjwFvBa7JrtYkSc2IhEWZ/OmYFuvnonxx/qNN+E/Q6Y1PVdif5bTz1PjzjQ8xDJj0cXHO5zcr1TbfQ5LQIYDH7WAe9TqN7b0gBL8kEEpNWMZRCX43x1cOiWeWupT9vnsa09vkWnV9WCd2Yje2YEOMG7QHJU/fvWgsyuOW5SfgTOppZUc/O9J0J3Mgp9IwWYauSQIDAQAB';
const _CLOCK_SLACK = 10 * 60 * 1000;

function _b64uBytes(t) {
    t = t.replace(/-/g, '+').replace(/_/g, '/');
    return _b64ToBytes(t + '==='.slice((t.length + 3) % 4));
}

/** True only for a genuine, unexpired lease for this code, email and device. */
async function _localExpiryValid() {
    try {
        const [payload, sig] = (localStorage.getItem(`lease_${currentTermKey}`) || '').split('.');
        if (!sig) return false;
        const key = await crypto.subtle.importKey('spki', _b64ToBytes(LEASE_PUBLIC_KEY), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
        if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, _b64uBytes(sig), new TextEncoder().encode(payload)))) return false;
        const p = JSON.parse(new TextDecoder().decode(_b64uBytes(payload)));
        const now = Date.now(), seen = Number(localStorage.getItem('lease_seen')) || 0;
        if (now < Math.max(seen, p.iat) - _CLOCK_SLACK) return false;      // phone clock was turned back
        localStorage.setItem('lease_seen', String(Math.max(seen, now)));
        return now < p.exp && p.c === userCode
            && p.e === String(userEmail || '').toLowerCase().trim()
            && p.d === String(deviceFP || localStorage.getItem('device_fp') || '').trim();
    } catch (e) { return false; }
}

function _storeLease(lease, termKey) {
    if (lease === '') localStorage.removeItem(`lease_${termKey}`);
    if (!lease) return;
    localStorage.setItem(`lease_${termKey}`, lease);
    localStorage.setItem('lease_seen', String(Date.now()));
}

function showLeaseExpired() {
    if (document.getElementById('lease-modal')) return;
    const box = document.createElement('div');
    box.id = 'lease-modal';
    box.setAttribute('role', 'dialog');
    box.style.cssText = 'position:fixed; inset:0; z-index:100000; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; padding:20px;';
    box.innerHTML = '<div style="background:#2b3a55; color:#fff; border-radius:12px; padding:24px; max-width:340px; text-align:center;">'
        + '<h3>⏳ Offline access has expired</h3><p>You are still on Full Access. Your offline period has ended, so please reverify to view your saved files. They are still on this device.</p>'
        + '<button type="button" class="restart-button" data-verify>Verify now</button> <button type="button" class="restart-button" data-close>Close</button></div>';
    box.querySelector('[data-close]').onclick = () => box.remove();
    box.querySelector('[data-verify]').onclick = async () => {
        if (!navigator.onLine) { showAppNotification('📡 Connect to the internet, then tap Verify now again.', 'warning', 4000); return; }
        await silentRevalidation();
        const ok = await _localExpiryValid();
        box.remove();
        if (ok && currentQuizType === 'offline') renderOfflineFiles();
        if (ok) showAppNotification('✅ Verified. You can view your saved files again.', 'info', 3000);
        else if (hasFullAccess) showAppNotification('⚠️ Could not verify. Try again, or enter your code again on this device.', 'warning', 6000);
    };
    document.body.appendChild(box);
}
window.addEventListener('online', () => { silentRevalidation(); });
async function clearOfflineDocs() {
    let ok = true;
    try {
        const db = await getDb();
        ok = await new Promise((resolve) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).clear();
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
        });
        try { db.close(); } catch (e) {}
    } catch (e) { ok = false; console.error("Failed to clear offline database", e); }
    // Saved document and video chunks live in Cache Storage, not IndexedDB
    try { if ('caches' in window) { await caches.delete('kaeri-video-chunks-v1'); await caches.delete(UV_CACHE); } }
    catch (e) { ok = false; console.error("Failed to clear offline cache", e); }
    return ok;
}

// ── OFFLINE FILES screen (main menu button) ──
function _rememberDocs(termKey, list) {
    try { if (list && list.length) localStorage.setItem('kaeri_docs_' + termKey, JSON.stringify(list)); } catch (e) {}
}
function _storedList(key, memory) {
    if (memory && memory.length) return memory;
    try { const a = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}

async function _cacheUrls(name) {
    try {
        if (!('caches' in window)) return [];
        return (await (await caches.open(name)).keys()).map(r => r.url);
    } catch (e) { return []; }
}

async function _idbKeys() {
    let db = null;
    try {
        db = await getDb();
        return await new Promise((resolve) => {
            const req = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAllKeys();
            req.onsuccess = () => resolve((req.result || []).map(String));
            req.onerror = () => resolve([]);
        });
    } catch (e) { return []; }
    finally { try { if (db) db.close(); } catch (e) {} }
}

// ── Offline Files: thumbnails, sizes and the offline-until date ──────────────
// A thumbnail is kept on the device (IndexedDB key "thumb_<id>", or "thumb_v_<id>" for videos) so the card
// still shows its picture with no signal. It is looked for in this order: saved on the device, the library's
// own cache, the Gatekeeper (online only), then the first page of the saved PDF. Nothing is shown from a
// real document while the offline lease is expired.
function _leaseExpiryMs() {
    try {
        const payload = (localStorage.getItem('lease_' + currentTermKey) || '').split('.')[0];
        if (!payload) return 0;
        return Number(JSON.parse(new TextDecoder().decode(_b64uBytes(payload))).exp) || 0;   // display only: _localExpiryValid() decides access
    } catch (e) { return 0; }
}

async function _ofFetchThumb(id) {
    try {
        const sess = _sessionForDocs();
        if (!sess) return '';
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 8000);
        const r = await fetch(DOCS_SCRIPT_URL, {
            method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ action: 'GET_DOCUMENT_THUMBNAIL', file_id: id, session: sess }), signal: ctl.signal
        });
        clearTimeout(timer);
        const res = await r.json();
        const uri = res && res.success && res.data && res.data.dataUri;
        return (uri && String(uri).indexOf('data:image') === 0) ? String(uri) : '';
    } catch (e) { return ''; }
}

/** First page of a PDF kept on this device, as a small JPEG. Works with no signal. */
async function _ofPdfThumb(it) {
    if (it.video || typeof pdfjsLib === 'undefined') return '';
    let bytes = null;
    const saved = await _uvSavedInfo(it.id);
    if (saved && saved.complete) {
        const kind = (String(saved.meta.mime || '') + ' ' + String(saved.meta.kind || '')).toLowerCase();
        if (kind.indexOf('pdf') === -1 || saved.meta.total > 30 * 1024 * 1024) return '';
        const src = new UvSource(it.id, {}, saved.meta, true);
        try {
            const parts = [];
            for (let i = 0; i < src.count; i++) parts.push(await src.chunk(i));
            bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
        } finally { src.close(); }
    } else {
        const legacy = await getOfflineDoc(it.id);
        if (!legacy) return '';
        bytes = (typeof legacy === 'string') ? _b64ToBytes(legacy) : new Uint8Array(legacy);
    }
    const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
    try {
        const page = await pdf.getPage(1);
        const base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: 168 / base.width });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        return canvas.toDataURL('image/jpeg', 0.7);
    } finally { try { pdf.destroy(); } catch (e) {} }
}

async function _ofThumbFor(it) {
    const key = 'thumb_' + (it.video ? 'v_' : '') + it.id;
    const mem = it.video ? _vidThumbCache : _docThumbCache;
    const kept = await getOfflineDoc(key);
    if (typeof kept === 'string' && kept.indexOf('data:image') === 0) return kept;
    let uri = mem[it.id] || '';
    if (!uri && navigator.onLine) uri = await _ofFetchThumb(it.id);
    if (!uri && !it.video) { try { uri = await _ofPdfThumb(it); } catch (e) { uri = ''; } }
    if (uri) await saveDocOffline(key, uri);
    return uri;
}

function _ofMetaHtml(it) {
    const status = it.expired ? '⏳ Offline access expired' : it.full ? 'Saved on this device' : 'Partly saved';
    const bits = [];
    if (it.size) bits.push(_fmtBytes(it.size));
    if (!it.expired && it.until) bits.push('Offline until ' + it.until);
    return '<div class="of-meta">' + status + '</div>' + (bits.length ? '<div class="of-sub">' + _vidEsc(bits.join(' · ')) + '</div>' : '');
}

function _ofSummaryText(items) {
    const total = items.reduce((n, it) => n + (it.size || 0), 0);
    return items.length + ' file' + (items.length === 1 ? '' : 's') + (total ? ' · ' + _fmtBytes(total) + ' on this device' : ' on this device');
}

/** After the screen is drawn: fill in sizes of older saves, then the pictures, one at a time. */
async function _ofHydrate(items, container, termKey, canShow) {
    const alive = () => currentQuizType === 'offline' && currentTermKey === termKey && container.isConnected && !!container.querySelector('.of-card');
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.size) continue;
        try {
            const v = await getOfflineDoc((it.video ? 'vid_' : '') + it.id);
            const n = v ? (typeof v === 'string' ? Math.round(v.length * 0.75) : (v.byteLength || v.size || 0)) : 0;
            if (n && alive()) {
                it.size = n;
                const m = container.querySelector('[data-info="' + i + '"]'); if (m) m.innerHTML = _ofMetaHtml(it);
                const s = container.querySelector('#of-summary'); if (s) s.textContent = _ofSummaryText(items);
            }
        } catch (e) {}
        if (!alive()) return;
    }
    if (!canShow) return;
    for (let i = 0; i < items.length; i++) {
        if (!alive()) return;
        let uri = '';
        try { uri = await _ofThumbFor(items[i]); } catch (e) { uri = ''; }
        if (!uri || !alive()) continue;
        const box = container.querySelector('[data-thumb="' + i + '"]');
        if (!box) continue;
        const img = new Image();
        img.alt = ''; img.decoding = 'async';
        img.onload = function () { if (box.isConnected) { box.textContent = ''; box.appendChild(img); } };
        img.src = uri;
    }
}

async function renderOfflineFiles() {
    const container = document.getElementById('quiz-form');
    const termKey = currentTermKey;
    currentQuizType = 'offline';
    updateProgress(0, 0);
    document.getElementById('result').innerHTML = '';
    container.innerHTML = '<p style="text-align:center; padding:30px;">Checking this device...</p>';

    const keys = await _idbKeys(), docUrls = await _cacheUrls(UV_CACHE), vidUrls = await _cacheUrls('kaeri-video-chunks-v1');
    const items = [];
    for (const d of _storedList('kaeri_docs_' + termKey, _docsCache[termKey])) {
        const id = String(d.fileId), mark = '/__kdoc__/' + encodeURIComponent(id) + '/';
        const info = await _uvSavedInfo(d.fileId);
        const full = keys.includes(id) || !!(info && info.complete);
        if (full || docUrls.some(u => u.includes(mark))) {   // partly saved ones get a "Continue saving" button
            items.push({ video: false, id: id, title: d.title, type: (info && info.meta && info.meta.mime) || d.type || '', full: full, size: (info && info.meta && info.meta.total) || 0 });
        }
    }
    for (const v of _storedList('kaeri_videos_' + termKey, _videosCache[termKey])) {
        const id = String(v.fileId), enc = encodeURIComponent(id);
        const parts = vidUrls.filter(u => u.includes('/__kchunk__/' + enc + '/')).length;
        let full = keys.includes('vid_' + id), size = 0;
        const vi = parts ? await _vidSavedInfo(id) : null;
        if (!full && vi) full = vi.have >= vi.count;
        if (vi) size = full ? vi.total : vi.have * _VID_CHUNK;
        if (full || parts) items.push({ video: true, id: id, title: v.title, type: 'video', full: full, size: size });
    }
    const expired = hasFullAccess && items.length > 0 && !(await _localExpiryValid());
    if (currentQuizType !== 'offline' || currentTermKey !== termKey) return;   // the student moved on

    const untilMs = _leaseExpiryMs();
    const until = untilMs ? new Date(untilMs).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    items.forEach(it => { it.expired = expired; it.until = until; });

    const thumb = (it, i) => {
        const t = docTypeLabel(it.type);
        return `<div class="of-thumb${it.video ? ' of-video' : ''}" role="button" tabindex="0" data-view="${i}" data-thumb="${i}" aria-label="Open ${_vidEsc(it.title)}">
                <span class="of-ph"><span class="of-ico">${expired ? '⏳' : t.icon}</span><span>${it.video ? 'VIDEO' : t.label}</span></span>
            </div>`;
    };
    const card = (it, i) => `
        <div class="of-card">
            <div class="of-top">
                ${thumb(it, i)}
                <div class="of-info">
                    <div class="of-title">${_vidEsc(it.title)}</div>
                    <div data-info="${i}">${_ofMetaHtml(it)}</div>
                </div>
            </div>
            <div class="of-actions">
                ${!it.video && !it.full && !it.expired
                    ? `<button type="button" class="of-btn of-view" data-continue="${i}">⬇ Continue saving</button>`
                    : `<button type="button" class="of-btn of-view" data-view="${i}">👁️ View</button>`}
                <button type="button" class="of-btn of-del" data-del="${i}">🗑️ Delete</button>
            </div>
        </div>`;
    const section = (heading, video) => {
        const cards = items.map((it, i) => it.video === video ? card(it, i) : '').join('');
        return cards ? `<h3 style="margin:16px 0 8px;">${heading}</h3><div class="of-grid">${cards}</div>` : '';
    };
    container.innerHTML = `<h2 style="text-align:center;">💾 Offline Files</h2>
        <p style="text-align:center; margin-bottom:4px;">${_vidEsc(currentCourse)} · Term ${_vidEsc(String(currentTerm).replace(/^T/i, ''))}</p>
        ${items.length ? `<div class="of-summary" id="of-summary">${_vidEsc(_ofSummaryText(items))}</div>` : ''}
        ${expired ? '<div style="text-align:center; margin-bottom:8px;"><p>⏳ Your offline access has expired.</p><button type="button" class="of-primary" onclick="showLeaseExpired()">Reverify</button></div>' : ''}
        ${items.length ? section('Documents', false) + section('Videos', true) : '<div class="of-empty"><p>No offline files for this course and term.</p><p>Open a document or video and tap <b>⬇ Save offline</b> to keep it here.</p></div>'}
        <button type="button" class="of-back" onclick="exitQuiz()">⬅ Back to Menu</button>
        <div class="of-danger"><button type="button" class="of-clear" onclick="deleteOfflineFiles()">🗑️ Delete all offline files on this device</button></div>`;
    // View goes through the normal openers, so the usual access checks apply
    const openItem = (el) => { const it = items[Number(el.dataset.view)]; if (it.video) attemptOpenVideo(it.id, it.title); else attemptOpenDoc(it.id, it.title, it.type); };
    container.querySelectorAll('[data-view]').forEach(b => {
        b.onclick = () => openItem(b);
        if (b.getAttribute('role') === 'button') b.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openItem(b); } };
    });
    // Opening the document online with this flag set starts saving the missing parts
    container.querySelectorAll('[data-continue]').forEach(b => {
        b.onclick = () => {
            if (!navigator.onLine) { showAppNotification('📡 Connect to the internet to continue saving.', 'warning'); return; }
            _uvContinueSave = String(items[Number(b.dataset.continue)].id);
            const it = items[Number(b.dataset.continue)];
            attemptOpenDoc(it.id, it.title, it.type);
        };
    });
    container.querySelectorAll('[data-del]').forEach(b => {
        b.onclick = () => deleteOfflineItem(items[Number(b.dataset.del)]);
    });
    if (items.length) _ofHydrate(items, container, termKey, !expired);
}

// In-app confirmation for deletes. Resolves true only when the student taps Delete.
let _deleteAnswer = null;
function askDelete(title, message) {
    const m = document.getElementById('delete-modal');
    if (!m) return Promise.resolve(false);
    if (_deleteAnswer) _deleteAnswer(false);
    document.getElementById('delete-title').textContent = title;
    document.getElementById('delete-message').textContent = message;
    openOverlay(m);
    return new Promise(resolve => { _deleteAnswer = resolve; });
}
function closeDeleteModal(yes) {
    closeOverlay(document.getElementById('delete-modal'));
    const answer = _deleteAnswer;
    _deleteAnswer = null;
    if (answer) answer(yes === true);
}

async function deleteOfflineItem(it) {
    if (!(await askDelete('Delete this file?', '"' + it.title + '" will be removed from this device.'))) return;
    closeDocViewer();
    let ok = true;
    let db = null;
    try {
        db = await getDb();
        ok = await new Promise((resolve) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete((it.video ? 'vid_' : '') + it.id);
            tx.objectStore(STORE_NAME).delete('thumb_' + (it.video ? 'v_' : '') + it.id);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
        });
    } catch (e) { ok = false; }
    finally { try { if (db) db.close(); } catch (e) {} }
    try {
        if ('caches' in window) {
            const enc = encodeURIComponent(it.id);
            const cache = await caches.open(it.video ? 'kaeri-video-chunks-v1' : UV_CACHE);
            for (const r of await cache.keys()) {
                const u = r.url;
                const mine = it.video
                    ? u.includes('/__kchunk__/' + enc + '/') || u.endsWith('/__kmeta__/' + enc) || u.endsWith('/__kctx__/' + enc)
                    : u.includes('/__kdoc__/' + enc + '/');
                if (mine) await cache.delete(r);
            }
        }
    } catch (e) { ok = false; }
    showAppNotification(ok ? '🗑️ Deleted from this device.' : '⚠️ Could not delete this file. Please try again.', ok ? 'info' : 'warning', 3000);
    renderOfflineFiles();
}

/** Remove every saved document and video from this device. Login stays. */
async function deleteOfflineFiles() {
    if (!(await askDelete('Delete all offline files?', 'Saved documents and videos for every course will be removed from this device.'))) return;
    closeDocViewer();
    const ok = await clearOfflineDocs();
    showAppNotification(ok ? '🗑️ Offline files deleted.' : '⚠️ Some offline files could not be deleted. Please try again.', ok ? 'info' : 'warning', 4000);
    renderOfflineFiles();
}

// ── Stage 2: render the PDF with PDF.js (only called AFTER verification succeeds) ──
let _docRenderId = 0;   // bumped whenever the viewer closes, so an in-flight render stops itself

async function renderPdfFromBase64(base64Data, title) {
    const container = document.getElementById('pdf-canvas-container');
    const loader = document.getElementById('doc-loader-overlay');
    if (!container) return;
    const myRenderId = ++_docRenderId;
    const _lt = document.getElementById('doc-loader-text');
    if (_lt) _lt.textContent = (base64Data && base64Data.__kvOpts) ? 'Opening...' : 'Preparing document...';
    container.innerHTML = ''; // Clear previous document

    try {
        if (typeof pdfjsLib === 'undefined') throw new Error('PDF.js not loaded');

        // Raw bytes (new offline format) or Base64 text (older saves)
        const streaming = !!(base64Data && base64Data.__kvOpts);          // streamed source (range transport)
        const bytes = streaming ? null
                    : (typeof base64Data === 'string') ? _b64ToBytes(base64Data)
                    : (base64Data instanceof Uint8Array ? base64Data : new Uint8Array(base64Data));

        if (streaming) await _kvFastWorker();
        if (myRenderId !== _docRenderId) return;

        // Load with PDF.js
        const pdf = await pdfjsLib.getDocument(streaming ? base64Data.__kvOpts : { data: bytes }).promise;
        if (myRenderId !== _docRenderId) return;   // viewer was closed meanwhile
        _docPdf = pdf;
        _docReaderInit(pdf.numPages);              // voice reader becomes available

        // Streamed: let the bar reach 100% before the pages appear
        if (streaming) {
            _docProgressFinish();
            await new Promise(r => setTimeout(r, 250));
            if (myRenderId !== _docRenderId) return;
        }

        // Hide loader, show page count
        if (loader) loader.style.display = 'none';
        const titleEl = document.getElementById('viewer-title');
        if (titleEl) titleEl.textContent = title + ' (' + pdf.numPages + ' pages)';

        // One placeholder per page (correct shape, nothing drawn yet) so every page exists and can be jumped to.
        // Pages are then drawn on demand, nearest to the reader first.
        const first = await pdf.getPage(1);
        if (myRenderId !== _docRenderId) return;
        const base = first.getViewport({ scale: 1 });
        const frag = document.createDocumentFragment();
        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
            const canvas = document.createElement('canvas');
            canvas.className = 'doc-page';
            canvas.width = 1; canvas.height = 1;
            canvas.dataset.page = pageNum;
            canvas.style.aspectRatio = base.width + ' / ' + base.height;
            frag.appendChild(canvas);
        }
        container.appendChild(frag);
        _docZoom = 1; _docApplyZoom();
        _docQ.list = []; _docLastPage = 1;
        _docBindViewerEvents();
        _docJumpBuild();
        let saved = 0;                             // resume where this reader stopped
        try { saved = parseInt(localStorage.getItem('kaeri_doc_page_' + _docOpenFileId), 10) || 0; } catch (e) {}
        if (_docOpenFileId && saved > 1 && saved <= pdf.numPages) {
            _docLastPage = saved;
            _docJump = { page: saved, until: Date.now() + 1500 };
            _docScrollToPage(saved, false);
            showAppNotification('Resumed at page ' + saved + '.', 'info', 2200);
        }
        _docPump();

        // Fire-and-forget analytics
        logAnalyticsEvent('document_view', `Viewed: ${title}`);
        return true;
    } catch (err) {
        console.error(err);
        if (myRenderId !== _docRenderId) return;
        if (base64Data && base64Data.__kvOpts) return false;     // streamed: the caller falls back to a full download
        if (loader) loader.style.display = 'none';
        container.innerHTML = '<p style="color:#dc3545; text-align:center;">Failed to render PDF. The file might be corrupted or not a PDF.</p>';
        return false;
    }
}

// ============================================================
// === DOWNLOAD PROGRESS BAR (shown while a PDF downloads) ===
// The server work (reading the file from Drive) sends no bytes, so that wait is an
// estimate that creeps towards 30%. The transfer itself is real: bytes received vs the
// expected size. Everything is capped at 96% until the file has fully arrived.
// ============================================================
let _docAbort = null;
let _docProgTimer = null;
const _docProg = { shown: 0, stage: 'idle', start: 0, got: 0, total: 0 };

function _fmtBytes(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
}

/** Expected size of the Base64 download, from the Documents sheet "FileSize" (e.g. "4.04 MB"). 0 = unknown. */
function _expectedDocBytes(fileId) {
    try {
        const list = _docsCache[currentTermKey] || [];
        const d = list.find(x => String(x.fileId) === String(fileId));
        if (!d || !d.size) return 0;
        const m = String(d.size).trim().match(/^([\d.,]+)\s*(B|KB|MB|GB)?$/i);
        if (!m) return 0;
        const n = parseFloat(m[1].replace(/,/g, ''));
        if (!isFinite(n) || n <= 0) return 0;
        const mult = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824 }[(m[2] || 'B').toUpperCase()];
        return Math.round(n * mult * 4 / 3) + 400;   // Base64 inflates by 4/3, plus the JSON envelope
    } catch (e) { return 0; }
}

function _docProgressRender() {
    const p = _docProg;
    const fill = document.getElementById('doc-progress-fill');
    const pct = document.getElementById('doc-progress-pct');
    const det = document.getElementById('doc-progress-detail');
    if (fill) fill.style.width = p.shown + '%';
    if (pct) pct.textContent = Math.floor(p.shown) + '%';
    if (det) {
        det.textContent = p.stage === 'server' ? 'Preparing file...'
                        : p.stage === 'transfer' ? (p.got ? _fmtBytes(p.got) + ' received' + (_kvFast ? ' · fast open' : '') : 'Starting download...')
                        : p.stage === 'done' ? 'Done' : '';
    }
}

function _docProgressTick() {
    const p = _docProg;
    const t = (Date.now() - p.start) / 1000;
    let target = 0;
    if (p.stage === 'server') {
        target = 30 * (1 - Math.exp(-t / 5));                       // creeps towards 30%, never reaches it
    } else if (p.stage === 'transfer') {
        const frac = p.total > 0 ? Math.min(p.got / p.total, 1)     // real: bytes received / expected
                                 : 1 - Math.exp(-p.got / 1500000);  // size unknown: smooth curve
        // Until the first byte lands the server is still reading the part: creep on so it never looks frozen.
        if (!p.waitFrom) p.waitFrom = Date.now();
        target = p.got ? 45 + 50 * frac : 30 + 15 * (1 - Math.exp(-(Date.now() - p.waitFrom) / 6000));
    }
    p.shown = Math.max(p.shown, Math.min(target, 96));
    _docProgressRender();
}

function _docProgressStart() {
    clearInterval(_docProgTimer);
    Object.assign(_docProg, { shown: 0, stage: 'server', start: Date.now(), got: 0, total: 0, waitFrom: 0 });
    const wrap = document.getElementById('doc-progress-wrap');
    if (wrap) wrap.style.display = 'block';
    _docProgressRender();
    _docProgTimer = setInterval(_docProgressTick, 150);
}

function _docProgressFinish() {
    clearInterval(_docProgTimer); _docProgTimer = null;
    _docProg.stage = 'done'; _docProg.shown = 100;
    _docProgressRender();
}

function _docProgressStop() {
    clearInterval(_docProgTimer); _docProgTimer = null;
    _docProg.stage = 'idle'; _docProg.shown = 0;
    const wrap = document.getElementById('doc-progress-wrap');
    if (wrap) wrap.style.display = 'none';
    _docProgressRender();
}


// ============================================================
// === SIZE-PROOF DOCUMENT DOWNLOAD (chunked, parallel, resumable) ===
// Replaces the single giant Base64 response, which Apps Script cannot deliver for big files.
// Each call returns one slice (3 MB). Slice 0 also tells us the total size.
// ============================================================
const DOC_CHUNK_BYTES = 3 * 1024 * 1024;     // multiple of 256 KB; Base64 makes it ~4 MB on the wire
const DOC_PARALLEL = 3;                      // slices in flight at once
const DOC_TRIES = 6;                         // attempts per slice
let _docPartial = null;                      // { fileId, total, buf, done:Set, mime } kept after a failure so a re-open resumes

function _docSleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    });
}

/** If the phone is offline, wait (up to maxMs) for it to come back instead of burning retries. */
function _docWaitOnline(signal, maxMs) {
    if (navigator.onLine) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const done = () => { clearTimeout(t); window.removeEventListener('online', done); resolve(); };
        const t = setTimeout(done, maxMs);
        window.addEventListener('online', done, { once: true });
        if (signal) signal.addEventListener('abort', () => { clearTimeout(t); window.removeEventListener('online', done); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    });
}

/** res.json() that reports bytes as they arrive, so the progress bar can move. */
async function _docReadJson(res, onBytes) {
    if (!res.body || !res.body.getReader) return res.json();
    const reader = res.body.getReader(), decoder = new TextDecoder();
    let text = '';
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        onBytes(value.length);
        text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
}

/** One slice, with retries. Stops early on a real denial (revoked, expired, wrong scope). */
async function _docFetchChunk(fileId, session, start, signal, length, variant, onBytes) {
    let last = null;
    for (let a = 0; a < DOC_TRIES; a++) {
        await _docWaitOnline(signal, 30000);
        try {
            const res = await fetch(APPS_SCRIPT_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({ action: 'get_document_chunk', file_id: fileId, start: start, length: length || DOC_CHUNK_BYTES, variant: variant || '', session: session }),
                signal: signal
            });
            const j = onBytes ? await _docReadJson(res, onBytes) : await res.json();
            if (j && j.success && j.data && typeof j.data.base64 === 'string' && j.data.start === start) return j.data;
            last = j;
            if (_isDefinitiveDenial(j) && !/temporar/i.test(String(j && j.message))) break;
        } catch (e) {
            if (e && e.name === 'AbortError') throw e;
            last = { success: false, message: 'Network error' };
        }
        await _docSleep(Math.min(800 * Math.pow(2, a), 8000), signal);
    }
    const err = new Error((last && last.message) || 'Download failed');
    err.reply = last;
    throw err;
}

/** Download the whole document as a Uint8Array, any size. Throws (with .reply) on denial or exhausted retries. */
async function _downloadDocChunked(fileId, session, signal, variant) {
    _docProgressStart();
    let part = (_docPartial && _docPartial.fileId === fileId + '|' + (variant || '')) ? _docPartial : null;

    if (!part) {
        const first = await _docFetchChunk(fileId, session, 0, signal, DOC_CHUNK_BYTES, variant);
        let buf;
        try { buf = new Uint8Array(first.total); }
        catch (e) { throw new Error('This file is too large for this device\'s memory'); }
        const bytes0 = _b64ToBytes(first.base64);
        buf.set(bytes0, 0);
        part = _docPartial = { fileId: fileId + '|' + (variant || ''), total: first.total, buf: buf, done: new Set([0]), mime: first.mimeType };
    }

    const total = part.total;
    const count = Math.ceil(total / DOC_CHUNK_BYTES);
    _docProg.stage = 'transfer';
    _docProg.total = total;
    const gotBytes = () => { let n = 0; part.done.forEach(i => { n += Math.min(DOC_CHUNK_BYTES, total - i * DOC_CHUNK_BYTES); }); return n; };
    _docProg.got = gotBytes();

    const todo = [];
    for (let i = 0; i < count; i++) if (!part.done.has(i)) todo.push(i);
    let next = 0, failure = null;

    async function worker() {
        while (!failure) {
            const n = next++;
            if (n >= todo.length) return;
            const idx = todo[n];
            try {
                const d = await _docFetchChunk(fileId, session, idx * DOC_CHUNK_BYTES, signal, DOC_CHUNK_BYTES, variant);
                if (d.total !== total) throw new Error('The file changed on the server. Please open it again.');
                const bytes = _b64ToBytes(d.base64);
                const expected = Math.min(DOC_CHUNK_BYTES, total - idx * DOC_CHUNK_BYTES);
                if (bytes.length !== expected) throw new Error('Received an incomplete part');
                part.buf.set(bytes, idx * DOC_CHUNK_BYTES);
                part.done.add(idx);
                _docProg.got = gotBytes();
            } catch (e) {
                if (!failure) failure = e;
                return;
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(DOC_PARALLEL, todo.length) }, worker));
    if (failure) {
        if (failure.message && /file changed/i.test(failure.message)) _docPartial = null;   // stale partial: start over next time
        throw failure;
    }

    if (part.done.size !== count) throw new Error('Download incomplete');
    const out = part.buf;
    _docPartial = null;
    // Integrity check: a PDF starts with "%PDF"
    if (out.length < 5 || out[0] !== 0x25 || out[1] !== 0x50 || out[2] !== 0x44 || out[3] !== 0x46) {
        throw new Error('The downloaded file is not a valid PDF');
    }
    return out;
}

/** POST to the Gatekeeper and stream the response so the bar can show real progress. Returns the parsed JSON. */
async function _fetchDocWithProgress(body, expectedBytes, signal) {
    _docProgressStart();
    const res = await fetch(APPS_SCRIPT_URL, {
        method: 'POST',
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: body,
        signal: signal
    });
    const len = parseInt(res.headers.get('Content-Length'), 10);
    _docProg.total = (isFinite(len) && len > 0) ? len : expectedBytes;
    _docProg.stage = 'transfer';

    if (!res.body || !res.body.getReader) return await res.json();   // old browser: no streaming, bar just jumps

    const reader = res.body.getReader();
    const chunks = [];
    while (true) {
        const part = await reader.read();
        if (part.done) break;
        chunks.push(part.value);
        _docProg.got += part.value.length;
    }
    const all = new Uint8Array(_docProg.got);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) { all.set(chunks[i], off); off += chunks[i].length; }
    chunks.length = 0;
    return JSON.parse(new TextDecoder().decode(all));
}

// ============================================================
// === DOCUMENT VOICE READER (TTS) ===
// Reads the open PDF aloud page by page with the app's existing Smart TTS engine
// (voice, speed, pausing, maths clean-up). Works offline with on-device voices.
// ============================================================
let _docPdf = null;
const _docTextCache = {};
const _docReader = { active: false, busy: false, internal: false, token: 0, page: 1, total: 0 };
const _DOC_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
let _docScrollBound = false;

// ---------- Page furniture: headers/footers that repeat on every page (copyright lines, page numbers...) ----------
// Learned per document from RECURRENCE (same text, same vertical band, on most pages), so it works for any
// publisher. Position alone never removes text; a keyword (©, "all rights reserved") is needed without recurrence.
const _docFurn = { on: true, learning: false, keys: new Set(), list: [], ready: Promise.resolve() };
try { _docFurn.on = localStorage.getItem('kaeri_doc_skip_furniture') !== '0'; } catch (e) {}
let _docOpenFileId = '';
const _DOC_FURN_KEYWORDS = /(©|\(c\)\s*\d{4}|all\s+rights\s+reserved|may\s+not\s+be\s+(scanned|copied|duplicated|posted))/i;

function _docCleanText(t) {
    return String(t).replace(/[­]/g, '')
        .replace(/ﬁ/g, 'fi').replace(/ﬂ/g, 'fl').replace(/ﬀ/g, 'ff')
        .replace(/ﬃ/g, 'ffi').replace(/ﬄ/g, 'ffl')
        .replace(/\s+/g, ' ').trim();
}

/** Same text (digits/case/spacing ignored) in the same 5% vertical band = same piece of furniture. */
function _docFurnKey(text, band) {
    return text.toLowerCase().replace(/\s+/g, '').replace(/\d+/g, '#') + '|' + band;
}

/** Group raw PDF.js items into visual lines with position (top = 0 at the page top, 1 at the bottom) and font size. */
function _docGroupLines(items, view) {
    const fsOf = it => Math.abs(it.height) || Math.abs((it.transform || [])[3]) || Math.abs((it.transform || [])[0]) || 10;
    const y0 = view ? view[1] : 0;
    const H = view ? ((view[3] - view[1]) || 1) : 0;
    const lines = [];
    const seen = new Set();                 // overprinted duplicates: identical text drawn twice at the same spot
    let cur = null, prev = null;
    function flush() {
        if (cur && cur.t.trim()) {
            cur.top = H ? 1 - (cur.y - y0) / H : 0.5;
            cur.band = Math.max(0, Math.min(19, Math.floor(cur.top * 20)));
            lines.push(cur);
        }
        cur = null; prev = null;
    }
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const str = it.str || '';
        const tr = it.transform || [1, 0, 0, 1, 0, 0];
        const fs = fsOf(it);
        if (str.trim()) {
            // Overprint: the same text drawn twice at (almost) the same spot. Compare cleaned text ("ﬁ" == "fi")
            // and look in the neighbouring 1pt cells, so a 0.2pt nudge between the two layers can't split a pair.
            const ct = _docCleanText(str), rx = Math.round(tr[4]), ry = Math.round(tr[5]);
            let dup = false;
            for (let dx = -1; dx <= 1 && !dup; dx++)
                for (let dy = -1; dy <= 1 && !dup; dy++)
                    if (seen.has(ct + '|' + (rx + dx) + '|' + (ry + dy))) dup = true;
            if (dup) continue;
            seen.add(ct + '|' + rx + '|' + ry);
            if (prev && Math.abs(tr[5] - prev.tr[5]) > Math.max(2, fs * 0.45)) flush();   // new baseline = new line (small shifts are super/subscripts)
            if (!cur) cur = { t: '', x: tr[4], y: tr[5], fs: fs, top: 0.5, band: 10 };
            else if (prev) {
                const gap = tr[4] - (prev.tr[4] + (prev.w || 0));
                const avg = (it.width || 0) / Math.max(1, str.length);                  // average glyph width: scales with condensed text
                if (gap > Math.max(0.3 * (avg || fs * 0.5), 0.5) && !/\s$/.test(cur.t) && !/^\s/.test(str)) cur.t += ' ';
            }
            cur.t += str;
            prev = { tr: tr, w: it.width || 0 };
        }
        if (it.hasEOL) flush();
    }
    flush();

    // Dominant body font size (by characters), ignoring the top/bottom margins
    const hist = {};
    const inBody = l => !H || (l.top > 0.12 && l.top < 0.88);
    lines.forEach(l => { if (inBody(l)) { const k = Math.round(l.fs); hist[k] = (hist[k] || 0) + l.t.length; } });
    if (!Object.keys(hist).length) lines.forEach(l => { const k = Math.round(l.fs); hist[k] = (hist[k] || 0) + l.t.length; });
    let bodyFs = 12, best = 0;
    Object.keys(hist).forEach(k => { if (hist[k] > best) { best = hist[k]; bodyFs = +k; } });
    return { lines: lines, bodyFs: bodyFs };
}

function _docIsFurniture(text, line, bodyFs, furn) {
    for (let d = -1; d <= 1; d++) if (furn.keys.has(_docFurnKey(text, line.band + d))) return true;    // learned: recurs on most pages
    return line.fs <= 0.75 * bodyFs && _DOC_FURN_KEYWORDS.test(text);                                    // small print with copyright wording
}

/**
 * Turn PDF.js text items into clean, speakable text.
 * - Repeating headers/footers (page furniture) are dropped.
 * - Lines that merely WRAP (same font size, normal line spacing, previous line not ended by punctuation)
 *   are joined with a space, so a sentence is spoken in one go with no pause at the right-hand edge.
 * - A real break (bullet, heading, paragraph gap, sentence end) becomes a pause.
 */
function _docBuildPageText(items, view, furn) {
    const BULLET = /^[•●▪■◦○·–—-]\s*/;
    const g = _docGroupLines(items, view);

    // Clean each line; drop furniture; note whether it starts with a bullet marker
    const L = [];
    g.lines.forEach(l => {
        let t = _docCleanText(l.t);
        const edge = l.top <= 0.12 || l.top >= 0.88;
        if (furn && edge && t && _docIsFurniture(t, l, g.bodyFs, furn)) return;
        const bullet = BULLET.test(t);
        t = t.replace(BULLET, '').trim();
        if (!t || /^(page\s*)?\d{1,3}(\s*(of|\/)\s*\d{1,3})?$/i.test(t)) return;        // empty / lone page numbers
        L.push({ t: t, x: l.x, y: l.y, fs: l.fs, bullet: bullet });
    });

    // Join wrapped lines; keep real breaks as pauses
    let text = '';
    for (let i = 0; i < L.length; i++) {
        if (i === 0) { text = L[0].t; continue; }
        const P = L[i - 1], C = L[i];
        const gap = P.y - C.y;                                                  // distance down the page
        const sameSize = Math.abs(C.fs - P.fs) <= Math.max(1, 0.15 * P.fs);
        const close = gap > 0 && gap <= 1.6 * Math.max(C.fs, P.fs);             // normal line spacing, not a paragraph/bullet gap
        const ended = /[.!?:;]$/.test(P.t);
        if (/[A-Za-z]-$/.test(P.t) && /^[a-z]/.test(C.t) && sameSize && close) text = text.slice(0, -1) + C.t;   // de-hyphenate
        else if (!ended && !C.bullet && sameSize && close) text += ' ' + C.t;                                      // wrapped line: same sentence
        else text += '\n' + C.t;                                                                                    // real break: pause
    }
    return text.trim();
}

/** Learn this document's furniture from a sample of pages (or load it from the offline cache). */
/** Resolves once a page is on screen and nothing else is waiting to be drawn (15 s at most). */
async function _docFirstPaint(pdf) {
    for (let i = 0; i < 100 && pdf === _docPdf; i++) {
        if (!_docQ.running && _docCanvases().some(cv => cv.dataset.done === '1')) return;
        await new Promise(r => setTimeout(r, 150));
    }
}

async function _docLearnFurniture(pdf, total, fileId) {
    const F = { keys: new Set(), list: [] };
    try {
        if (fileId) {
            const c = await getOfflineDoc('furn:' + fileId);
            if (c && c.v === 1 && c.pages === total && Array.isArray(c.keys)) {
                c.keys.forEach(k => F.keys.add(k));
                F.list = c.list || [];
                return F;
            }
        }
        await _docFirstPaint(pdf);              // let the visible page have the network and CPU first
        if (pdf !== _docPdf) return F;
        const idx = [];
        if (total <= 8) { for (let n = 1; n <= total; n++) idx.push(n); }
        else { for (let i = 0; i < 8; i++) idx.push(1 + Math.round(i * (total - 1) / 7)); }   // 8 pages spread across the document

        const counts = new Map(), example = new Map();
        const groups = [];
        for (const n of idx) {                  // one at a time, so page drawing is never crowded out
            const page = await pdf.getPage(n);
            const tc = await page.getTextContent();
            groups.push(_docGroupLines(tc.items, page.view));
        }
        for (let i = 0; i < groups.length; i++) {
            const g = groups[i];
            const seenOnPage = new Set();
            g.lines.forEach(l => {
                const t = _docCleanText(l.t);
                if ((t.match(/[A-Za-z]/g) || []).length < 8) return;                 // needs real words (never lone bullets/numbers)
                if (!(l.top <= 0.12 || l.top >= 0.88)) return;                        // only the top/bottom margins
                if (l.fs > 0.75 * g.bodyFs) return;                                   // small print only: slide titles AND running headers set in body-size type are always kept
                const k = _docFurnKey(t, l.band);
                if (seenOnPage.has(k)) return;
                seenOnPage.add(k);
                counts.set(k, (counts.get(k) || 0) + 1);
                if (!example.has(k)) example.set(k, t.replace(/\s*\d{1,3}$/, ''));
            });
        }
        const need = Math.max(3, Math.ceil(0.4 * idx.length));                       // on 40%+ of the sampled pages
        counts.forEach((c, k) => { if (c >= need) { F.keys.add(k); F.list.push(example.get(k)); } });
        if (fileId) saveDocOffline('furn:' + fileId, { v: 1, pages: total, keys: Array.from(F.keys), list: F.list });
    } catch (e) { /* learning is best-effort: on failure nothing is skipped */ }
    return F;
}

async function _docPageText(n) {
    if (_docTextCache[n] !== undefined) return _docTextCache[n];
    if (!_docPdf || n < 1 || n > _docReader.total) return '';
    const pdf = _docPdf;
    if (_docFurn.start) _docFurn.start();
    try { await _docFurn.ready; } catch (e) {}          // furniture is learned before any page is read
    if (pdf !== _docPdf) return '';
    let out = '';
    try {
        const page = await pdf.getPage(n);
        const tc = await page.getTextContent();
        out = _docBuildPageText(tc.items, page.view, _docFurn.on ? _docFurn : null);
    } catch (e) { out = ''; }
    if (pdf !== _docPdf) return '';
    _docTextCache[n] = out;
    return out;
}

function _docCanvases() {
    const c = document.getElementById('pdf-canvas-container');
    return c ? Array.prototype.slice.call(c.querySelectorAll('canvas[data-page]')) : [];
}

/** The page nearest the top of the viewer: where "Read aloud" starts from. */
function _docVisiblePage() {
    if (_docPaged && _docCanvasFor(_docCur)) return _docCur;
    const c = document.getElementById('pdf-canvas-container');
    const cvs = _docCanvases();
    if (!c || !cvs.length) return 1;
    const top = c.getBoundingClientRect().top + 40;
    for (let i = 0; i < cvs.length; i++) {
        if (cvs[i].getBoundingClientRect().bottom > top) return parseInt(cvs[i].dataset.page, 10) || (i + 1);
    }
    return parseInt(cvs[cvs.length - 1].dataset.page, 10) || cvs.length;
}

function _docReaderFocusPage(n) {
    if (_docPaged) _docShowPage(n);
    const c = document.getElementById('pdf-canvas-container');
    const cvs = _docCanvases();
    cvs.forEach(cv => { cv.style.outline = ''; });
    const t = cvs.find(cv => parseInt(cv.dataset.page, 10) === n);
    if (!t || !c) return;
    if (_docReader.active) t.style.outline = '3px solid #72efdd';
    const y = t.getBoundingClientRect().top - c.getBoundingClientRect().top + c.scrollTop - 10;
    try { c.scrollTo({ top: y, behavior: 'smooth' }); } catch (e) { c.scrollTop = y; }
}

function _docReaderSyncUi() {
    const $ = id => document.getElementById(id);
    const play = $('dr-play'), stop = $('dr-stop'), pg = $('dr-page'), spd = $('dr-speed'), st = $('dr-status');
    const rate = $('dr-rate'), rl = $('dr-rate-label');
    const r = _docReader;
    const reading = r.active && !ttsPaused;
    if (play) { play.textContent = reading ? '⏸' : '▶'; play.setAttribute('aria-label', reading ? 'Pause reading' : (ttsPaused ? 'Resume reading' : 'Read aloud')); }
    if (stop) stop.disabled = !r.active;
    if (pg) pg.textContent = 'Page ' + (r.active ? r.page : _docVisiblePage()) + ' / ' + r.total + ' ▾';
    const rateTxt = ttsRate.toFixed(2).replace(/0$/, '').replace(/\.0$/, '') + '×';
    if (spd) spd.textContent = rateTxt;
    if (rl) rl.textContent = rateTxt;
    if (rate) rate.value = ttsRate;
    if (st) st.textContent = !r.active ? '🎧 Read aloud' : (r.busy ? '⏳ Preparing...' : (ttsPaused ? '⏸ Paused' : '🔊 Reading...'));
}

function _docFillVoices() {
    const sel = document.getElementById('dr-voice');
    if (!sel) return;
    _loadVoices();
    sel.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = ''; auto.textContent = 'Automatic (best English voice)';
    sel.appendChild(auto);
    const norm = v => String(v.lang || '').replace('_', '-');
    const english = ttsVoices.filter(v => /^en/i.test(norm(v)));
    (english.length ? english : ttsVoices).forEach(v => {
        const o = document.createElement('option');
        o.value = v.voiceURI; o.textContent = v.name + ' (' + norm(v) + ')';
        sel.appendChild(o);
    });
    sel.value = ttsVoiceURI && Array.prototype.some.call(sel.options, o => o.value === ttsVoiceURI) ? ttsVoiceURI : '';
}

/** Called once the PDF is loaded: reset reader state and show the bar. */
function _docReaderInit(numPages) {
    Object.keys(_docTextCache).forEach(k => delete _docTextCache[k]);
    Object.assign(_docReader, { active: false, busy: false, internal: false, page: 1, total: numPages });
    // Learn the document's repeating headers/footers in the background (finished before the first page is read)
    _docFurn.keys = new Set(); _docFurn.list = [];
    const _pdfNow = _docPdf, _idNow = _docOpenFileId;
    const learn = () => {
        _docFurn.start = null;
        _docFurn.learning = true;
        _docFurnSyncUi();
        _docFurn.ready = _docLearnFurniture(_pdfNow, numPages, _idNow).then(F => {
            if (_pdfNow !== _docPdf) return;
            _docFurn.keys = F.keys; _docFurn.list = F.list;
            _docFurn.learning = false;
            _docFurnSyncUi();
        });
    };
    _docFurn.ready = Promise.resolve(); _docFurn.learning = false;
    // Streamed: sampling 8 pages across the book would download parts nobody is looking at yet
    if (_uvSrc && !_uvSrc.offlineOnly) { _docFurn.start = learn; _docFurnSyncUi(); }
    else learn();
    _docReader.token++;
    const bar = document.getElementById('doc-reader-bar');
    if (bar) { bar.style.display = 'block'; bar.classList.toggle('no-tts', !ttsSupported); }   // page navigation works even where read-aloud can't
    const c = document.getElementById('pdf-canvas-container');
    if (c && !_docScrollBound) {
        _docScrollBound = true;
        let raf = 0;
        c.addEventListener('scroll', function () {
            if (_docReader.active || raf) return;
            raf = requestAnimationFrame(function () { raf = 0; _docReaderSyncUi(); });
        }, { passive: true });
    }
    _docReaderSyncUi();
}

/** Reset everything doc-related when a viewer opens or closes. */
function _docResetUi() {
    const hp = document.getElementById('doc-help');
    if (hp) { hp.classList.remove('dh-hover'); hp.style.display = 'none'; }
    const vw = document.getElementById('smart-doc-viewer');
    if (vw) { vw.classList.remove('dv-focus'); const bx = vw.querySelector('.dv-box'); if (bx) bx.classList.remove('ui-on'); }
    if (_docAbort) { try { _docAbort.abort(); } catch (e) {} _docAbort = null; }
    _docProgressStop();
    if (_docReader.active) docReaderStop();
    _docReader.token++;
    _docReader.total = 0;
    ttsOnFinish = null;
    const bar = document.getElementById('doc-reader-bar');
    if (bar) bar.style.display = 'none';
    docJumpClose();
    _docFurn.keys = new Set(); _docFurn.list = []; _docFurn.learning = false; _docFurn.start = null; _docFurn.ready = Promise.resolve();
    _docFurnSyncUi();
    const set = document.getElementById('doc-reader-settings');
    if (set) set.style.display = 'none';
    if (_docPdf) { try { _docPdf.destroy(); } catch (e) {} _docPdf = null; }
    _vidRelease();   // stop a playing video and free its memory
}

/** Engine callback (see stopReading): something else stopped the speech, so the document reader is no longer "reading". */
function _docReaderOnStop() {
    if (_docReader.internal || !_docReader.active) return;
    _docReader.token++;
    _docReader.active = false;
    _docReader.busy = false;
    _docCanvases().forEach(cv => { cv.style.outline = ''; });
    _docReaderSyncUi();
}

async function _docReaderPlayFrom(startPage) {
    if (!_docPdf) return;
    const token = ++_docReader.token;
    _docReader.active = true;
    _docReader.busy = true;
    _docReader.page = startPage;
    _docReaderSyncUi();

    // Find the first page from here that actually has text (scanned pages have none)
    let p = startPage, text = '';
    while (p <= _docReader.total) {
        text = await _docPageText(p);
        if (token !== _docReader.token) return;      // stopped / jumped while extracting
        if (text) break;
        p++;
    }
    _docReader.busy = false;
    if (!text) {
        showAppNotification("🔇 No readable text found. This PDF looks like scanned images.", "warning", 3500);
        _docReader.active = false;
        _docReaderSyncUi();
        return;
    }

    _docReader.page = p;
    _docReaderFocusPage(p);
    _docReaderSyncUi();

    _docReader.internal = true;                       // readText() calls stopReading() first: don't treat that as a user stop
    try { readText('Page ' + p + '. ' + text, { force: true }); }
    finally { _docReader.internal = false; }

    // Move on to the next page when this one finishes
    ttsOnFinish = function () {
        if (token !== _docReader.token) return;
        if (p < _docReader.total) {
            _docReaderPlayFrom(p + 1);
        } else {
            _docReader.active = false;
            _docCanvases().forEach(cv => { cv.style.outline = ''; });
            _docReaderSyncUi();
            showAppNotification("✅ Finished reading the document.", "info", 2500);
        }
    };
    _docPageText(p + 1);                              // prefetch the next page's text so there is no gap
}

function docReaderToggle() {
    if (!ttsSupported) {
        showAppNotification("🔇 This browser can't read aloud. Try Chrome or Safari.", "warning", 3500);
        return;
    }
    if (!_docPdf) return;
    if (!_docReader.active) {
        // Speak a silent utterance inside the tap: unlocks audio on iPhones before the async text extraction
        try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; window.speechSynthesis.speak(u); } catch (e) {}
        _docReaderPlayFrom(_docVisiblePage());
        logAnalyticsEvent('doc_tts_start', 'Document voice reader');
        return;
    }
    if (_docReader.busy) return;
    if (ttsPaused || ttsSpeaking) { toggleReadPause(); _docReaderSyncUi(); }
}

function docReaderStop() {
    if (!_docReader.active) return;
    stopReading();            // engine calls _docReaderOnStop → resets the reader state and UI
}

function docReaderStep(delta) {
    if (!_docPdf) return;
    const cur = _docReader.active ? _docReader.page : _docVisiblePage();
    const t = Math.min(_docReader.total, Math.max(1, cur + delta));
    if (_docReader.active) { _docReaderPlayFrom(t); }     // jump the reading to that page
    else { _docReaderFocusPage(t); setTimeout(_docReaderSyncUi, 350); }
}

function docReaderCycleSpeed() {
    let next = _DOC_RATES.find(r => r > ttsRate + 0.01);
    if (next === undefined) next = _DOC_RATES[0];
    setTtsRate(next);
    _docReaderSyncUi();
}

/** Show "🧹 Skipping headers & footers (n)" when furniture was found; the settings panel lists what is skipped. */
function _docFurnSyncUi() {
    const row = document.getElementById('dr-furn-row');
    const btn = document.getElementById('dr-furn');
    const list = document.getElementById('dr-furn-list');
    const n = _docFurn.list.length;
    if (row) row.style.display = (n || _docFurn.learning) ? 'block' : 'none';
    if (btn) {
        btn.textContent = _docFurn.learning ? '🧹 Learning headers & footers…'
                        : _docFurn.on ? '🧹 Skipping headers & footers (' + n + ')'
                        : '📄 Reading headers & footers (skip: off)';
        btn.classList.toggle('off', !_docFurn.on && !_docFurn.learning);
    }
    if (list) {
        list.innerHTML = '';
        if (n) {
            const h = document.createElement('div');
            h.style.cssText = 'color:#a0a8b4;font-size:.75em;margin-top:8px;';
            h.textContent = 'Repeated on every page:';
            list.appendChild(h);
            _docFurn.list.forEach(t => {
                const d = document.createElement('div');
                d.style.cssText = 'color:#7d8797;font-size:.7em;margin-top:3px;';
                d.textContent = t.length > 90 ? t.slice(0, 90) + '…' : t;
                list.appendChild(d);
            });
        }
    }
}

function docReaderToggleFurniture() {
    _docFurn.on = !_docFurn.on;
    try { localStorage.setItem('kaeri_doc_skip_furniture', _docFurn.on ? '1' : '0'); } catch (e) {}
    Object.keys(_docTextCache).forEach(k => delete _docTextCache[k]);   // re-extract pages with the new setting
    _docFurnSyncUi();
    showAppNotification(_docFurn.on ? "🧹 Skipping repeated headers & footers." : "📄 Reading everything, including headers & footers.", "info", 2200);
    if (_docReader.active) _docReaderPlayFrom(_docReader.page);
}

function docReaderToggleSettings() {
    const set = document.getElementById('doc-reader-settings');
    if (!set) return;
    const open = set.style.display === 'none';
    set.style.display = open ? 'block' : 'none';
    if (open) { _docFillVoices(); _docReaderSyncUi(); }
}


// ============================================================
// === DOCUMENT VIEWER: lazy page rendering, jump-to-page, rotation + full screen ===
// ============================================================
const _docQ = { list: [], running: false };
let _docLastPage = 1;            // page nearest the top of the viewer (kept fresh by the scroll handler)
let _docJump = null;             // { page, until }: a jump in progress, re-aligned while pages above it settle
const _DOC_KEEP = 16;            // rendered pages kept in memory; the farthest are blanked (placeholders stay)
const _DOC_MAX_PIXELS = 4500000; // cap per page canvas so big pages can't exhaust phone memory

function _docCanvasFor(n) {
    const c = document.getElementById('pdf-canvas-container');
    return c ? c.querySelector('canvas[data-page="' + n + '"]') : null;
}

/** Sharpness for the CURRENT width: portrait and landscape both get crisp text. */
function _docScaleFor(w, h) {
    const c = document.getElementById('pdf-canvas-container');
    let avail = 360;
    if (c && c.clientWidth > 0) {
        const cs = getComputedStyle(c);
        avail = c.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    }
    const landscapeFull = window.matchMedia && window.matchMedia('(orientation:landscape) and (max-height:520px)').matches;
    const disp = (landscapeFull ? avail : Math.min(avail, 980)) * _docZoom;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let s = Math.max(1.5, (disp * dpr) / w);
    if (w * h * s * s > _DOC_MAX_PIXELS) s = Math.sqrt(_DOC_MAX_PIXELS / (w * h));
    return Math.max(s, 0.8);
}

// ---------- Zoom ----------
const _DOC_ZOOMS = [0.75, 1, 1.25, 1.5, 2];
let _docZoom = 1;
function _docApplyZoom() {
    const c = document.getElementById('pdf-canvas-container');
    if (!c) return;
    const z = _docZoom;
    c.style.overflowX = z > 1 ? 'auto' : '';
    _docCanvases().forEach(cv => {
        cv.style.width = z === 1 ? '' : (z * 100) + '%';
        cv.style.maxWidth = z === 1 ? '' : 'none';
        cv.style.alignSelf = z > 1 ? 'flex-start' : '';      // so the left edge stays reachable
    });
    const label = document.getElementById('dr-zoom');
    if (label) label.textContent = Math.round(z * 100) + '%';
}
function docZoom(step) {
    if (!_docPdf) return;
    const next = step > 0 ? _DOC_ZOOMS.find(v => v > _docZoom + 0.001) : _DOC_ZOOMS.slice().reverse().find(v => v < _docZoom - 0.001);
    if (next === undefined) return;
    const page = _docVisiblePage();
    _docZoom = next;
    _docApplyZoom();
    _docCanvases().forEach(cv => { if (cv.dataset.done === '1') cv.dataset.stale = '1'; });
    _docLastPage = page;
    _docScrollToPage(page, false);
    _docPump();
}
document.addEventListener('keydown', function (e) {
    if (!_docViewerOpen() || e.ctrlKey || e.metaKey || e.altKey || (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName))) return;
    if (e.key === '+' || e.key === '=') docZoom(1); else if (e.key === '-') docZoom(-1);
});

// ---------- Drawn-page cache: a page drawn once is repainted from a saved picture ----------
const _DOC_IMG_MEM = 60;          // page pictures kept in RAM (compressed, so small)
const _docImgMem = new Map();
let _docTask = null;              // { page, task }: the PDF.js render now running

/** Key sits under /__kdoc__/<id>/ so the existing delete/clear functions remove the pictures too. */
function _docImgKey(n) {
    if (!_docOpenFileId || !_docPdf) return null;
    const src = (_uvSrc && String(_uvSrc.id) === String(_docOpenFileId)) ? _uvSrc : null;
    const ver = src ? (src.variant || 'raw') + '-' + src.total : 'n' + _docPdf.numPages;   // a changed file gets new keys
    return _uvKey(_docOpenFileId, 'pg-' + ver, n);
}
function _docImgRemember(url, v) {
    _docImgMem.delete(url); _docImgMem.set(url, v);
    while (_docImgMem.size > _DOC_IMG_MEM) _docImgMem.delete(_docImgMem.keys().next().value);
}
async function _docImgLoad(key, minScale) {
    if (!key) return null;
    try {
        let v = _docImgMem.get(key.url);
        if (!v && 'caches' in window) {
            const hit = await (await caches.open(UV_CACHE)).match(key);
            if (hit) v = { blob: await hit.blob(), scale: parseFloat(hit.headers.get('X-Scale')) || 0 };
        }
        if (!v || v.scale < minScale) return null;
        _docImgRemember(key.url, v);
        return { bmp: await createImageBitmap(v.blob), scale: v.scale };
    } catch (e) { return null; }
}
/** toBlob copies the pixels at once and compresses in the background, so it does not delay the next page. */
function _docImgSave(key, cv, scale) {
    if (!key) return;
    cv.toBlob(async function (blob) {
        if (!blob) return;
        _docImgRemember(key.url, { blob: blob, scale: scale });
        try {
            if ('caches' in window) await (await caches.open(UV_CACHE)).put(key, new Response(blob, { headers: { 'Content-Type': blob.type, 'X-Scale': String(scale) } }));
        } catch (e) {}   // storage full: the RAM copy still works
    }, 'image/webp', 0.9);
}

async function _docRenderPage(n) {
    const pdf = _docPdf, id = _docRenderId;
    const cv = _docCanvasFor(n);
    if (!pdf || !cv) return;
    const gone = () => id !== _docRenderId || pdf !== _docPdf;
    const finish = scale => {
        cv.dataset.done = '1'; cv.dataset.scale = scale; cv.dataset.stale = '';
        _docEvict();
        // pages above a jump target settling can nudge it: re-align while the jump is fresh
        if (_docJump && Date.now() < _docJump.until && n <= _docJump.page) _docScrollToPage(_docJump.page, false);
    };
    try {
        // Page size is remembered on the canvas, so a repaint needs no PDF.js work at all
        let page = null, w = +cv.dataset.w, h = +cv.dataset.h;
        if (!w) {
            page = await pdf.getPage(n);
            if (gone()) return;
            const v = page.getViewport({ scale: 1 });
            w = cv.dataset.w = v.width; h = cv.dataset.h = v.height;
        }
        const scale = _docScaleFor(w, h);
        if (cv.dataset.done === '1' && parseFloat(cv.dataset.scale) >= scale * 0.9) { cv.dataset.stale = ''; return; }

        const key = _docImgKey(n);
        const img = await _docImgLoad(key, scale * 0.9);
        if (gone()) return;
        if (img) {
            cv.width = img.bmp.width; cv.height = img.bmp.height;
            cv.style.aspectRatio = w + ' / ' + h;
            cv.getContext('2d').drawImage(img.bmp, 0, 0);
            img.bmp.close();
            finish(img.scale);
            return;
        }

        if (!page) page = await pdf.getPage(n);
        if (gone()) return;
        const vp = page.getViewport({ scale: scale });
        cv.width = Math.floor(vp.width);
        cv.height = Math.floor(vp.height);
        cv.style.aspectRatio = w + ' / ' + h;
        cv.dataset.done = '';
        const task = page.render({ canvasContext: cv.getContext('2d'), viewport: vp });
        _docTask = { page: n, task: task };
        await task.promise;
        if (gone()) return;
        page.cleanup();                          // free decoded images; the canvas keeps the drawing
        _docImgSave(key, cv, scale);
        finish(scale);
    } catch (e) { /* cancelled, viewer closed or page failed: leave the placeholder */ }
}

function _docEvict() {
    const done = _docCanvases().filter(cv => cv.dataset.done === '1');
    if (done.length <= _DOC_KEEP) return;
    done.sort((a, b) => Math.abs((+b.dataset.page) - _docLastPage) - Math.abs((+a.dataset.page) - _docLastPage));
    done.slice(0, done.length - _DOC_KEEP).forEach(cv => { cv.width = 1; cv.height = 1; cv.dataset.done = ''; });
}

async function _docRunQueue() {
    if (_docQ.running) return;
    _docQ.running = true;
    try {
        while (_docQ.list.length && _docPdf) {
            _docQ.list.sort((a, b) => Math.abs(a - _docLastPage) - Math.abs(b - _docLastPage));
            await _docRenderPage(_docQ.list.shift());
        }
    } finally { _docQ.running = false; }
}

function _docQueue(n) {
    if (_docQ.list.indexOf(n) === -1) _docQ.list.push(n);
    _docRunQueue();
}

/** Queue every page within ~1.5 screens of the viewport that is not drawn yet (or is drawn too small). */
function _docPump() {
    const c = document.getElementById('pdf-canvas-container');
    if (!c || !_docPdf) return;
    const cvs = _docCanvases();
    if (!cvs.length) return;
    if (_docPaged) {      // one page on screen: draw it first, then its neighbours
        [_docCur, _docCur + 1, _docCur - 1].forEach(function (p) {
            const cv = _docCanvasFor(p);
            if (cv && (cv.dataset.done !== '1' || cv.dataset.stale === '1')) _docQueue(p);
        });
        return;
    }
    const cr = c.getBoundingClientRect();
    if (cr.height <= 0) return;
    // Scrolled far past the page being drawn: stop it so the page on screen starts now
    if (_docTask && Math.abs(_docTask.page - _docLastPage) > 3) { _docTask.task.cancel(); _docTask = null; }
    const margin = cr.height * 1.5;
    let found = 0;
    for (let i = Math.max(0, _docLastPage - 1 - 8); i < cvs.length; i++) {
        const r = cvs[i].getBoundingClientRect();
        if (r.top > cr.bottom + margin) break;
        if (r.bottom < cr.top - margin) continue;
        if (cvs[i].dataset.done !== '1' || cvs[i].dataset.stale === '1') { _docQueue(parseInt(cvs[i].dataset.page, 10)); if (++found >= 12) break; }
    }
}

function _docScrollToPage(n, smooth) {
    if (_docPaged) { _docShowPage(n); return; }
    const c = document.getElementById('pdf-canvas-container');
    const t = _docCanvasFor(n);
    if (!c || !t) return;
    const y = t.getBoundingClientRect().top - c.getBoundingClientRect().top + c.scrollTop - 8;
    try { c.scrollTo({ top: y, behavior: smooth ? 'smooth' : 'auto' }); } catch (e) { c.scrollTop = y; }
}

// ---------- Jump to page ----------
function _docJumpBuild() {
    const total = _docReader.total || 0;
    const list = document.getElementById('dj-list');
    const inp = document.getElementById('dj-input');
    const rng = document.getElementById('dj-range');
    const of = document.getElementById('dj-of');
    if (!list || !total) return;
    if (list.dataset.doc !== String(_docRenderId)) {
        let h = '';
        for (let i = 1; i <= total; i++) h += '<button type="button" data-n="' + i + '">' + '<canvas width="1" height="1"></canvas><span>' + i + '</span></button>';
        list.innerHTML = h;
        list.dataset.doc = String(_docRenderId);
        _docThumbs(list);
    }
    if (inp) { inp.max = total; inp.placeholder = '1-' + total; }
    if (rng) { rng.max = total; }
    if (of) of.textContent = '/ ' + total;
}

let _docThumbIo = null;
/** Draw previews only for the buttons on screen, one at a time; old ones are freed so long books stay light. */
const _DOC_THUMB_KEEP = 60;
function _docThumbs(list) {
    if (_docThumbIo) _docThumbIo.disconnect();
    if (!('IntersectionObserver' in window)) return;
    const id = _docRenderId, wanted = new Set(), drawn = [];
    let busy = false;
    async function draw(b) {
        const cv = b.querySelector('canvas'), n = +b.dataset.n;
        const img = await _docImgLoad(_docImgKey(n), 0);
        if (img) {
            cv.width = 240; cv.height = Math.round(240 * img.bmp.height / img.bmp.width);
            cv.getContext('2d').drawImage(img.bmp, 0, 0, cv.width, cv.height);
            img.bmp.close();
        } else {
            const page = await _docPdf.getPage(n);
            const vp = page.getViewport({ scale: 240 / page.getViewport({ scale: 1 }).width });
            cv.width = 240; cv.height = Math.round(vp.height);
            await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
        }
        b.dataset.drawn = '1';
        drawn.push(b);
        while (drawn.length > _DOC_THUMB_KEEP) {
            const i = drawn.findIndex(x => !wanted.has(x));
            if (i < 0) break;
            const old = drawn.splice(i, 1)[0], c = old.querySelector('canvas');
            c.width = 1; c.height = 1; old.dataset.drawn = '';
        }
    }
    async function run() {
        if (busy) return;
        busy = true;
        for (;;) {
            if (id !== _docRenderId || !_docPdf) break;
            const next = Array.from(wanted).find(b => !b.dataset.drawn && !b.dataset.failed && b.offsetParent);
            if (!next) break;
            try { await draw(next); } catch (e) { next.dataset.failed = '1'; }
        }
        busy = false;
    }
    _docThumbIo = new IntersectionObserver(function (entries) {
        entries.forEach(e => {
            if (e.isIntersecting) { e.target.dataset.failed = ''; wanted.add(e.target); }   // retried when seen again
            else wanted.delete(e.target);                                                    // scrolled past: don't download it
        });
        run();
    }, { root: list, rootMargin: '60px' });
    list.querySelectorAll('button').forEach(b => _docThumbIo.observe(b));
}

function _docJumpMark() {
    const list = document.getElementById('dj-list');
    if (!list) return;
    const cur = _docReader.active ? _docReader.page : _docVisiblePage();
    const old = list.querySelector('button.cur');
    if (old) old.classList.remove('cur');
    const b = list.querySelector('button[data-n="' + cur + '"]');
    if (b) {
        b.classList.add('cur');
        list.scrollTop = Math.max(0, b.offsetTop - list.offsetTop - list.clientHeight / 2 + b.offsetHeight / 2);
    }
    const inp = document.getElementById('dj-input');
    const rng = document.getElementById('dj-range');
    if (inp) inp.value = cur;
    if (rng) rng.value = cur;
}

function docJumpToggle() {
    const p = document.getElementById('doc-jump');
    if (!p || !_docReader.total) return;
    if (p.style.display === 'flex') { docJumpClose(); return; }
    _docJumpBuild();
    p.style.display = 'flex';
    _docJumpMark();
    const inp = document.getElementById('dj-input');
    if (inp) { try { inp.select(); } catch (e) {} }   // select, not focus-by-force: tapping the list works without opening the keyboard first
}

function docJumpClose() {
    const p = document.getElementById('doc-jump');
    if (p) p.style.display = 'none';
}

/** Go to page n (1-based). Returns false when n is not a valid page. */
function docJumpTo(n) {
    const total = _docReader.total || 0;
    n = parseInt(n, 10);
    if (!total || !isFinite(n)) return false;
    if (n < 1 || n > total) {
        showAppNotification('⚠️ This document has pages 1 to ' + total + '.', 'warning', 2200);
        return false;
    }
    _docLastPage = n;
    _docJump = { page: n, until: Date.now() + 4000 };
    if (_docReader.active) {
        _docReaderPlayFrom(n);            // reading follows you to the new page (and scrolls there)
    } else {
        _docScrollToPage(n, false);
    }
    _docQueue(n);
    _docPump();
    docJumpClose();
    setTimeout(function () { _docReaderSyncUi(); }, 120);
    return true;
}

function docJumpSubmit() {
    const inp = document.getElementById('dj-input');
    if (!inp) return;
    if (inp.value === '') { return; }
    const ok = docJumpTo(inp.value);
    if (!ok) _docJumpMark();   // bad number: put the current page back
}

function _docBindJumpInputs() {
    const inp = document.getElementById('dj-input');
    const rng = document.getElementById('dj-range');
    const list = document.getElementById('dj-list');
    if (inp && !inp._kb) {
        inp._kb = true;
        inp.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); docJumpSubmit(); }
            else if (e.key === 'Escape') { e.stopPropagation(); docJumpClose(); }   // close the panel, not the whole viewer
        });
        inp.addEventListener('input', function () {
            const v = parseInt(inp.value, 10), t = _docReader.total || 0;
            if (rng && v >= 1 && v <= t) rng.value = v;
        });
    }
    if (rng && !rng._kb) {
        rng._kb = true;
        rng.addEventListener('input', function () { if (inp) inp.value = rng.value; });
        rng.addEventListener('change', function () { docJumpTo(rng.value); });
    }
    if (list && !list._kb) {
        list._kb = true;
        list.addEventListener('click', function (e) {
            const b = e.target.closest ? e.target.closest('button[data-n]') : null;
            if (b) docJumpTo(b.dataset.n);
        });
    }
}

// ---------- Scroll / rotation / full screen ----------
let _docRzTimer = 0, _docRzAnchor = 0;

function _docBindViewerEvents() {
    const c = document.getElementById('pdf-canvas-container');
    const viewer = document.getElementById('smart-doc-viewer');
    if (viewer) viewer.classList.add('dv-focus');      // tap-to-focus applies to PDF pages only
    _docBindImmersive();
    if (c) _docApplyLayout(0);          // 0 = just opened: draw nothing until the saved page is known
    if (!c || c._kvBound) return;
    c._kvBound = true;
    try { c.focus({ preventScroll: true }); } catch (e) {}   // so the arrow / PgUp / PgDn / Space keys scroll the document
    let raf = 0;
    c.addEventListener('scroll', function () {
        if (raf) return;
        raf = requestAnimationFrame(function () {
            raf = 0;
            if (!_docRzAnchor && _docPdf) {
                _docLastPage = _docVisiblePage();
                if (_docOpenFileId) try { localStorage.setItem('kaeri_doc_page_' + _docOpenFileId, _docLastPage); } catch (e) {}
            }
            _docPump();
            if (document.getElementById('doc-jump') && document.getElementById('doc-jump').style.display === 'flex') _docJumpMark();
        });
    }, { passive: true });
    // the reader touching the page ends any jump re-alignment
    ['touchstart', 'wheel', 'mousedown'].forEach(function (ev) {
        c.addEventListener(ev, function () { _docJump = null; }, { passive: true });
    });
}

// ---------- Landscape immersive mode: controls appear on tap, hide by themselves ----------
const _DOC_LANDSCAPE_MQ = '(orientation:landscape) and (max-height:520px)';
let _docUiTimer = 0, _docFsTried = false;

function _docIsLandscapeFull() { return !!(window.matchMedia && window.matchMedia(_DOC_LANDSCAPE_MQ).matches); }
// true only when the document viewer ITSELF is the full-screen element (not e.g. a video player inside it)
function _docViewerIsFs() {
    const v = document.getElementById('smart-doc-viewer');
    const fe = document.fullscreenElement || document.webkitFullscreenElement;
    return !!(v && fe && fe === v);
}
function _docIsImmersive() { const v = document.getElementById('smart-doc-viewer');
    return _docIsLandscapeFull() || _docViewerIsFs() || !!(v && v.classList.contains('dv-focus')); }

function _docUiShow(on) {
    const box = document.querySelector('#smart-doc-viewer .dv-box');
    if (!box) return;
    box.classList.toggle('ui-on', !!on);
    clearTimeout(_docUiTimer);
    if (!on) return;
    const tick = function () {
        const jp = document.getElementById('doc-jump');
        const st = document.getElementById('doc-reader-settings');
        const busy = (jp && jp.style.display === 'flex') || (st && st.style.display === 'block') ||
                     (document.activeElement && document.activeElement.id === 'dj-input') ||
                     (document.getElementById('doc-help') || {style:{}}).style.display === 'flex' ||
                     (_docReader.active && !ttsPaused);      // keep playback controls while reading aloud
        if (busy) { _docUiTimer = setTimeout(tick, 3000); return; }   // never hide while the page picker / settings are in use
        box.classList.remove('ui-on');
    };
    _docUiTimer = setTimeout(tick, 3000);
}

function _docBindImmersive() {
    const c = document.getElementById('pdf-canvas-container');
    const bar = document.getElementById('doc-reader-bar');
    const head = document.querySelector('#smart-doc-viewer .dv-head');
    if (c && !c._kvTap) {
        c._kvTap = true;
        // click only fires for a real tap (not a scroll drag)
        c.addEventListener('click', function () {
            if (!_docIsImmersive()) return;
            const box = document.querySelector('#smart-doc-viewer .dv-box');
            _docUiShow(!(box && box.classList.contains('ui-on')));
            if (_docIsLandscapeFull() && !_docFsTried && !_docIsFullscreen()) {      // first tap = a real gesture: hide the browser's own bars too
                _docFsTried = true;
                try { const v = document.getElementById('smart-doc-viewer'); const rq = v.requestFullscreen || v.webkitRequestFullscreen; if (rq) { const p = rq.call(v); if (p && p.catch) p.catch(function () {}); } } catch (e) {}
            }
        });
    }
    // using a control keeps the overlay alive
    [bar, head].forEach(function (el) {
        if (el && !el._kvKeep) {
            el._kvKeep = true;
            ['click', 'touchstart', 'input', 'mousemove'].forEach(function (ev) {
                el.addEventListener(ev, function () {
                    const box = document.querySelector('#smart-doc-viewer .dv-box');
                    if (box && box.classList.contains('ui-on')) _docUiShow(true);
                }, { passive: true });
            });
        }
    });
    const _vw = document.getElementById('smart-doc-viewer');
    if (_vw && !_vw._kvEdge) {
        _vw._kvEdge = true;
        _vw.addEventListener('mousemove', function (e) {
            if (!_docIsImmersive()) return;
            const box = document.querySelector('#smart-doc-viewer .dv-box');
            if (!box || box.classList.contains('ui-on')) return;
            if (e.clientY < 70 || e.clientY > window.innerHeight - 90) _docUiShow(true);
        }, { passive: true });
    }
    if (window.matchMedia && !window._kvMqBound) {
        window._kvMqBound = true;
        const mq = window.matchMedia(_DOC_LANDSCAPE_MQ);
        const onChange = function () {
            const v = document.getElementById('smart-doc-viewer');
            if (!v || !v.style.display || v.style.display === 'none') return;
            if (mq.matches) _docUiShow(true);   // rotated to landscape: show controls briefly, then the page takes over
        };
        if (mq.addEventListener) mq.addEventListener('change', onChange); else if (mq.addListener) mq.addListener(onChange);
    }
    if (_docIsImmersive()) _docUiShow(true);
}

function _docOnResize() {
    const v = document.getElementById('smart-doc-viewer');
    if (!v || !v.style.display || v.style.display === 'none' || !_docPdf) return;
    if (!_docRzAnchor) _docRzAnchor = _docReader.active ? _docReader.page : _docLastPage;   // remember where the reader was BEFORE the layout changed
    clearTimeout(_docRzTimer);
    _docRzTimer = setTimeout(function () {
        const n = _docRzAnchor || 1;
        _docRzAnchor = 0;
        _docCanvases().forEach(function (cv) { if (cv.dataset.done === '1') cv.dataset.stale = '1'; });   // redraw at the new width's sharpness
        _docScrollToPage(n, false);
        _docLastPage = n;
        _docJump = { page: n, until: Date.now() + 1500 };
        _docQueue(n);
        _docPump();
        _docReaderSyncUi();
    }, 250);
}
window.addEventListener('resize', _docOnResize);
window.addEventListener('orientationchange', _docOnResize);

// ---------- PC keyboard shortcuts (while a document is open) ----------
function docHelpToggle() {
    const h = document.getElementById('doc-help');
    if (!h) return;
    if (h.classList.contains('dh-hover')) { h.classList.remove('dh-hover'); return; }   // clicking a hover preview keeps it open
    const open = h.style.display === 'flex';
    h.style.display = open ? 'none' : 'flex';
    if (open) { const c = document.getElementById('pdf-canvas-container'); try { c && c.focus({ preventScroll: true }); } catch (e) {} }
}

function docZoomReset() {
    if (!_docPdf || _docZoom === 1) return;
    const page = _docVisiblePage();
    _docZoom = 1;
    _docApplyZoom();
    _docCanvases().forEach(cv => { if (cv.dataset.done === '1') cv.dataset.stale = '1'; });
    _docScrollToPage(page, false);
    _docPump();
}

// Hovering the keyboard button previews the guide; it closes when the mouse leaves both
function _docBindHelpHover() {
    const b = document.getElementById('dv-help');
    const h = document.getElementById('doc-help');
    if (!b || !h || b._kvHover) return;
    b._kvHover = true;
    const card = h.querySelector('.dh-card');
    let t = 0;
    const show = function () {
        clearTimeout(t);
        if (!_docPdf || h.style.display === 'flex') return;
        h.classList.add('dh-hover');
        h.style.display = 'flex';
    };
    const hide = function () {
        clearTimeout(t);
        t = setTimeout(function () {
            if (!h.classList.contains('dh-hover')) return;
            h.classList.remove('dh-hover');
            h.style.display = 'none';
        }, 350);
    };
    b.addEventListener('mouseenter', show);
    b.addEventListener('mouseleave', hide);
    card.addEventListener('mouseenter', function () { clearTimeout(t); });
    card.addEventListener('mouseleave', hide);
}

function docReaderSpeedStep(dir) {
    let i = 0, best = 99;
    _DOC_RATES.forEach(function (r, k) { const d = Math.abs(r - ttsRate); if (d < best) { best = d; i = k; } });
    i = Math.min(_DOC_RATES.length - 1, Math.max(0, i + dir));
    setTtsRate(_DOC_RATES[i]);
    _docReaderSyncUi();
}

window.addEventListener('keydown', function (e) {
    if (!_docViewerOpen()) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;   // never hijack browser shortcuts
    const help = document.getElementById('doc-help');
    const jump = document.getElementById('doc-jump');
    const stop = function () { e.preventDefault(); e.stopPropagation(); };

    if (e.key === 'Escape') {                                          // innermost layer first
        if (help && help.style.display === 'flex') { stop(); docHelpToggle(); }
        else if (jump && jump.style.display === 'flex') { stop(); docJumpClose(); }
        return;                                                        // otherwise the normal Esc closes the viewer
    }
    if (_isTypingTarget(e.target)) return;                             // typing a page number: keys belong to the box
    if (!_docPdf) { if (e.key === '?' ) { stop(); docHelpToggle(); } return; }
    if (help && help.style.display === 'flex') { if (e.key === '?' || e.key === 'h' || e.key === 'H') { stop(); docHelpToggle(); } return; }

    const total = _docReader.total || 1;
    const cur = _docReader.active ? _docReader.page : _docVisiblePage();
    switch (e.key) {
        case 'ArrowRight': case 'n': case 'N': stop(); docReaderStep(1); break;
        case 'ArrowLeft':  case 'p': case 'P': stop(); docReaderStep(-1); break;
        case 'Home': stop(); docJumpTo(1); break;
        case 'End':  stop(); docJumpTo(total); break;
        case 'g': case 'G': case '/': {
            stop();
            if (jump && jump.style.display !== 'flex') docJumpToggle();
            const inp = document.getElementById('dj-input');
            if (inp) { inp.focus(); try { inp.select(); } catch (er) {} }
            break;
        }
        case 'k': case 'K': stop(); docReaderToggle(); break;
        case 's': case 'S': stop(); docReaderStop(); break;
        case '+': case '=': stop(); docReaderSpeedStep(1); break;
        case '-': case '_': stop(); docReaderSpeedStep(-1); break;
        case 'f': case 'F': stop(); docToggleFullscreen(); break;
        case 'v': case 'V': stop(); docToggleLayout(); break;
        case 'z': case 'Z': stop(); docZoom(1); break;
        case 'x': case 'X': stop(); docZoom(-1); break;
        case '0': stop(); docZoomReset(); break;
        case '?': case 'h': case 'H': stop(); docHelpToggle(); break;
        default: break;   // arrows up/down, PgUp/PgDn, Space: native scrolling of the focused document
    }
}, true);

// ---------- Print protection (while a document is open) ----------
function _docViewerOpen() {
    const v = document.getElementById('smart-doc-viewer');
    return !!(v && v.style.display && v.style.display !== 'none');
}
// Ctrl/Cmd+P (and the browser menu, via beforeprint) must never produce the document
window.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'p' || e.key === 'P') && _docViewerOpen()) {
        e.preventDefault(); e.stopPropagation();
        showAppNotification('🔒 Printing is disabled for protected documents.', 'warning', 2500);
    }
}, true);
window.addEventListener('beforeprint', function () {
    if (_docViewerOpen()) document.body.classList.add('kv-doc-open');   // belt and braces: the print CSS keys off this class
});
document.addEventListener('contextmenu', function (e) {
    if (_docViewerOpen() && e.target && e.target.closest && e.target.closest('#pdf-canvas-container')) e.preventDefault();
});
document.addEventListener('dragstart', function (e) {
    if (_docViewerOpen() && e.target && e.target.closest && e.target.closest('#pdf-canvas-container')) e.preventDefault();
});

function _docIsFullscreen() { return !!(document.fullscreenElement || document.webkitFullscreenElement); }

function docToggleFullscreen() {
    const v = document.getElementById('smart-doc-viewer');
    if (!v) return;
    try {
        if (_docIsFullscreen()) {
            (document.exitFullscreen || document.webkitExitFullscreen).call(document);
        } else {
            const req = v.requestFullscreen || v.webkitRequestFullscreen;
            if (req) req.call(v);
        }
    } catch (e) {}
}

function _docExitFullscreen() {
    try { if (_docIsFullscreen()) (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch (e) {}
}

['fullscreenchange', 'webkitfullscreenchange'].forEach(function (ev) {
    document.addEventListener(ev, function () {
        const b = document.getElementById('dv-fs');
        const v = document.getElementById('smart-doc-viewer');
        const fs = _docViewerIsFs();
        if (b) b.innerHTML = fs ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="display:block" aria-hidden="true"><path d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5"/></svg>' : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="display:block" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>';
        if (v) v.classList.toggle('dv-fs', fs);
        if (fs && !_docIsLandscapeFull()) { _docUiShow(true); }   // desktop/tablet: show the controls for a moment, then the page takes over (phones in landscape keep their own tap behaviour)
        else if (!_docIsLandscapeFull()) { _docUiShow(false); }   // back to the normal framed viewer
    });
});

// ---------- Reading layout: continuous scroll (default) or one page at a time ----------
var _docPaged = false, _docCur = 1;

function _docShowPage(n) {
    const c = document.getElementById('pdf-canvas-container');
    const t = _docCanvasFor(n);
    if (!c || !t) return;
    const changed = !t.classList.contains('kv-cur');
    _docCanvases().forEach(function (cv) { cv.classList.toggle('kv-cur', cv === t); });
    _docCur = _docLastPage = n;
    if (changed) { c.scrollTop = 0; c.scrollLeft = 0; }
    if (_docOpenFileId) try { localStorage.setItem('kaeri_doc_page_' + _docOpenFileId, n); } catch (e) {}
    _docPump();
    _docReaderSyncUi();
}

function _docApplyLayout(page) {
    const c = document.getElementById('pdf-canvas-container');
    const b = document.getElementById('dv-layout');
    if (!c) return;
    c.classList.toggle('kv-paged', _docPaged);
    if (b) {
        b.textContent = _docPaged ? '↕ Scroll' : '⇆ Pages';
        b.setAttribute('aria-label', _docPaged ? 'Switch to continuous scroll' : 'Switch to page by page');
    }
    if (!page) {
        _docCur = 1;
        const first = _docCanvasFor(1);
        if (_docPaged && first) first.classList.add('kv-cur');
    } else if (_docPaged) _docShowPage(page); else { _docScrollToPage(page, false); _docPump(); }
    _docBindSwipe(c);
    _docBindPinch(c);
    _docBindHelpHover();
}

// Pinch to any level from 75% to 300%, keeping the spot between the fingers in place
function _docBindPinch(c) {
    if (c._kvPinch) return;
    c._kvPinch = true;
    let p = null, raf = 0;
    const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const mid = t => ({ x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });
    function apply() {
        raf = 0;
        if (!p) return;
        _docZoom = p.zoom;
        _docApplyZoom();
        const r = p.cv.getBoundingClientRect();
        c.scrollLeft += r.left + p.fx * r.width - p.x;
        c.scrollTop += r.top + p.fy * r.height - p.y;
    }
    c.addEventListener('touchstart', function (e) {
        if (!_docPdf || e.touches.length !== 2) return;
        const m = mid(e.touches);
        const hit = document.elementFromPoint(m.x, m.y);
        const cv = hit && hit.matches('canvas[data-page]') ? hit : _docCanvasFor(_docVisiblePage());
        const d = dist(e.touches);
        if (!cv || !d) return;
        const r = cv.getBoundingClientRect();
        _docJump = null;
        p = { d: d, start: _docZoom, zoom: _docZoom, cv: cv, x: m.x, y: m.y, fx: (m.x - r.left) / r.width, fy: (m.y - r.top) / r.height };
    }, { passive: true });
    c.addEventListener('touchmove', function (e) {
        if (!p || e.touches.length !== 2) return;
        e.preventDefault();
        const m = mid(e.touches);
        p.x = m.x; p.y = m.y;
        p.zoom = Math.max(0.75, Math.min(3, p.start * dist(e.touches) / p.d));
        if (!raf) raf = requestAnimationFrame(apply);
    }, { passive: false });
    const end = function (e) {
        if (!p || e.touches.length >= 2) return;
        if (raf) cancelAnimationFrame(raf);
        if (p.zoom > 0.94 && p.zoom < 1.08) p.zoom = 1;      // settle on 100% so swiping works again
        apply();
        p = null;
        _docCanvases().forEach(cv => { if (cv.dataset.done === '1') cv.dataset.stale = '1'; });   // redraw sharp
        _docPump();
    };
    c.addEventListener('touchend', end, { passive: true });
    c.addEventListener('touchcancel', end, { passive: true });
}

function docToggleLayout() {
    if (!_docPdf) return;
    const page = _docVisiblePage();
    _docJump = null;
    _docPaged = !_docPaged;
    _docApplyLayout(page);
    _docUiShow(true);
}

// Swipe turns the page only in page mode, with one finger and when not zoomed in
function _docBindSwipe(c) {
    if (c._kvSwipe) return;
    c._kvSwipe = true;
    let x = 0, y = 0, ok = false;
    c.addEventListener('touchstart', function (e) {
        ok = _docPaged && e.touches.length === 1 && _docZoom <= 1 && !(window.visualViewport && window.visualViewport.scale > 1.05);
        if (ok) { x = e.touches[0].clientX; y = e.touches[0].clientY; }
    }, { passive: true });
    c.addEventListener('touchmove', function (e) { if (e.touches.length > 1) ok = false; }, { passive: true });
    c.addEventListener('touchend', function (e) {
        if (!ok) return;
        ok = false;
        const dx = e.changedTouches[0].clientX - x, dy = e.changedTouches[0].clientY - y;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) docReaderStep(dx < 0 ? 1 : -1);
    }, { passive: true });
}

// ── Non-PDF fallback (video, PPTX, Word): Drive preview iframe. Needs internet; not cached. ──
function loadNonPdfPreview(fileId, title) {
    const container = document.getElementById('pdf-canvas-container');
    const loader = document.getElementById('doc-loader-overlay');
    if (!container) return;
    container.innerHTML = `<iframe src="https://drive.google.com/file/d/${fileId}/preview" style="width:100%; height:100%; min-height:100%; border:none; background:white;" allow="autoplay; fullscreen" allowfullscreen></iframe>`;
    if (loader) loader.style.display = 'none';
    logAnalyticsEvent('document_view', `Viewed: ${title}`);
}

// ── Convenience wrapper (backwards compatible: shows + loads in one shot) ──
function openDocumentViewer(fileId, title) {
    if (!fileId || fileId === 'undefined') {
        showAppNotification("⚠️ Document link unavailable", "error");
        return;
    }
    attemptOpenDoc(fileId, title);
}

function closeDocViewer() {
    const viewer = document.getElementById('smart-doc-viewer');
    if (viewer) {
        _docExitFullscreen();
        viewer.classList.remove('dv-fs');
        document.body.classList.remove('kv-doc-open');
        viewer.style.display = 'none';
        _docRenderId++;   // stop any in-flight PDF render
        _uvRelease();     // stop streaming, free blobs, remove the save chip
        _docResetUi();    // cancel a running download, stop the progress bar and the voice reader
        const container = document.getElementById('pdf-canvas-container');
        if (container) container.innerHTML = "";
        document.body.style.overflow = 'auto';
    }
}

// ============================================================
// === NEW: Document Access Control & Quiz Starter Helpers ===
// ============================================================

// Document access bouncer — shows skeleton INSTANTLY, verifies, then renders.
// PDFs are downloaded through the Gatekeeper, cached in IndexedDB, and drawn by PDF.js.
// A cached file is NEVER read before the access check passes (online: server, offline: local expiry).
// ============================================================================
// === UNIVERSAL DOCUMENT VIEWER (any size, any file) =========================
// PDF      : streamed with PDF.js range requests. Only the pages on screen are fetched,
//            so a 500 MB PDF opens as fast as a 1 MB one and uses almost no memory.
// Office   : converted to PDF by the Gatekeeper (cached) and streamed the same way.
//            If conversion is impossible: in-browser fallbacks (docx, xlsx/csv, pptx text).
// Image / video / audio / text : native renderers.
// Everything that is read is kept in Cache Storage, so it also opens offline.
// ============================================================================
const UV_CHUNK = 512 * 1024;                      // part size for new downloads (multiple of 256 KB)
const UV_CHUNK_OLD = 2 * 1024 * 1024;             // copies saved before pwa37 use 2 MB parts
const UV_CACHE = 'kaeri-doc-chunks-v1';
const UV_MEM_MAX = 40;                            // parts kept in RAM (about 20 MB)
const UV_PAR = 4;                                 // parts in flight at once
const UV_AUTOSAVE_MAX = 25 * 1024 * 1024;         // default for automatic offline save (AppConfig: OfflineAutoSaveMaxMB)

function _uvAutoMax(src) {
    const n = src.info.autoSaveMax;
    return typeof n === 'number' ? n : UV_AUTOSAVE_MAX;
}

/** Part size to use online: an unfinished copy saved with 2 MB parts keeps them, everything else uses the new size. */
async function _uvPartSize(fileId, info) {
    try {
        const cache = await caches.open(UV_CACHE);
        const mr = await cache.match(_uvKey(fileId, 'meta'));
        if (mr) {
            const m = await mr.json(), variant = info.variant || '';
            if (m.total === info.total && (m.variant || '') === variant && (m.chunk || UV_CHUNK_OLD) === UV_CHUNK_OLD
                && await cache.match(_uvKey(fileId, _uvPartName(variant, UV_CHUNK_OLD), 0))) return UV_CHUNK_OLD;
        }
    } catch (e) {}
    return UV_CHUNK;
}
function _uvPartName(variant, size) { return 'c-' + (variant || 'raw') + (size === UV_CHUNK_OLD ? '' : '-' + size); }
let _uvSrc = null;
let _uvObjUrls = [];
let _uvOpenSeq = 0;

function _uvKey(id, part, idx) {
    return new Request(location.origin + '/__kdoc__/' + encodeURIComponent(id) + '/' + part + (idx === undefined ? '' : '/' + idx));
}
function _uvNorm(j) { return Object.assign({}, j || {}, { code: (j && (j.code || (j.data && j.data.code))) || undefined }); }
function _uvIsDenial(j) {
    if (!j) return false;
    const c = j.code || (j.data && j.data.code), m = String(j.message || '');
    if (c === 'SESSION_INVALID' || c === 'SCOPE_DENIED') return true;
    return /revoked|expired|mismatch|denied|not found|different account/i.test(m) && !/temporar/i.test(m);
}
function _uvExt(name) { const m = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/); return m ? m[1] : ''; }

class UvSource {
    constructor(fileId, session, info, offlineOnly) {
        this.id = fileId; this.session = session; this.info = info;
        this.total = info.total; this.variant = info.variant || '';
        this.size = info.chunk || (offlineOnly ? UV_CHUNK_OLD : UV_CHUNK);   // saved meta without "chunk" = old copy
        this.count = Math.ceil(info.total / this.size);
        this.part = _uvPartName(this.variant, this.size);
        this.onBytes = null;
        this.mem = new Map(); this.inflight = new Map();
        this.active = 0; this.waiters = [];
        this.ctl = new AbortController(); this.closed = false;
        this.cacheOk = true; this.offlineOnly = !!offlineOnly;
        this.urgent = 0;                                  // page reads waiting: the offline save pauses for them
    }
    get signal() { return this.ctl.signal; }
    close() { this.closed = true; try { this.ctl.abort(); } catch (e) {} this.mem.clear(); this.inflight.clear(); }

    async _slot() {
        if (this.active < UV_PAR) { this.active++; return; }
        await new Promise(r => this.waiters.push(r));      // the releasing call hands its slot over
    }
    _release() { const w = this.waiters.shift(); if (w) w(); else this.active--; }
    _remember(idx, bytes) {
        this.mem.delete(idx); this.mem.set(idx, bytes);
        while (this.mem.size > UV_MEM_MAX) this.mem.delete(this.mem.keys().next().value);
    }
    _expected(idx) { return Math.min(this.size, this.total - idx * this.size); }

    async _fromCache(idx) {
        try {
            if (!('caches' in window)) return null;
            const hit = await (await caches.open(UV_CACHE)).match(_uvKey(this.id, this.part, idx));
            if (!hit) return null;
            const b = new Uint8Array(await hit.arrayBuffer());
            return b.length === this._expected(idx) ? b : null;
        } catch (e) { return null; }
    }
    async _toCache(idx, bytes) {
        if (this.session && this.session.demo) { this.cacheOk = false; return; }   // free demo: never stored
        try {
            if (!('caches' in window)) { this.cacheOk = false; return; }
            await (await caches.open(UV_CACHE)).put(_uvKey(this.id, this.part, idx), new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));
        } catch (e) { this.cacheOk = false; }          // storage full: viewing still works, it just is not saved
    }
    async has(idx) {
        try { return !!(await (await caches.open(UV_CACHE)).match(_uvKey(this.id, this.part, idx))); } catch (e) { return false; }
    }
    async saveMeta() {
        try {
            if (!('caches' in window)) return;
            const meta = { chunk: this.size, total: this.total, mime: this.info.mime, kind: this.info.kind, variant: this.variant, name: this.info.name, origKind: this.info.origKind || '', origName: this.info.origName || '' };
            await (await caches.open(UV_CACHE)).put(_uvKey(this.id, 'meta'), new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
        } catch (e) {}
    }

    /** One part of the file: RAM, then device cache, then network (retried). */
    async chunk(idx) {
        if (this.closed) throw new DOMException('Aborted', 'AbortError');
        if (idx < 0 || idx >= this.count) throw new Error('Part out of range');
        if (this.mem.has(idx)) { const v = this.mem.get(idx); this._remember(idx, v); return v; }
        if (this.inflight.has(idx)) return this.inflight.get(idx);
        const p = (async () => {
            const cached = await this._fromCache(idx);
            if (cached) return cached;
            if (this.offlineOnly) throw new Error('This part is not saved for offline use');
            await this._slot();
            try {
                const d = await _docFetchChunk(this.id, this.session, idx * this.size, this.signal, this.size, this.variant, this.onBytes);
                if (d.total !== this.total) throw new Error('The file changed on the server. Please open it again.');
                const bytes = _b64ToBytes(d.base64);
                if (bytes.length !== this._expected(idx)) throw new Error('Received an incomplete part');
                await this._toCache(idx, bytes);
                return bytes;
            } finally { this._release(); }
        })().then(b => { this._remember(idx, b); return b; });
        this.inflight.set(idx, p);
        try { return await p; } finally { this.inflight.delete(idx); }
    }

    /** Bytes [begin, end) as a fresh Uint8Array. */
    async read(begin, end) {
        end = Math.min(end, this.total);
        if (!(end > begin)) return new Uint8Array(0);
        const first = Math.floor(begin / this.size), last = Math.floor((end - 1) / this.size);
        const idxs = []; for (let i = first; i <= last; i++) idxs.push(i);
        let parts;
        this.urgent++;
        try { parts = await Promise.all(idxs.map(i => this.chunk(i))); }
        finally { this.urgent--; }
        const out = new Uint8Array(end - begin);
        parts.forEach((b, k) => {
            const base = (first + k) * this.size;
            const from = Math.max(begin, base) - base, to = Math.min(end, base + b.length) - base;
            out.set(b.subarray(from, to), Math.max(begin, base) - begin);
        });
        return out;
    }

    /** Save every part on the device (3 parallel). Resolves true when all parts are stored. */
    async fillAll(onProgress) {
        const missing = [];
        for (let i = 0; i < this.count; i++) if (!(await this.has(i))) missing.push(i);
        let done = this.count - missing.length, next = 0, failed = null;
        onProgress(done, this.count);
        const worker = async () => {
            while (!failed && !this.closed) {
                if (this.urgent > 0) { await new Promise(r => setTimeout(r, 200)); continue; }
                const n = next++; if (n >= missing.length) return;
                try { await this.chunk(missing[n]); done++; onProgress(done, this.count); }
                catch (e) { failed = e; }
            }
        };
        await Promise.all([worker(), worker()]);             // two slots stay free for the page being read
        if (failed) throw failed;
        if (this.closed) throw new DOMException('Aborted', 'AbortError');
        return this.cacheOk;
    }
}

/** What is saved on this device for a document: { meta, complete } or null. */
async function _uvSavedInfo(fileId) {
    try {
        if (!('caches' in window)) return null;
        const cache = await caches.open(UV_CACHE);
        const mr = await cache.match(_uvKey(fileId, 'meta'));
        if (!mr) return null;
        const meta = await mr.json();
        const size = meta.chunk || UV_CHUNK_OLD;
        const part = _uvPartName(meta.variant, size), count = Math.ceil(meta.total / size);
        for (let i = 0; i < count; i++) if (!(await cache.match(_uvKey(fileId, part, i)))) return { meta, complete: false };
        return { meta, complete: true };
    } catch (e) { return null; }
}

/** Free everything the viewer holds: the streaming source, blob URLs, the save chip. */
function _uvRelease() {
    if (_uvSrc) { try { _uvSrc.close(); } catch (e) {} _uvSrc = null; }
    _uvObjUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} });
    _uvObjUrls = [];
    const chip = document.getElementById('kv-uv-chip');
    if (chip) chip.remove();
}

/** Ask the Gatekeeper to authorise + classify (and convert Office files). */
async function _uvPrepare(fileId, session, signal) {
    let last = null;
    for (let a = 0; a < 4; a++) {
        await _docWaitOnline(signal, 30000);
        try {
            const res = await fetch(APPS_SCRIPT_URL, {
                method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({ action: 'prepare_document_view', file_id: fileId, session: session }), signal: signal
            });
            const j = await res.json();
            if (j && j.success && j.data && j.data.total > 0) return j.data;
            last = j;
            if (_uvIsDenial(j)) break;
        } catch (e) {
            if (e && e.name === 'AbortError') throw e;
            last = { success: false, message: 'Network error' };
        }
        await _docSleep(1000 * (a + 1), signal);
    }
    const err = new Error((last && last.message) || 'Could not open this document');
    err.reply = _uvNorm(last);
    throw err;
}

// ---------- small UI helpers ----------
function _uvBox() { return document.getElementById('pdf-canvas-container'); }
function _uvDone() {
    _docProgressFinish();
    const loader = document.getElementById('doc-loader-overlay');
    if (loader) loader.style.display = 'none';
}
function _uvTitle(text) { const t = document.getElementById('viewer-title'); if (t) t.textContent = text; }
function _uvTrack(blob) { const u = URL.createObjectURL(blob); _uvObjUrls.push(u); return u; }

async function _uvDownloadBlob(src) {
    _docProg.stage = 'transfer'; _docProg.total = src.total; _docProg.got = 0;
    const parts = new Array(src.count);
    let next = 0, failed = null;
    const worker = async () => {
        while (!failed) {
            const i = next++; if (i >= src.count) return;
            try { parts[i] = await src.chunk(i); _docProg.got += parts[i].length; }
            catch (e) { failed = e; }
        }
    };
    await Promise.all(Array.from({ length: Math.min(UV_PAR, src.count) }, worker));
    if (failed) throw failed;
    return new Blob(parts, { type: src.info.mime || 'application/octet-stream' });
}

// === FAST OPEN =============================================================
// PDF.js normally reads the record of EVERY page before showing page 1 when a book keeps all its pages
// in one flat list, which downloads almost the whole file. Two small edits to its worker stop that:
// skip the last-page check, and do not fetch all page records in advance. If the worker cannot be
// fetched or edited, the normal worker is used and nothing breaks.
let _kvFast = false, _kvWorkerJob = null;
function _kvPatchWorker(code) {
    const a = 'async checkLastPage(', b = '===this.toplevelPagesDict&&';
    if (code.indexOf(a) === -1 && code.indexOf(b) === -1) return null;
    return code.replace(a, 'async checkLastPage(){}async _kvLastPage(').replace(b, '===null&&');
}
function _kvFastWorker() {
    if (!_kvWorkerJob) _kvWorkerJob = (async () => {
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 15000);
        try {
            const res = await fetch(pdfjsLib.GlobalWorkerOptions.workerSrc, { signal: ctl.signal });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const patched = _kvPatchWorker(await res.text());
            if (!patched) return;
            pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([patched], { type: 'text/javascript' }));
            _kvFast = true;
        } catch (e) { _kvWorkerJob = null; console.warn('[VIEWER] fast open unavailable', e); }   // try again next time
        finally { clearTimeout(timer); }
    })();
    return _kvWorkerJob;
}

// ---------- PDF: streamed ----------
async function _uvRenderPdf(src, title) {
    if (typeof pdfjsLib === 'undefined' || !pdfjsLib.PDFDataRangeTransport) return false;
    // Real progress: opening usually needs the first and last part (Base64 is 4/3 of the size).
    Object.assign(_docProg, { stage: 'transfer', got: 0, total: Math.ceil(Math.min(src.total, 2 * src.size) * 4 / 3), waitFrom: 0 });
    src.onBytes = n => { _docProg.got += n; };
    const first = await src.chunk(0);
    const rt = new pdfjsLib.PDFDataRangeTransport(src.total, first.slice(0, Math.min(first.length, src.total)));
    rt.requestDataRange = function (begin, end) {
        (async () => {
            while (!src.closed) {
                try { rt.onDataRange(begin, await src.read(begin, end)); return; }
                catch (e) {
                    if (src.closed || (e && e.name === 'AbortError')) return;
                    if (_uvIsDenial(e && e.reply)) { _denyDocAccess(_uvNorm(e.reply)); return; }
                    await _docSleep(2500).catch(() => {});      // connection lost: keep trying, pages appear when it returns
                }
            }
        })();
    };
    const ok = await renderPdfFromBase64({ __kvOpts: { range: rt, length: src.total, disableAutoFetch: true, disableStream: true, rangeChunkSize: 524288 } }, title);
    src.onBytes = null;
    return ok !== false;
}

// ---------- images / video / audio ----------
async function _uvRenderMedia(src, title) {
    const blob = await _uvDownloadBlob(src);
    const url = _uvTrack(blob), box = _uvBox(), kind = src.info.kind;
    box.innerHTML = '';
    let el;
    if (kind === 'image') {
        el = document.createElement('img');
        el.alt = title; el.src = url;
        el.style.cssText = 'width:100%;max-width:980px;height:auto;background:#fff;touch-action:pinch-zoom;cursor:zoom-in;';
        let zoomed = false;
        el.onclick = function () { zoomed = !zoomed; el.style.maxWidth = zoomed ? 'none' : '980px'; el.style.width = zoomed ? '200%' : '100%'; el.style.cursor = zoomed ? 'zoom-out' : 'zoom-in'; };
        box.style.overflowX = 'auto';
    } else {
        el = document.createElement(kind === 'audio' ? 'audio' : 'video');
        el.controls = true; el.playsInline = true; el.src = url;
        el.style.cssText = 'width:100%;max-width:980px;background:#000;';
        el.setAttribute('controlsList', 'nodownload');
        el.oncontextmenu = function (e) { e.preventDefault(); };
    }
    box.appendChild(el);
    _uvDone();
    logAnalyticsEvent('document_view', 'Viewed: ' + title);
}

// ---------- text / csv ----------
function _uvParseCsv(text, delim, maxRows) {
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length && rows.length < maxRows; i++) {
        const c = text[i];
        if (q) {
            if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
        } else if (c === '"') q = true;
        else if (c === delim) { row.push(cell); cell = ''; }
        else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
        else cell += c;
    }
    if ((cell || row.length) && rows.length < maxRows) { row.push(cell); rows.push(row); }
    return rows;
}

async function _uvRenderText(src, title) {
    const MAX = 5 * 1024 * 1024;
    const n = Math.min(src.total, MAX);
    const text = new TextDecoder('utf-8').decode(await src.read(0, n));
    const box = _uvBox(), ext = _uvExt(src.info.name);
    box.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.style.cssText = 'width:100%;max-width:980px;background:#fff;color:#111;border-radius:6px;padding:12px;box-sizing:border-box;overflow:auto;';
    if (ext === 'csv' || ext === 'tsv') {
        const rows = _uvParseCsv(text, ext === 'tsv' ? '\t' : ',', 2000);
        const table = document.createElement('table');
        table.style.cssText = 'border-collapse:collapse;font-size:13px;';
        rows.forEach((r, ri) => {
            const tr = document.createElement('tr');
            r.forEach(v => { const td = document.createElement(ri === 0 ? 'th' : 'td'); td.textContent = v; td.style.cssText = 'border:1px solid #ccc;padding:4px 8px;text-align:left;white-space:nowrap;'; tr.appendChild(td); });
            table.appendChild(tr);
        });
        wrap.appendChild(table);
    } else {
        const pre = document.createElement('pre');
        pre.style.cssText = 'white-space:pre-wrap;word-break:break-word;margin:0;font-size:14px;line-height:1.5;font-family:ui-monospace,Menlo,Consolas,monospace;';
        pre.textContent = text;
        wrap.appendChild(pre);
    }
    if (src.total > MAX) {
        const note = document.createElement('div');
        note.style.cssText = 'margin-top:10px;color:#a60;font-size:12px;';
        note.textContent = 'Showing the first ' + _fmtBytes(MAX) + ' of ' + _fmtBytes(src.total) + '.';
        wrap.appendChild(note);
    }
    box.appendChild(wrap);
    _uvDone();
    logAnalyticsEvent('document_view', 'Viewed: ' + title);
}

// ---------- Office files when server conversion was not possible ----------
function _uvLoadScript(url) {
    return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = url; s.onload = resolve; s.onerror = () => reject(new Error('Viewer component could not load (needs internet once)'));
        document.head.appendChild(s);
    });
}
function _uvShowHtml(html) {
    const box = _uvBox(); box.innerHTML = '';
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', '');                       // no scripts, no same-origin: file content can never run code
    f.style.cssText = 'width:100%;max-width:980px;flex:1;min-height:60vh;border:none;background:#fff;border-radius:6px;';
    f.srcdoc = '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:system-ui,sans-serif;padding:16px;color:#111;background:#fff;line-height:1.5}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px}img{max-width:100%}h2{color:#0d47a1}.slide{border:1px solid #ccc;border-radius:8px;padding:12px;margin:12px 0}</style>' + html;
    box.appendChild(f);
}
function _uvEsc(t) { return String(t == null ? '' : t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

async function _uvRenderOfficeClient(src, title) {
    if (src.total > 60 * 1024 * 1024) throw new Error('too large for the in-app fallback');
    const ext = _uvExt(src.info.name);
    const buf = await (await _uvDownloadBlob(src)).arrayBuffer();
    if (ext === 'docx') {
        await _uvLoadScript('https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.6.0/mammoth.browser.min.js');
        const r = await mammoth.convertToHtml({ arrayBuffer: buf });
        _uvShowHtml(r.value || '<p>(empty document)</p>');
    } else if (ext === 'xlsx' || ext === 'xls' || ext === 'ods') {
        await _uvLoadScript('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js');
        const wb = XLSX.read(buf, { type: 'array' });
        let html = '';
        wb.SheetNames.slice(0, 8).forEach(name => {
            const ws = wb.Sheets[name];
            if (ws['!ref']) { const rg = XLSX.utils.decode_range(ws['!ref']); if (rg.e.r > 1999) { rg.e.r = 1999; ws['!ref'] = XLSX.utils.encode_range(rg); } }
            html += '<h2>' + _uvEsc(name) + '</h2>' + XLSX.utils.sheet_to_html(ws);
        });
        _uvShowHtml(html);
    } else if (ext === 'pptx') {
        await _uvLoadScript('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js');
        const zip = await JSZip.loadAsync(buf);
        const names = Object.keys(zip.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/(\d+)\.xml$/)[1], 10) - parseInt(b.match(/(\d+)\.xml$/)[1], 10));
        if (!names.length) throw new Error('no slides found');
        let html = '';
        for (let i = 0; i < names.length; i++) {
            const xml = await zip.file(names[i]).async('string');
            const paras = (xml.match(/<a:p>[\s\S]*?<\/a:p>|<a:p [\s\S]*?<\/a:p>/g) || []).map(p => (p.match(/<a:t>([^<]*)<\/a:t>/g) || []).map(t => t.replace(/<\/?a:t>/g, '')).join('')).filter(Boolean);
            html += '<div class="slide"><h2>Slide ' + (i + 1) + '</h2>' + paras.map(p => '<p>' + _uvEsc(p) + '</p>').join('') + '</div>';
        }
        _uvShowHtml('<p style="color:#a60">Text view of the slides.</p>' + html);
    } else {
        throw new Error('no in-app renderer for .' + ext);
    }
    _uvDone();
    logAnalyticsEvent('document_view', 'Viewed: ' + title);
}

// ---------- the last resort: never a blank screen ----------
function _uvLastResort(fileId, title, mime, reason) {
    _docProgressStop();
    const loader = document.getElementById('doc-loader-overlay');
    if (loader) loader.style.display = 'none';
    const box = _uvBox(); if (!box) return;
    box.innerHTML = '';
    const card = document.createElement('div');
    card.style.cssText = 'margin:auto;max-width:420px;text-align:center;color:#fff;padding:24px;background:#2b3a55;border-radius:12px;';
    card.innerHTML = '<div style="font-size:42px">📄</div><h3 style="margin:10px 0 6px">This file can’t be shown right now</h3><p style="color:#c9d3e6;font-size:14px;margin:0 0 16px"></p>';
    card.querySelector('p').textContent = reason || 'Something went wrong while opening it.';
    const btn = document.createElement('button');
    btn.textContent = '↻ Try again';
    btn.style.cssText = 'background:#ffc107;color:#222;border:none;border-radius:8px;padding:10px 20px;font-weight:bold;font-size:15px;';
    btn.onclick = function () { attemptOpenDoc(fileId, title, mime); };
    card.appendChild(btn);
    box.appendChild(card);
}

// ---------- offline save chip ----------
let _uvContinueSave = '';   // document the student asked to finish saving
function _uvOfferSave(src) {
    if (!('caches' in window) || src.offlineOnly) return;
    const host = document.querySelector('#smart-doc-viewer .dv-box');
    if (!host) return;
    const old = document.getElementById('kv-uv-chip'); if (old) old.remove();
    if (src.session && src.session.demo) return;   // free demo: no offline save
    const chip = document.createElement('button');
    chip.id = 'kv-uv-chip';
    chip.style.cssText = 'position:absolute;right:10px;bottom:34px;z-index:6;background:rgba(13,27,42,.92);color:#fff;border:1px solid #72efdd;border-radius:16px;padding:5px 12px;font-size:12px;font-weight:bold;';
    const tools = document.getElementById('dr-tools'), bar = document.getElementById('doc-reader-bar');
    if (tools && bar && bar.style.display !== 'none') { chip.style.position = 'static'; tools.appendChild(chip); }
    else host.appendChild(chip);
    const start = async function () {
        chip.disabled = true;
        try {
            if (_docPdf) { chip.textContent = '⬇ Offline save starting…'; await _docFirstPaint(_docPdf); }
            if (src.closed) return;
            const ok = await src.fillAll((d, c) => { chip.textContent = '⬇ Downloading for offline access ' + Math.floor((d / c) * 100) + '%'; });
            if (ok === false) throw new Error('quota');
            chip.textContent = '✅ Saved offline';
            await src.saveMeta();
            _reportOfflineSave(true);
        } catch (e) {
            if (e && e.name === 'AbortError') return;
            chip.disabled = false;
            chip.textContent = (e && e.message === 'quota') ? '⚠ Phone storage full' : '⚠ Retry save';
        }
    };
    chip.onclick = start;
    (async function () {
        const saved = await _uvSavedInfo(src.id);
        const asked = _uvContinueSave === String(src.id);
        if (saved && saved.complete) { chip.textContent = '✅ Saved offline'; chip.disabled = true; }
        else if (asked || src.total <= _uvAutoMax(src)) start();   // only the missing parts download
        else chip.textContent = '⬇ Save offline (' + _fmtBytes(src.total) + ')';
        if (asked) _uvContinueSave = '';
    })();
}

/** Show a prepared document. Picks the renderer by kind, with fallbacks so the student never sees a dead end. */
async function _uvShow(src, title, mimeType) {
    _uvRelease();
    _uvSrc = src;
    src.saveMeta();
    const kind = src.info.kind, fileId = src.id;
    const loaderText = document.getElementById('doc-loader-text');
    try {
        if (kind === 'pdf') {
            if (loaderText) loaderText.textContent = 'Opening...';
            let ok = false;
            try { ok = await _uvRenderPdf(src, title); } catch (e) { src.onBytes = null; if (e && (e.name === 'AbortError' || _uvIsDenial(e.reply))) throw e; ok = false; }
            if (!ok && !src.closed) {                    // streaming unavailable: classic full download, still in parts
                if (loaderText) loaderText.textContent = 'Downloading securely...';
                const bytes = await _downloadDocChunked(fileId, src.session, src.signal, src.variant);
                const saved = !(src.session && src.session.demo) && await saveDocOffline(fileId, bytes.buffer.slice(0));
                if (!(src.session && src.session.demo)) _reportOfflineSave(saved);
                if ((await renderPdfFromBase64(bytes, title)) === false) throw new Error('This PDF could not be displayed.');
            }
            _uvOfferSave(src);
        } else if (kind === 'image' || kind === 'video' || kind === 'audio') {
            await _uvRenderMedia(src, title);
            _uvOfferSave(src);
        } else if (kind === 'text') {
            await _uvRenderText(src, title);
        } else if (kind === 'office') {
            await _uvRenderOfficeClient(src, title);     // conversion failed server-side
        } else {
            throw new Error('This file type has no built-in viewer yet.');
        }
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        if (src.closed) return;
        if (e && e.reply && _uvIsDenial(e.reply)) { _denyDocAccess(_uvNorm(e.reply)); return; }
        console.warn('[VIEWER]', e);
        _uvLastResort(fileId, title, mimeType, (e && e.message) ? e.message : '');
    }
}

let _demoOpening = false;
function _buttonLoading(btn) {
    if (!btn) return () => {};
    const html = btn.innerHTML, bg = btn.style.background;
    btn.disabled = true;
    btn.style.background = '#6c757d';
    btn.style.cursor = 'wait';
    btn.innerHTML = '<style>@keyframes kbtnspin{to{transform:rotate(360deg)}}</style><span style="display:inline-block; width:14px; height:14px; margin-right:8px; vertical-align:-2px; border:2px solid #fff; border-top-color:transparent; border-radius:50%; animation:kbtnspin .8s linear infinite;"></span>Please wait…';
    return () => { btn.disabled = false; btn.style.background = bg; btn.style.cursor = 'pointer'; btn.innerHTML = html; };
}

async function attemptOpenDoc(fileId, title, mimeType) {
    let demo = null;
    if (!hasFullAccess) {
        if (_demoOpening) return;   // ignore repeat taps while waiting
        _demoOpening = true;
        const restore = _buttonLoading(document.querySelector('[data-open-file="' + fileId + '"]'));
        try { demo = await _demoGate(fileId); }
        finally { _demoOpening = false; restore(); }
        if (!demo) return;
    }

    _docOpenFileId = fileId;
    const sessionPayload = demo || { code: userCode, email: userEmail };
    const loaderText = () => document.getElementById('doc-loader-text');

    // ── 1. INSTANT FEEDBACK: show the viewer + shimmer right now ──
    showDocViewerLoading(title);
    const mySeq = ++_uvOpenSeq;
    const stale = () => mySeq !== _uvOpenSeq || !_docViewerOpen();

    // Opens a copy kept on this device (new part store first, then the older IndexedDB copy).
    async function openSaved() {
        const saved = await _uvSavedInfo(fileId);
        if (saved && saved.complete && !stale()) {
            const src = new UvSource(fileId, sessionPayload, saved.meta, true);
            if (loaderText()) loaderText().textContent = 'Loading from offline cache...';
            await _uvShow(src, title, mimeType);
            return true;
        }
        const legacy = await getOfflineDoc(fileId);
        if (legacy && !stale()) {
            if (loaderText()) loaderText().textContent = 'Loading from offline cache...';
            renderPdfFromBase64(legacy, title);
            return true;
        }
        return false;
    }

    // ── 2. OFFLINE: local expiry check (the "bouncer"), then the device copy ──
    if (!navigator.onLine) {
        if (!(await _localExpiryValid())) {
            closeDocViewer();
            showLeaseExpired();
            return;
        }
        if (!(await openSaved())) {
            closeDocViewer();
            showAppNotification("📡 You are offline and haven't saved this document yet.", "warning");
        }
        return;
    }

    // ── 3. ONLINE with a full copy on this device: verify access only, then open it. No prepare, no download ──
    const kept = await _uvSavedInfo(fileId);
    if (!demo && ((kept && kept.complete) || await getOfflineDoc(fileId))) {
        if (stale()) return;
        const verdict = await _docVerifyOnline(fileId, sessionPayload);
        if (verdict.aborted || stale()) return;
        if (verdict.denied) { _denyDocAccess(verdict.denied); return; }
        if (!verdict.allowed) { closeDocViewer(); showLeaseExpired(); return; }
        try { if (await openSaved()) return; }
        catch (e) { console.warn('[VIEWER] saved copy failed, fetching again', e); }
    }
    if (stale()) return;

    // ── 4. ONLINE, nothing saved yet: the Gatekeeper verifies, identifies the file and (for Office files) converts it ──
    try {
        _docAbort = new AbortController();
        const ab = _docAbort;
        _docProgressStart();
        if (loaderText()) loaderText().textContent = 'Preparing document...';

        let info;
        try {
            info = await _uvPrepare(fileId, sessionPayload, ab.signal);
        } catch (e) {
            if (e && e.name === 'AbortError') return;
            if (e && e.reply && _uvIsDenial(e.reply)) { _denyDocAccess(_uvNorm(e.reply)); return; }
            // A hiccup (slow network, Apps Script error) must not lock out a paying student:
            // a copy already on the device opens while the local licence is still valid.
            if (await _localExpiryValid() && await openSaved()) return;
            _docProgressStop();
            closeDocViewer();
            showAppNotification("⚠️ Connection error. Could not load the document.", "error");
            return;
        }
        if (ab.signal.aborted || stale()) return;

        // An older full copy in IndexedDB opens instantly (access was just verified above).
        if (info.kind === 'pdf' && !info.converted) {
            const legacy = await getOfflineDoc(fileId);
            if (legacy && !stale()) {
                _docProgressFinish();
                if (loaderText()) loaderText().textContent = 'Loading from offline cache...';
                renderPdfFromBase64(legacy, title);
                return;
            }
        }

        info.chunk = await _uvPartSize(fileId, info);
        if (ab.signal.aborted || stale()) return;
        const src = new UvSource(fileId, sessionPayload, info, false);
        await _uvShow(src, title, mimeType);
    } catch (e) {
        if (e && e.name === 'AbortError') return;   // the student cancelled / closed the viewer
        console.warn('[VIEWER]', e);
        _uvLastResort(fileId, title, mimeType, (e && e.message) || '');
    }
}

// Light access check for a saved copy. A network problem falls back to the signed offline lease.
async function _docVerifyOnline(fileId, sessionPayload) {
    const lt = document.getElementById('doc-loader-text');
    if (lt) lt.textContent = 'Verifying access...';
    const ctl = new AbortController();
    let timedOut = false;
    _docAbort = ctl;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, 8000);
    try {
        const res = await fetch(APPS_SCRIPT_URL, {
            method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ action: 'verify_document_access', file_id: fileId, session: sessionPayload }),
            signal: ctl.signal
        });
        const j = await res.json();
        if (j && j.success) return { allowed: true };
        const code = j && j.data && j.data.code;
        if (code === 'SESSION_INVALID' || code === 'SCOPE_DENIED' || /unavailable|not found|denied/i.test((j && j.message) || '')) {
            return { denied: _uvNorm(j) };
        }
    } catch (e) {
        if (e && e.name === 'AbortError' && !timedOut) return { aborted: true };   // student closed the viewer
    } finally { clearTimeout(timer); }
    return { allowed: await _localExpiryValid() };
}

// Denied / failed: close the viewer, tell the student why, log out if the session is dead
function _denyDocAccess(data) {
    closeDocViewer();
    showAppNotification("❌ Access Denied: " + ((data && data.message) || "Unknown error"), "error");
    if (data && data.code === 'SESSION_INVALID') {
        handleSessionExpired(data.message);
    }
}

// Short Answer starter - initializes with specified number of questions
function startActualShortAnswer(limit) {
    const container = document.getElementById("quiz-form");
    container.innerHTML = "";
    document.getElementById("result").innerHTML = "";
    
    let q = shuffle([...currentShortData]).slice(0, limit);
    currentQuizData = q;
    currentQuizType = 'shortAnswer';
    currentQuestionIndex = 0;
    currentScore = 0;
    
    if (q.length === 0) {
        container.innerHTML = "<p>No short answer questions available.</p>";
        updateProgress(0, 0);
        return;
    }
    displayShortAnswerQuestion();
    logAnalyticsEvent('quiz_start', `Short Answer (${limit} questions)`);
}

// Step selector for Short Answer preset buttons
function selectShortAnswerStep(step, label) {
    const totalAvailable = currentShortData.length;
    const finalCount = (step > totalAvailable) ? totalAvailable : step;
    showAppNotification(`🎯 Starting ${finalCount} question practice`, "success", 1500);
    setTimeout(() => startActualShortAnswer(finalCount), 500);
}

// Custom number handler for Short Answer
function startCustomShortAnswer() {
    const input = document.getElementById('custom-sa-count');
    if (!input) return;
    
    let requestedCount = parseInt(input.value);
    const totalAvailable = currentShortData.length;
    
    if (isNaN(requestedCount) || requestedCount < 1) {
        showAppNotification("⚠️ Please enter a valid number", "warning");
        return;
    }
    
    if (requestedCount > totalAvailable) {
        showAppNotification(`ℹ️ Only ${totalAvailable} available. Using all.`, "info", 2000);
        requestedCount = totalAvailable;
    }
    
    startActualShortAnswer(requestedCount);
}

// ============================================================
// === MODIFIED: Document Renderer (RESTORED FROM BASE A) ===
// ============================================================

/** Short, student-friendly label for a document's MIME type (never prints the raw string). */
function docTypeLabel(mime) {
    const t = String(mime || '').toLowerCase();
    if (t.indexOf('pdf') !== -1) return { label: 'PDF', icon: '📕' };
    if (t.indexOf('presentation') !== -1 || t.indexOf('powerpoint') !== -1 || t.indexOf('slides') !== -1) return { label: 'SLIDES', icon: '📊' };
    // Spreadsheets BEFORE Word: "officedocument.spreadsheetml" also contains the word "document".
    if (t.indexOf('spreadsheet') !== -1 || t.indexOf('excel') !== -1 || t.indexOf('sheet') !== -1) return { label: 'EXCEL', icon: '📗' };
    if (t.indexOf('word') !== -1 || t.indexOf('msword') !== -1 || t.indexOf('document') !== -1) return { label: 'DOC', icon: '📘' };
    if (t.indexOf('video') !== -1 || t.indexOf('mp4') !== -1) return { label: 'VIDEO', icon: '🎥' };
    if (t.indexOf('image') !== -1 || t.indexOf('jpg') !== -1 || t.indexOf('jpeg') !== -1 || t.indexOf('png') !== -1) return { label: 'IMAGE', icon: '🖼️' };
    return { label: 'FILE', icon: '📄' };
}

// ── Thumbnail fallback ───────────────────────────────────────────────────────
// Two INDEPENDENT pipelines, each with its own cache, queue and in-flight count.
//
//   DOCUMENTS — the four-layer fast path (unchanged behaviour):
//     1. Drive's unauthenticated CDN (handles shared/public files directly)
//     2. In-page cache (_docThumbCache)
//     3. Gatekeeper + CacheService (only for private files that miss the CDN)
//     4. File-type icon
//
//   VIDEOS — the slow path only (its own pipeline):
//     1. Drive's CDN (always fails for private videos, so effectively skipped)
//     2. In-page cache (_vidThumbCache)
//     3. Gatekeeper + CacheService
//     4. 🎥 icon
//
// Why they are separate: v9.10 put every video thumbnail into the SAME 3-wide
// queue the documents fallback uses. A library with 10 videos therefore kept
// the queue busy for several seconds and slowed the documents view down (and
// vice versa). Videos now queue on their own pump and cannot delay documents.

function thumbShowIcon_(img, icon) {
    img.onerror = null;
    img.style.display = 'none';
    const box = img.parentElement;
    if (box && !box.querySelector('.doc-thumb-fallback')) {
        const sp = document.createElement('span');
        sp.className = 'doc-thumb-fallback';
        sp.style.cssText = 'font-size:48px; opacity:0.5; color:#a0a8b4;';
        sp.textContent = icon;
        box.insertBefore(sp, img);
    }
}

// ── DOCUMENTS pipeline (fast, original four layers) ─────────────────────────
var _docThumbCache  = {};
var _docThumbQueue  = [];
var _docThumbActive = 0;

function thumbFallback_(img, icon) {
    img.onerror = null;                          // never loop
    const id = img.getAttribute('data-thumb-id');
    if (_docThumbCache[id]) {
        img.onerror = function () { thumbShowIcon_(img, icon); };
        img.src = _docThumbCache[id];
        return;
    }
    _docThumbQueue.push({ img: img, icon: icon, id: id });
    thumbPump_();
}

function thumbPump_() {
    while (_docThumbActive < 3 && _docThumbQueue.length) {
        const job = _docThumbQueue.shift();
        _docThumbActive++;
        fetch(DOCS_SCRIPT_URL, {
            method: 'POST',
            redirect: 'follow',
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({ action: 'GET_DOCUMENT_THUMBNAIL', file_id: job.id, session: _sessionForDocs() })
        })
        .then(function (r) { return r.json(); })
        .then(function (res) {
            const uri = res && res.success && res.data && res.data.dataUri;
            if (uri) {
                _docThumbCache[job.id] = uri;
                job.img.onerror = function () { thumbShowIcon_(job.img, job.icon); };
                job.img.src = uri;
            } else thumbShowIcon_(job.img, job.icon);
        })
        .catch(function () {
            // Weak network: try twice more before showing the icon.
            job.tries = (job.tries || 0) + 1;
            if (job.tries < 3) setTimeout(function () { _docThumbQueue.push(job); thumbPump_(); }, 3000 * job.tries);
            else thumbShowIcon_(job.img, job.icon);
        })
        .then(function () { _docThumbActive--; thumbPump_(); });
    }
}

// ── VIDEOS pipeline (slow by design; cannot slow documents) ─────────────────
var _vidThumbCache  = {};
var _vidThumbQueue  = [];
var _vidThumbActive = 0;

function vidThumbFallback_(img, icon) {
    img.onerror = null;
    const id = img.getAttribute('data-thumb-id');
    if (_vidThumbCache[id]) {
        img.onerror = function () { thumbShowIcon_(img, icon); };
        img.src = _vidThumbCache[id];
        return;
    }
    _vidThumbQueue.push({ img: img, icon: icon, id: id });
    vidThumbPump_();
}

function vidThumbPump_() {
    while (_vidThumbActive < 3 && _vidThumbQueue.length) {
        const job = _vidThumbQueue.shift();
        _vidThumbActive++;
        fetch(DOCS_SCRIPT_URL, {
            method: 'POST',
            redirect: 'follow',
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({ action: 'GET_DOCUMENT_THUMBNAIL', file_id: job.id, session: _sessionForDocs() })
        })
        .then(function (r) { return r.json(); })
        .then(function (res) {
            const uri = res && res.success && res.data && res.data.dataUri;
            if (uri) {
                _vidThumbCache[job.id] = uri;
                job.img.onerror = function () { thumbShowIcon_(job.img, job.icon); };
                job.img.src = uri;
            } else thumbShowIcon_(job.img, job.icon);
        })
        .catch(function () {
            // Weak network: try twice more before showing the icon.
            job.tries = (job.tries || 0) + 1;
            if (job.tries < 3) setTimeout(function () { _vidThumbQueue.push(job); vidThumbPump_(); }, 3000 * job.tries);
            else thumbShowIcon_(job.img, job.icon);
        })
        .then(function () { _vidThumbActive--; vidThumbPump_(); });
    }
}

/** Shown instead of the library when the server hides it from free users: ONE card with the count. */
function _lockedLibraryHtml(icon, title, count, noun) {
    const plural = noun + (count === 1 ? '' : 's');
    return `<h2 style="text-align:center; margin-bottom:20px;">${icon} ${_vidEsc(title)}</h2>
        <div class="doc-card" onclick="openPaymentModal()"
             style="background:#2b3a55; padding:28px 15px; border-radius:10px; border-left:5px solid #ffc107; cursor:pointer; box-shadow:0 4px 8px rgba(0,0,0,0.2); text-align:center; max-width:420px; margin:20px auto;">
            <div style="font-size:2.4em; font-weight:bold; color:#ffc107; line-height:1;">${count}</div>
            <div style="font-size:1.15em; font-weight:bold; color:white; margin-top:8px;">${plural} available</div>
        </div>
        <div style="text-align:center; margin-top:20px;"><button class="restart-button" onclick="exitQuiz()">⬅ Back to Menu</button></div>`;
}

// Library: Course → Term → Category → Documents. category null = the category list.
// Students always choose a category first.
function _escCat(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// The sheet's Category wins. If none arrives (blank cell, or an older Gatekeeper), it is worked out from topic + title.
function _docCategory(doc) {
    const set = String(doc.category || '').trim();
    if (set) return set;
    const topic = String(doc.topic || '').toUpperCase(), title = String(doc.title || '').toUpperCase();
    const both = topic + ' | ' + title;
    if (/OUTLINE|SYLLABUS/.test(both)) return 'Course Outlines';
    if (/TEXT ?BOOK/.test(both)) return 'Textbooks';
    if ((/PAST (PAPER|EXAM)|SESSIONAL|DEFERRED|QUIZ|TEST PAPERS|TESTS AND EXAMS|\bEXAM(INATION)?S?\b/.test(both) || /^TESTS? ?\d/.test(topic) || /\bTEST ?(\d|ONE|TWO|THREE)\b/.test(title))
        && !/STUDY GUIDE|REVISION/.test(both)) return 'Past Papers';
    if (/\bLAB(ORATORY)?\b|PRACTICAL|FIELD ?WORK|EXPERIMENT/.test(both)) return 'Labs & Practicals';
    if (/TUTORIAL|ASSIGNMENT|EXERCISE|STUDY QUESTIONS|WORKED EXAMPLE|PROBLEM SET|PRACTICE (QUESTIONS|PROBLEMS|SOLUTIONS)|MULTIPLE-CHOICE|SHORT ANSWER SOLUTIONS/.test(both)) return 'Tutorials & Assignments';
    return 'Lecture Notes';
}

// Numbered documents first (lowest SortOrder), then the rest A–Z; "Unit 2" comes before "Unit 10".
function _docOrder(a, b) {
    const num = d => String(d.sortOrder ?? '').trim() !== '' && isFinite(Number(d.sortOrder)) ? Number(d.sortOrder) : Number.MAX_SAFE_INTEGER;
    return (num(a) - num(b)) || String(a.title).localeCompare(String(b.title), undefined, { numeric: true, sensitivity: 'base' });
}

let _docDemoOn = false;   // true when the admin's document access is "Both"

function _showLibrary(documents, category) {
    const container = document.getElementById('quiz-form');
    const counts = new Map();
    documents.forEach(d => counts.set(_docCategory(d), (counts.get(_docCategory(d)) || 0) + 1));
    const names = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b));

    if (category === null) {
        container.innerHTML = `<h2 style="text-align:center; margin-bottom:20px;">📚 ${currentCourse} Library</h2>
            <div style="display:grid; gap:12px; padding:10px 0;">${names.map((n, i) => `
                <button type="button" data-cat="${i}" style="display:flex; justify-content:space-between; align-items:center; gap:12px; width:100%; text-align:left; background:#2b3a55; color:#fff; border:1px solid #3e506e; border-radius:10px; padding:16px; font:inherit; font-size:1.05em; font-weight:700; cursor:pointer;">
                    <span>📁 ${_escCat(n)}</span>
                    <span style="font-size:0.8em; font-weight:400; color:#c3cad6; white-space:nowrap;">${counts.get(n)} document${counts.get(n) === 1 ? '' : 's'}</span>
                </button>`).join('')}
            </div>
            <div style="text-align:center; margin-top:20px;"><button class="restart-button" onclick="exitQuiz()">⬅ Back to Menu</button></div>`;
        container.querySelectorAll('[data-cat]').forEach(b => {
            b.onclick = e => { e.preventDefault(); _showLibrary(documents, names[Number(b.dataset.cat)]); };
        });
        return;
    }

    const shown = documents.filter(d => _docCategory(d) === category).sort(_docOrder);

        let html = `<h2 style="text-align:center; margin-bottom:20px;">📚 ${currentCourse} Library</h2>`;
        if (category !== null) html += `<h3 style="text-align:center; margin:-10px 0 20px;">${_escCat(category)}</h3>`;
        
        // Add status banner for free users
        if (!hasFullAccess) {
            html += `
                <div style="background:#2b3a55; border-left:6px solid #ffc107; padding:15px; border-radius:8px; margin-bottom:20px;">
                    <p style="margin:0; color:#ffc107; font-weight:bold;">${_docDemoOn ? '🎁 Limited demo' : '🔒 Preview Mode'}</p>
                    <p style="margin:5px 0 0 0; font-size:0.9em;">${_docDemoOn ? 'Open documents with your free openings. Online only.' : 'Documents are visible but locked. Unlock Full Access to view them.'}</p>
                </div>`;
        }
        
        html += `<div style="display:grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap:15px; padding:20px 0;">`;

        shown.forEach(doc => {
    const shortDesc = !hasFullAccess ? (doc.description || '') : doc.description ? (doc.description.length > 80 ? doc.description.substring(0, 80) + '...' : doc.description) : '';
    
    // ── Clean label + fallback icon from the file's MIME type ──
    const _dt = docTypeLabel(doc.type);
    const displayType = _dt.label;
    const fallbackIcon = _dt.icon;
    
    const demoCard = !hasFullAccess && _docDemoOn;
    const gap = px => hasFullAccess ? px : Math.ceil(px / 2);
    const lockIcon = hasFullAccess ? "👁️ Open" : demoCard ? "Limited Demo" : "Preview Mode";
    const lockColor = hasFullAccess ? "#28a745" : demoCard ? "#4dabf7" : "#ff6b6b";
    const badge = hasFullAccess ? '' : `<div style="position:absolute; top:6px; left:8px;"><span style="display:inline-block; padding:3px 10px; border-radius:12px; background:#0d1b2a; font-size:0.75em; font-weight:bold; color:${demoCard ? '#51cf66' : '#ff6b6b'};">${demoCard ? 'Demo Available' : 'Locked'}</span></div>`;
    const action = hasFullAccess ? '' : `<button type="button" data-open-file="${doc.fileId}" style="width:100%; margin-top:6px; padding:9px; border:0; border-radius:8px; font:inherit; font-weight:bold; color:#fff; cursor:pointer; background:${demoCard ? '#0b7285' : '#c92a3a'};">${demoCard ? '🎁 Open Demo Document' : '🔒 Locked – Unlock Access'}</button>${demoCard ? '<div style="font-size:0.75em; color:#a0a8b4; margin-top:4px;">Limited demo access. Online only.</div>' : ''}`;
    
    html += `
    <div class="doc-card" onclick="attemptOpenDoc('${doc.fileId}', '${doc.title.replace(/'/g, "\\'")}', '${String(doc.type || '').replace(/'/g, "\\'")}')" 
         style="background:#2b3a55; padding:${hasFullAccess ? 15 : 10}px; border-radius:10px; border-left:5px solid ${lockColor}; 
                cursor:pointer; transition:0.3s; box-shadow: 0 4px 8px rgba(0,0,0,0.2);">

        <!-- ── THUMBNAIL CONTAINER ── -->
        <div style="width:100%; height:${hasFullAccess ? 140 : 100}px; background:linear-gradient(135deg, #1b263b, #0d1b2a); border-radius:8px; margin-bottom:${gap(12)}px; overflow:hidden; display:flex; align-items:center; justify-content:center; border:1px solid #3e506e; position:relative;">
            <img src="https://drive.google.com/thumbnail?id=${doc.fileId}&sz=w400"
                 data-thumb-id="${doc.fileId}"
                 alt="${doc.title}"
                 loading="lazy"
                 style="width:100%; height:100%; object-fit:cover; object-position:${hasFullAccess ? 'center' : 'top'}; transition:0.3s;"
                 onerror="thumbFallback_(this, '${fallbackIcon}')">
            <div style="position:absolute; bottom:6px; right:8px; background:rgba(0,0,0,0.7); padding:2px 10px; border-radius:12px; font-size:9px; color:#fff; text-transform:uppercase; letter-spacing:0.5px;">
                ${displayType}
            </div>
            ${badge}
        </div>

        <div style="font-size:0.7em; text-transform:uppercase; color:${lockColor}; font-weight:bold; letter-spacing:1px; margin-bottom:${gap(5)}px;">${doc.topic || 'General'}</div>
        <div style="font-size:1.1em; font-weight:bold; color:white; margin-bottom:${gap(8)}px; line-height:1.3;">${doc.title}</div>
        <div style="font-size:0.85em; color:#a0a8b4; margin-bottom:${gap(10)}px;">${shortDesc}</div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-top:${gap(10)}px; border-top:1px solid #3e506e; padding-top:${gap(10)}px;">
            <span style="background:#0d1b2a; padding:2px 8px; border-radius:4px; font-size:0.7em; color:#fff;">${displayType} • ${doc.size || 'Unknown'}</span>
            <span style="color:${lockColor}; font-size:0.9em; font-weight:bold;">${lockIcon}</span>
        </div>
        ${action}
    </div>`;
});
        html += `</div>`;
        if (category !== null) html += `<div style="text-align:center; margin-top:20px;"><button type="button" class="restart-button" data-cat-back>⬅ All categories</button></div>`;
        html += `<div style="text-align:center; margin-top:20px;"><button class="restart-button" onclick="exitQuiz()">⬅ Back to Menu</button></div>`;
        container.innerHTML = html;
        const back = container.querySelector('[data-cat-back]');
        if (back) back.onclick = () => _showLibrary(documents, null);
}

async function renderDocuments() {
    // IMPORTANT: Uses DOCS_SCRIPT_URL (Gatekeeper) to fetch data

    // A visit to Videos may have left thumbnails queued on the video pump.
    // Empty that queue so any leftover Gatekeeper work cannot contend with
    // the document thumbnails this render is about to fire. In-flight video
    // requests finish harmlessly on detached <img> elements.
    _vidThumbQueue.length = 0;

    const container = document.getElementById("quiz-form");
    
    // Placeholders shaped like the category buttons that replace them
    const skeletonRow = '<div class="skeleton" style="height:56px; background:linear-gradient(90deg, #2b3a55 25%, #3e506e 50%, #2b3a55 75%); background-size:200% 100%; animation:shimmer 1.5s infinite; border-radius:10px;"></div>';
    const skeletonHTML = `
        <h2 style="text-align:center; margin-bottom:20px;">📚 Loading Library...</h2>
        <div style="display:grid; gap:12px; padding:10px 0;">${skeletonRow.repeat(5)}</div>`;

    container.innerHTML = skeletonHTML;
    document.getElementById("result").innerHTML = "";
    
    currentQuizType = 'documents'; 
    updateProgress(0, 0);

    try {
        // Flattened payload for Gatekeeper
        const payload = JSON.stringify({
            action: 'GET_STUDENT_DOCS',
            course: currentCourse, 
            term: currentTerm,
            session: _sessionForDocs()
        });

        // Which card style free users get. Asked fresh each time so an admin change shows at once.
        const modeAsk = hasFullAccess ? Promise.resolve(false)
            : _demoApi('demo_config', {}).then(r => !!(r.data && r.data.on)).catch(() => false);

        // FETCHING FROM GATEKEEPER URL
        const response = await fetch(DOCS_SCRIPT_URL, {
            method: 'POST',
            redirect: "follow",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: payload
        });
        
        const data = await response.json();
        const documents = data.documents || (data.data && data.data.documents) || [];
        const success = data.success || false;
        const _hid = (data.data && data.data.locked) ? (Number(data.data.count) || 0) : undefined;
        if (_hid !== undefined) _docsLocked[currentTermKey] = _hid; else delete _docsLocked[currentTermKey];
        if (success) { _docsCache[currentTermKey] = documents; _rememberDocs(currentTermKey, documents); applyModeAvailability(); }
        if (success && _hid > 0) {   // the server hides the list from free users: show the count, not the files
            container.innerHTML = _lockedLibraryHtml('📚', currentCourse + ' Library', _hid, 'document');
            return;
        }
        
        if (!success || documents.length === 0) {
            container.innerHTML = `<div style="text-align:center; padding:30px;"><h3>📂 Library Empty</h3><p>No active documents found.</p><button class="restart-button" onclick="exitQuiz()">Back to Menu</button></div>`;
            return;
        }

        _docDemoOn = await modeAsk;
        _showLibrary(documents, null);

    } catch (e) {
        container.innerHTML = `<div style="text-align:center; padding:20px; color:#dc3545;"><h3>⚠️ Connection Error</h3><p>Could not load library.</p><button class="restart-button" onclick="renderDocuments()">Try Again</button></div>`;
    }
}

// ============================================================
// === COURSE VIDEOS (same Gatekeeper "Middle Man" as documents) ===
// The video file stays PRIVATE in Drive. The Gatekeeper checks the student's code and scope and
// sends the file in Base64 chunks (get_video_chunk).
//  • Normal path: the service worker built into script.js turns those chunks into a seekable video stream,
//    so playback starts after the first chunk while the rest keeps downloading ahead. Every
//    chunk is also saved in Cache Storage, so a watched video plays offline (same local-expiry
//    guard as PDFs).
//  • Fallback (no service worker): download everything, save a Blob in
//    IndexedDB, then play.
// Both paths play in the same built-in player (_mountVideoPlayer) inside the viewer window.
// ============================================================
const _VID_MAX_BYTES = 250 * 1024 * 1024;   // fallback path only: refuse absurdly large files
const _VID_CHUNK = 3 * 1024 * 1024;         // must match CHUNK in the worker block at the top
const _VID_CACHE = 'kaeri-video-chunks-v1'; // must match CACHE in the worker block at the top
let _vidObjUrl = null;
let _vidReg = null;
let _vidCurrentId = null;
let _vidFailHandled = false;
let _vidMsgBound = false;
let _kvHideTimer = null;

function _vidEsc(t) {
    return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
}

/** Stop the playing video, stop background saving and free memory. Called whenever the viewer resets or closes. */
function _vidRelease() {
    const closingId = _vidCurrentId;
    _vidCurrentId = null;
    if (_kvHideTimer) { clearTimeout(_kvHideTimer); _kvHideTimer = null; }
    const v = document.querySelector('#pdf-canvas-container video');
    if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {} }
    if (_vidObjUrl) { try { URL.revokeObjectURL(_vidObjUrl); } catch (e) {} _vidObjUrl = null; }
    try {
        if (closingId && 'serviceWorker' in navigator && navigator.serviceWorker.controller) {
            navigator.serviceWorker.controller.postMessage({ type: 'VID_STOP', id: closingId });
        }
    } catch (e) {}
    try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
}

/** The Gatekeeper puts its reason code under data.code; accept either place. */
function _vidDenied(res) {
    const code = res && (res.code || (res.data && res.data.code));
    _denyDocAccess(Object.assign({}, res || {}, { code: code }));
}

function openVideoByIndex(i) {
    const v = (_videosCache[currentTermKey] || [])[i];
    if (!v) return;
    attemptOpenVideo(v.fileId, v.title);
}

async function renderVideos() {
    const container = document.getElementById("quiz-form");

    let skeletonHTML = `
        <h2 style="text-align:center; margin-bottom:20px;">📺 Loading Videos...</h2>
        <div style="display:grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap:15px; padding:20px 0;">
    `;
    for (let i = 0; i < 4; i++) {
        skeletonHTML += `<div class="skeleton" style="height:180px; background:linear-gradient(90deg, #2b3a55 25%, #3e506e 50%, #2b3a55 75%); background-size:200% 100%; animation:shimmer 1.5s infinite; border-radius:10px;"></div>`;
    }
    skeletonHTML += `</div>`;
    container.innerHTML = skeletonHTML;
    document.getElementById("result").innerHTML = "";

    currentQuizType = 'videos';
    updateProgress(0, 0);

    try {
        let videos = await _fetchVideosForTerm(currentTermKey, currentCourse, currentTerm);
        if (videos === null) videos = _videosCache[currentTermKey] || null;   // offline: last known list
        if (videos === null) {
            container.innerHTML = `<div style="text-align:center; padding:20px; color:#dc3545;"><h3>⚠️ Connection Error</h3><p>Could not load videos.</p><button class="restart-button" onclick="renderVideos()">Try Again</button> <button class="restart-button" onclick="exitQuiz()">Back to Menu</button></div>`;
            return;
        }
        applyModeAvailability();

        if (videos.length === 0 && (_videosLocked[currentTermKey] || 0) > 0) {   // hidden from free users: count only
            container.innerHTML = _lockedLibraryHtml('📺', currentCourse + ' Videos', _videosLocked[currentTermKey], 'video');
            return;
        }

        if (videos.length === 0) {
            container.innerHTML = `<div style="text-align:center; padding:30px;"><h3>📺 No Videos Yet</h3><p>No videos uploaded for this term.</p><button class="restart-button" onclick="exitQuiz()">Back to Menu</button></div>`;
            return;
        }

        let html = `<h2 style="text-align:center; margin-bottom:20px;">📺 ${_vidEsc(currentCourse)} Videos</h2>`;

        if (!hasFullAccess) {
            html += `
                <div style="background:#2b3a55; border-left:6px solid #ffc107; padding:15px; border-radius:8px; margin-bottom:20px;">
                    <p style="margin:0; color:#ffc107; font-weight:bold;">🔒 Preview Mode</p>
                    <p style="margin:5px 0 0 0; font-size:0.9em;">Videos are visible but locked. Unlock Full Access to watch them.</p>
                </div>`;
        }

        html += `<div style="display:grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap:15px; padding:20px 0;">`;

        videos.forEach((vid, i) => {
            const desc = String(vid.description || '');
            const shortDesc = desc.length > 80 ? desc.substring(0, 80) + '...' : desc;
            const lockIcon = hasFullAccess ? "▶️ Play" : "🔒 Locked";
            const lockColor = hasFullAccess ? "#28a745" : "#dc3545";
            const cardOpacity = hasFullAccess ? "1" : "0.75";

            html += `
            <div class="doc-card" onclick="openVideoByIndex(${i})"
                 style="background:#2b3a55; padding:15px; border-radius:10px; border-left:5px solid ${lockColor};
                        cursor:pointer; transition:0.3s; box-shadow: 0 4px 8px rgba(0,0,0,0.2); opacity:${cardOpacity};">

                <div style="width:100%; height:140px; background:linear-gradient(135deg, #1b263b, #0d1b2a); border-radius:8px; margin-bottom:12px; overflow:hidden; display:flex; align-items:center; justify-content:center; border:1px solid #3e506e; position:relative;">
                    <img src="https://drive.google.com/thumbnail?id=${_vidEsc(vid.fileId)}&sz=w400"
                         data-thumb-id="${_vidEsc(vid.fileId)}"
                         alt="${_vidEsc(vid.title)}"
                         loading="lazy"
                         style="width:100%; height:100%; object-fit:cover; transition:0.3s;"
                         onerror="vidThumbFallback_(this, '🎥')">
                    <div style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; pointer-events:none;">
                        <span style="font-size:34px; color:#fff; background:rgba(0,0,0,0.55); width:56px; height:56px; border-radius:50%; display:flex; align-items:center; justify-content:center; padding-left:4px; box-sizing:border-box;">▶</span>
                    </div>
                    <div style="position:absolute; bottom:6px; right:8px; background:rgba(0,0,0,0.7); padding:2px 10px; border-radius:12px; font-size:9px; color:#fff; text-transform:uppercase; letter-spacing:0.5px;">VIDEO</div>
                </div>

                <div style="font-size:0.7em; text-transform:uppercase; color:${lockColor}; font-weight:bold; letter-spacing:1px; margin-bottom:5px;">${_vidEsc(vid.topic || 'General')}</div>
                <div style="font-size:1.1em; font-weight:bold; color:white; margin-bottom:8px; line-height:1.3;">${_vidEsc(vid.title)}</div>
                <div style="font-size:0.85em; color:#a0a8b4; margin-bottom:10px;">${_vidEsc(shortDesc)}</div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin-top:10px; border-top:1px solid #3e506e; padding-top:10px;">
                    <span style="background:#0d1b2a; padding:2px 8px; border-radius:4px; font-size:0.7em; color:#fff;">VIDEO • ${_vidEsc(vid.size || 'Unknown')}</span>
                    <span style="color:${lockColor}; font-size:0.9em; font-weight:bold;">${lockIcon}</span>
                </div>
            </div>`;
        });
        html += `</div>`;
        html += `<div style="text-align:center; margin-top:20px;"><button class="restart-button" onclick="exitQuiz()">⬅ Back to Menu</button></div>`;
        container.innerHTML = html;

    } catch (e) {
        container.innerHTML = `<div style="text-align:center; padding:20px; color:#dc3545;"><h3>⚠️ Connection Error</h3><p>Could not load videos.</p><button class="restart-button" onclick="renderVideos()">Try Again</button></div>`;
    }
}

// ── Service-worker glue ──────────────────────────────────────────────────────
/** script.js is its own service worker: find this file's URL. */
function _vidSwUrl() {
    const me = document.currentScript && document.currentScript.src;
    if (me) { _vidSwUrl._u = me; return me; }
    if (_vidSwUrl._u) return _vidSwUrl._u;
    const tags = document.querySelectorAll('script[src]');
    for (let i = 0; i < tags.length; i++) {
        if (/(^|\/)script\.js(\?|#|$)/.test(tags[i].getAttribute('src'))) return (_vidSwUrl._u = tags[i].src);
    }
    return (_vidSwUrl._u = new URL('script.js', location.href).href);
}
if (!_IS_SW && document.currentScript) _vidSwUrl._u = document.currentScript.src;

/** Resolves once the given worker is activated; rejects when it fails or takes too long. */
function _vidWaitActivated(sw, ms) {
    return new Promise(function (resolve, reject) {
        if (!sw) { reject(new Error('no worker')); return; }
        if (sw.state === 'activated') { resolve(); return; }
        const t = setTimeout(function () { reject(new Error('worker activation timed out')); }, ms);
        sw.addEventListener('statechange', function () {
            if (sw.state === 'activated') { clearTimeout(t); resolve(); }
            else if (sw.state === 'redundant') { clearTimeout(t); reject(new Error('worker install failed')); }
        });
    });
}

async function _vidRegisterOnce() {
    const swUrl = _vidSwUrl();
    let reg = await navigator.serviceWorker.getRegistration();
    const ours = reg && reg.active && reg.active.scriptURL.split('?')[0] === swUrl.split('?')[0];
    if (!ours) {
        if (!navigator.onLine) throw new Error('offline and worker not installed');
        reg = await navigator.serviceWorker.register(swUrl, { updateViaCache: 'none' });
    } else if (navigator.onLine) {
        reg.update().catch(function () {});   // pick up fixes to script.js in the background
    }
    await _vidWaitActivated(reg.active || reg.waiting || reg.installing, 20000);
    reg = (await navigator.serviceWorker.getRegistration()) || reg;
    if (!navigator.serviceWorker.controller) {
        // the page was opened before the worker existed: ask it to take control now
        const target = reg.active;
        const got = new Promise(function (res) {
            const t = setTimeout(res, 6000);
            navigator.serviceWorker.addEventListener('controllerchange', function () { clearTimeout(t); res(); }, { once: true });
        });
        if (target) target.postMessage({ type: 'VID_CLAIM' });
        await got;
    }
    if (!navigator.serviceWorker.controller) throw new Error('worker is not controlling this page');
    return reg;
}

async function _vidEnsureSW() {
    if (!('serviceWorker' in navigator) || !('caches' in window) || !window.isSecureContext) return false;
    let reg = null;
    try {
        try { reg = await _vidRegisterOnce(); }
        catch (e1) {
            console.warn('[VIDEO] worker start failed, retrying clean:', e1);
            if (!navigator.onLine) throw e1;
            // v1.8: remove only THIS app's registration. github.io serves many projects from one origin, and
            // unregistering everything would also remove the other projects' workers.
            const myScope = new URL('./', _vidSwUrl()).href;
            const all = await navigator.serviceWorker.getRegistrations();
            for (let k = 0; k < all.length; k++) { if (all[k].scope !== myScope) continue; try { await all[k].unregister(); } catch (e) {} }
            reg = await _vidRegisterOnce();
        }
        _vidReg = reg;
        if (!_vidMsgBound) {
            _vidMsgBound = true;
            navigator.serviceWorker.addEventListener('message', function (ev) {
                const d = ev.data || {};
                if (!d.type || String(d.type).indexOf('VID_') !== 0 || d.id !== _vidCurrentId) return;
                if (d.type === 'VID_FILL') _vidOnFill(d);
                else if (d.type === 'VID_FAIL') _vidOnFail(d.reply);
            });
        }
        return true;
    } catch (e) {
        console.warn('[VIDEO] service worker unavailable:', e);
        return false;
    }
}

function _vidKey(path) { return new URL(path, _vidReg.scope).href; }

/** What is saved on this device for a video: { total, have, count } or null. */
async function _vidSavedInfo(fileId) {
    try {
        const cache = await caches.open(_VID_CACHE);
        const mr = await cache.match(_vidKey('__kmeta__/' + encodeURIComponent(fileId)));
        if (!mr) return null;
        const meta = await mr.json();
        const prefix = _vidKey('__kchunk__/' + encodeURIComponent(fileId) + '/');
        const have = (await cache.keys()).filter(function (r) { return r.url.indexOf(prefix) === 0; }).length;
        return { total: meta.total, have: have, count: Math.ceil(meta.total / _VID_CHUNK) };
    } catch (e) { return null; }
}

function _vidSendCtx(fileId, ctx) {
    return new Promise(function (resolve) {
        try {
            const ch = new MessageChannel();
            const t = setTimeout(function () { resolve(false); }, 2000);
            ch.port1.onmessage = function () { clearTimeout(t); resolve(true); };
            navigator.serviceWorker.controller.postMessage({ type: 'VID_CTX', id: fileId, ctx: ctx }, [ch.port2]);
        } catch (e) { resolve(false); }
    });
}

function _vidOnFill(d) {
    const el = document.querySelector('#pdf-canvas-container .kv-save');
    if (!d.count) return;
    if (d.done >= d.count) {
        if (el) { el.textContent = '✅ Saved offline'; el.title = 'This video plays without internet'; }
        if (!_vidOnFill.toasted || _vidOnFill.toasted !== d.id) {
            _vidOnFill.toasted = d.id;
            showAppNotification("✅ Saved. This video now plays offline.", "info", 2500);
            _ensurePersistentStorage().then(function (persisted) { if (!persisted) setTimeout(_offlineTipOnce, 3000); });
        }
    } else if (el) {
        el.textContent = '⬇ ' + Math.floor((d.done / d.count) * 100) + '%';
        el.title = 'Saving for offline use';
    }
}

function _vidOnFail(reply) {
    if (_vidFailHandled || !_vidCurrentId) return;
    const code = reply && (reply.code || (reply.data && reply.data.code));
    if (_isDefinitiveDenial(reply) || code === 'DRIVE_UNAVAILABLE') {
        _vidFailHandled = true;
        _vidDenied(reply);
    }
    // anything else: the player shows its own "Tap to retry" message when the stream breaks
}

// ── Built-in player (no external library) ────────────────────────────────────
function _kvInjectStyle() {
    if (document.getElementById('kv-style')) return;
    const st = document.createElement('style');
    st.id = 'kv-style';
    st.textContent = `
    /* ===== Wrapper ===== */
    .kv-wrap { position:relative; width:100%; background:#0d1b2a; border-radius:8px; overflow:hidden;
               user-select:none; -webkit-user-select:none; outline:none;
               font-family:inherit; display:flex; flex-direction:column; }
    html.kv-lock, html.kv-lock body { overflow:hidden; }

    /* ===== Stage (the video area) ===== */
    .kv-stage { position:relative; background:#000; min-height:200px; }
    .kv-stage video { display:block; width:100%; max-height:70vh; background:#000; vertical-align:bottom; }

    /* Center play button + spinner (the only non-bar overlay on the video) */
    .kv-center { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; pointer-events:none; }
    .kv-big { pointer-events:auto; width:68px; height:68px; border-radius:50%; border:0;
              background:rgba(13,27,42,.7); color:#fff; font-size:28px; line-height:1;
              display:flex; align-items:center; justify-content:center; cursor:pointer;
              padding:0 0 0 4px; backdrop-filter:blur(8px);
              transition:transform .15s, background .15s; }
    .kv-big:hover { background:rgba(114,239,221,.9); color:#0d1b2a; transform:scale(1.05); }
    .kv-spin { position:absolute; width:46px; height:46px;
               border:4px solid rgba(255,255,255,.25); border-top-color:#72efdd;
               border-radius:50%; animation:kvspin .8s linear infinite; }
    @keyframes kvspin { to { transform:rotate(360deg); } }

    /* ===== Seek bar — the ONLY overlay on the video ===== */
    .kv-progress { position:absolute; left:0; right:0; bottom:0; height:24px;
                   display:flex; align-items:flex-end; padding:0;
                   transition:height .15s ease, background .15s ease; cursor:pointer; }
    .kv-progress:hover { height:34px; background:linear-gradient(transparent,rgba(0,0,0,.35)); }
    .kv-track { position:relative; width:100%; height:4px; background:rgba(255,255,255,.2);
                transition:height .12s ease; }
    .kv-progress:hover .kv-track { height:6px; }
    .kv-buf    { position:absolute; left:0; top:0; bottom:0; width:0;
                 background:rgba(255,255,255,.4); transition:width .2s; }
    .kv-played { position:absolute; left:0; top:0; bottom:0; width:0;
                 background:#72efdd; transition:width .08s; }
    .kv-range  { position:absolute; inset:0; width:100%; height:100%; margin:0; padding:0;
                 background:transparent; -webkit-appearance:none; appearance:none;
                 cursor:pointer; opacity:0; }

    /* ===== Controls BELOW the video ===== */
    .kv-controls { display:flex; align-items:center; gap:4px; padding:10px 12px;
                   background:#0d1b2a; border-top:1px solid #2b3a55; color:#e0e6ed;
                   flex-wrap:wrap; justify-content:center; transition:opacity .25s; }
    .kv-btn { background:transparent; border:0; color:#e0e6ed; height:40px; min-width:40px;
              padding:0 10px; border-radius:8px; font-size:15px; font-weight:600;
              cursor:pointer; display:inline-flex; align-items:center; justify-content:center;
              transition:background .15s, color .15s, transform .1s; font-family:inherit;
              line-height:1; box-shadow:none; margin:0; }
    .kv-btn:hover        { background:rgba(114,239,221,.12); color:#72efdd; }
    .kv-btn:active       { background:rgba(114,239,221,.22); transform:scale(.96); }
    .kv-btn.kv-primary   { background:#72efdd; color:#0d1b2a; width:44px; height:44px;
                           border-radius:50%; padding:0; font-size:16px; }
    .kv-btn.kv-primary:hover  { background:#5ddcce; color:#0d1b2a; }
    .kv-btn.kv-primary:active { transform:scale(.94); }
    .kv-btn.kv-txt       { font-size:12px; min-width:46px; padding:0 6px; letter-spacing:.3px; }
    .kv-time { flex:1; text-align:center; font-size:13px; color:#a0a8b4;
               font-variant-numeric:tabular-nums; white-space:nowrap; padding:0 8px; min-width:90px; }
    .kv-save { font-size:11px; color:#72efdd; padding:0 6px; white-space:nowrap; font-weight:600; }

    /* Error message overlay */
    .kv-msg { position:absolute; inset:0; display:none; flex-direction:column; align-items:center;
              justify-content:center; gap:12px; background:rgba(13,27,42,.85); color:#fff;
              text-align:center; padding:20px; font-size:15px; backdrop-filter:blur(4px); }
    .kv-msg button { background:#72efdd; color:#0d1b2a; border:0; border-radius:8px;
                     padding:10px 20px; font-weight:700; cursor:pointer; font-size:15px; }
    .kv-msg button:hover { background:#5ddcce; }

    /* ===== FULLSCREEN — controls become an overlay (there is no "below" in fullscreen) ===== */
    .kv-wrap:fullscreen, .kv-wrap.kv-max {
        position:fixed; inset:0; width:100vw; height:100vh; height:100dvh;
        z-index:2147483000; border-radius:0; background:#000;
    }
    .kv-wrap:-webkit-full-screen { width:100%; height:100%; border-radius:0; background:#000; }
    .kv-wrap:fullscreen .kv-stage, .kv-wrap.kv-max .kv-stage {
        flex:1; min-height:0; height:100%; display:flex; align-items:center; justify-content:center;
    }
    .kv-wrap:-webkit-full-screen .kv-stage { flex:1; min-height:0; height:100%; display:flex; align-items:center; justify-content:center; }
    .kv-wrap:fullscreen .kv-stage video, .kv-wrap.kv-max .kv-stage video {
        width:100%; height:100%; max-height:none; object-fit:contain;
    }
    .kv-wrap:-webkit-full-screen .kv-stage video { width:100%; height:100%; max-height:none; object-fit:contain; }
    .kv-wrap:fullscreen .kv-controls, .kv-wrap.kv-max .kv-controls {
        position:absolute; left:0; right:0; bottom:28px;
        background:linear-gradient(transparent, rgba(0,0,0,.85));
        border-top:none; padding:24px 16px 10px; flex-wrap:nowrap;
    }
    .kv-wrap:-webkit-full-screen .kv-controls {
        position:absolute; left:0; right:0; bottom:28px;
        background:linear-gradient(transparent, rgba(0,0,0,.85));
        border-top:none; padding:24px 16px 10px; flex-wrap:nowrap;
    }
    /* Rotated-landscape fallback: used on touch devices that cannot lock the screen orientation
       (iPhone Safari, in-app browsers). The maximized player is turned 90deg so the video fills
       the phone held upright; it un-rotates the moment the phone is physically turned sideways. */
    .kv-wrap.kv-max.kv-rot, .kv-wrap:fullscreen.kv-rot {
        inset:auto; top:0; left:100vw; right:auto; bottom:auto;
        width:100vh; width:100dvh; height:100vw; height:100dvw;
        transform-origin:0 0; transform:rotate(90deg);
    }
    .kv-wrap:fullscreen.kv-hide .kv-controls,
    .kv-wrap.kv-max.kv-hide .kv-controls        { opacity:0; pointer-events:none; }
    .kv-wrap:fullscreen.kv-hide .kv-progress,
    .kv-wrap.kv-max.kv-hide .kv-progress        { opacity:0; }
    .kv-wrap:fullscreen.kv-hide, .kv-wrap.kv-max.kv-hide { cursor:none; }

    /* ===== Mobile ===== */
    @media (max-width:480px) {
        .kv-controls { padding:8px 6px; gap:2px; }
        .kv-btn { height:38px; min-width:38px; padding:0 6px; font-size:14px; }
        .kv-btn.kv-txt { font-size:11px; min-width:40px; }
        .kv-btn.kv-primary { width:42px; height:42px; font-size:15px; }
        .kv-time { font-size:12px; min-width:80px; padding:0 4px; }
        .kv-save { font-size:10px; padding:0 4px; }
    }
    `;
    document.head.appendChild(st);
}

function _kvFmt(s) {
    if (!isFinite(s) || s < 0) s = 0;
    s = Math.floor(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
}

/** Put a video on screen with the built-in controls. src = stream URL or blob URL. */
function _mountVideoPlayer(src, title, opts) {
    opts = opts || {};
    const container = document.getElementById('pdf-canvas-container');
    const loader = document.getElementById('doc-loader-overlay');
    if (!container) return null;
    _kvInjectStyle();
    container.innerHTML = '';
    if (typeof _docProgressStop === 'function') { try { _docProgressStop(); } catch (e) {} }

    const wrap = document.createElement('div');
    wrap.className = 'kv-wrap';
    wrap.tabIndex = 0;
    wrap.innerHTML = `
        <div class="kv-stage">
            <video playsinline webkit-playsinline preload="auto" disablepictureinpicture controlslist="nodownload noremoteplayback"></video>
            <div class="kv-center"><div class="kv-spin"></div><button type="button" class="kv-big" aria-label="Play">▶</button></div>
            <div class="kv-progress">
                <div class="kv-track"><div class="kv-buf"></div><div class="kv-played"></div></div>
                <input class="kv-range" type="range" min="0" max="1000" value="0" step="1" aria-label="Seek">
            </div>
            <div class="kv-msg"><div class="kv-msg-text"></div><button type="button">Try again</button></div>
        </div>
        <div class="kv-controls" role="group" aria-label="Video controls">
            <button type="button" class="kv-btn kv-primary" data-k="play" aria-label="Play or pause">▶</button>
            <button type="button" class="kv-btn kv-txt" data-k="back" aria-label="Back 10 seconds">−10s</button>
            <button type="button" class="kv-btn kv-txt" data-k="fwd"  aria-label="Forward 10 seconds">+10s</button>
            <span class="kv-time">0:00 / 0:00</span>
            <span class="kv-save"></span>
            <button type="button" class="kv-btn kv-txt" data-k="speed" aria-label="Playback speed">1×</button>
            <button type="button" class="kv-btn" data-k="mute" aria-label="Mute">🔊</button>
            <button type="button" class="kv-btn" data-k="fs"   aria-label="Fullscreen" title="Fullscreen">⤢</button>
        </div>`;

    const v = wrap.querySelector('video');
    const q = function (sel) { return wrap.querySelector(sel); };
    const big = q('.kv-big'), spin = q('.kv-spin'), range = q('.kv-range'), bufEl = q('.kv-buf'),
          playedEl = q('.kv-played'), timeEl = q('.kv-time'), saveEl = q('.kv-save'), msgEl = q('.kv-msg');
    const btn = function (k) { return wrap.querySelector('[data-k="' + k + '"]'); };
    let dragging = false, started = false;
    const rates = [1, 1.25, 1.5, 2, 0.75];
    let rateIdx = 0;

    if (opts.demo) saveEl.style.display = 'none';
    if (opts.savedFull) saveEl.textContent = '✅ Saved offline';

    const dur = function () { return isFinite(v.duration) ? v.duration : 0; };
    function refresh() {
        const d = dur(), t = v.currentTime || 0;
        if (!dragging) timeEl.textContent = _kvFmt(t) + ' / ' + _kvFmt(d);
        playedEl.style.width = (d ? (t / d) * 100 : 0) + '%';
        if (!dragging) range.value = d ? Math.round((t / d) * 1000) : 0;
        let buffEnd = 0;
        for (let i = 0; i < v.buffered.length; i++) {
            if (v.buffered.start(i) <= t + 0.5 && v.buffered.end(i) >= t) { buffEnd = v.buffered.end(i); break; }
        }
        bufEl.style.width = (d ? Math.min(100, (buffEnd / d) * 100) : 0) + '%';
    }
    function syncPlay() {
        const playing = !v.paused && !v.ended;
        btn('play').textContent = playing ? '⏸' : '▶';
        big.textContent = v.ended ? '↻' : '▶';
        big.style.display = playing ? 'none' : 'flex';
    }
    function isMax() {
        const d = document;
        return !!(d.fullscreenElement || d.webkitFullscreenElement) || wrap.classList.contains('kv-max');
    }
    // Auto-hide is a FULLSCREEN-ONLY behaviour: in normal mode the controls live
    // below the video and must stay visible.
    function showControls() {
        wrap.classList.remove('kv-hide');
        if (_kvHideTimer) clearTimeout(_kvHideTimer);
        if (!v.paused && !v.ended && isMax()) {
            _kvHideTimer = setTimeout(function () { wrap.classList.add('kv-hide'); }, 3000);
        }
    }
    function play()   { const p = v.play(); if (p && p.catch) p.catch(function () {}); }
    function toggle() { if (v.ended) v.currentTime = 0; if (v.paused) play(); else v.pause(); }
    function skip(d)  { const t = (v.currentTime || 0) + d; v.currentTime = Math.max(0, dur() ? Math.min(dur(), t) : t); showControls(); }

    // ── Orientation: maximize turns the screen to landscape, minimize turns it back ──
    // 1) Real screen lock (Android Chrome etc.) works only inside true fullscreen.
    // 2) Where that is unavailable or refused (iPhone Safari, CSS-maximized fallback) a touch device
    //    held upright gets a CSS-rotated player (.kv-rot) instead, so the result looks the same.
    let orientLocked = false;
    function applyRot() {
        if (!wrap.isConnected) {
            window.removeEventListener('resize', applyRot);
            window.removeEventListener('orientationchange', applyRot);
            return;
        }
        let touch = false, portrait = window.innerHeight > window.innerWidth;
        try { touch = window.matchMedia('(pointer: coarse)').matches; } catch (e) {}
        wrap.classList.toggle('kv-rot', isMax() && touch && portrait && !orientLocked);
    }
    function lockLandscape() {
        let p = null;
        try { if (screen.orientation && screen.orientation.lock) p = screen.orientation.lock('landscape'); } catch (e) { p = null; }
        if (!p || !p.then) { orientLocked = false; applyRot(); return; }
        p.then(function () { orientLocked = true; applyRot(); })
         .catch(function () { orientLocked = false; applyRot(); });
    }
    function unlockOrientation() {
        orientLocked = false;
        try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
        wrap.classList.remove('kv-rot');
    }
    window.addEventListener('resize', applyRot);
    window.addEventListener('orientationchange', applyRot);

    function syncMax() {
        const m = isMax(), b = btn('fs');
        if (!b) return;
        b.textContent = m ? '⤡' : '⤢';
        b.setAttribute('aria-label', m ? 'Minimize' : 'Fullscreen');
        b.title = m ? 'Minimize' : 'Fullscreen';
        if (!m && wrap.isConnected) unlockOrientation();   // left fullscreen (button, Esc or system gesture): turn back
    }
    function toggleFs() {
        const d = document, fsEl = d.fullscreenElement || d.webkitFullscreenElement;
        if (fsEl) { (d.exitFullscreen || d.webkitExitFullscreen).call(d); return; }
        if (wrap.classList.contains('kv-max')) {              // minimize the CSS-maximized fallback
            wrap.classList.remove('kv-max');
            d.documentElement.classList.remove('kv-lock');
            unlockOrientation();
            syncMax();
            return;
        }
        let p;
        const cssMax = function () {
            // Own maximized layout (keeps OUR controls and the minimize button) + landscape.
            wrap.classList.add('kv-max');
            d.documentElement.classList.add('kv-lock');
            syncMax();
            lockLandscape();          // refused outside real fullscreen -> rotated fallback takes over
        };
        try {
            if (wrap.requestFullscreen) p = wrap.requestFullscreen();
            else if (wrap.webkitRequestFullscreen) p = wrap.webkitRequestFullscreen();
            else { cssMax(); return; }
        } catch (e) { cssMax(); return; }
        Promise.resolve(p).then(lockLandscape).catch(cssMax);
    }
    document.addEventListener('fullscreenchange', syncMax);
    document.addEventListener('webkitfullscreenchange', syncMax);

    function showError(text) {
        spin.style.display = 'none';
        q('.kv-msg-text').textContent = text;
        msgEl.style.display = 'flex';
    }

    big.onclick      = toggle;
    btn('play').onclick  = toggle;
    btn('back').onclick  = function () { skip(-10); };
    btn('fwd').onclick   = function () { skip(10); };
    btn('speed').onclick = function () {
        rateIdx = (rateIdx + 1) % rates.length;
        v.playbackRate = rates[rateIdx];
        btn('speed').textContent = rates[rateIdx] + '×';
        showControls();
    };
    btn('mute').onclick  = function () { v.muted = !v.muted; btn('mute').textContent = v.muted ? '🔇' : '🔊'; showControls(); };
    btn('fs').onclick    = toggleFs;

    // Clicking the video: in fullscreen-with-hidden-controls the first tap restores
    // the controls; otherwise it toggles play. In normal mode the cursor is fine.
    v.addEventListener('click', function () {
        if (isMax() && wrap.classList.contains('kv-hide')) { showControls(); return; }
        toggle();
    });
    v.addEventListener('dblclick', toggleFs);
    v.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    range.addEventListener('input', function () {
        dragging = true;
        const d = dur();
        if (d) timeEl.textContent = _kvFmt((range.value / 1000) * d) + ' / ' + _kvFmt(d);
        showControls();
    });
    range.addEventListener('change', function () {
        const d = dur();
        if (d) { v.currentTime = (range.value / 1000) * d; spin.style.display = 'block'; }
        dragging = false;
    });
    wrap.addEventListener('keydown', function (e) {
        const k = e.key;
        if (k === ' ' || k === 'k') { e.preventDefault(); toggle(); }
        else if (k === 'ArrowLeft') { e.preventDefault(); skip(-5); }
        else if (k === 'ArrowRight') { e.preventDefault(); skip(5); }
        else if (k === 'f') { e.preventDefault(); toggleFs(); }
        else if (k === 'm') { e.preventDefault(); btn('mute').click(); }
    });
    wrap.addEventListener('pointermove', showControls);
    wrap.addEventListener('touchstart', showControls, { passive: true });

    ['timeupdate', 'progress', 'durationchange', 'loadedmetadata', 'seeked'].forEach(function (ev) { v.addEventListener(ev, refresh); });
    ['play', 'pause', 'ended'].forEach(function (ev) { v.addEventListener(ev, function () { syncPlay(); showControls(); }); });
    v.addEventListener('waiting', function () { spin.style.display = 'block'; });
    ['playing', 'canplay', 'seeked'].forEach(function (ev) { v.addEventListener(ev, function () { spin.style.display = 'none'; }); });
    v.addEventListener('playing', function () {
        if (started) return;
        started = true;
        logAnalyticsEvent('video_view', `Watched: ${title}`);
        if (opts.onFirstPlay) opts.onFirstPlay();
    });
    v.addEventListener('error', function () {
        if (!v.getAttribute('src') || !_vidCurrentId) return;   // the viewer is closing: ignore
        showError('⚠️ Connection problem. The video stopped loading.');
    });
    msgEl.querySelector('button').onclick = function () {
        const t = v.currentTime || 0;
        msgEl.style.display = 'none';
        spin.style.display = 'block';
        v.src = src;
        v.load();
        v.addEventListener('loadedmetadata', function once() {
            v.removeEventListener('loadedmetadata', once);
            try { v.currentTime = t; } catch (e) {}
            play();
        });
    };

    container.appendChild(wrap);
    if (loader) loader.style.display = 'none';
    spin.style.display = 'block';
    syncPlay();
    v.src = src;
    v.load();
    play();                                   // autoplay may be blocked: the big ▶ stays on screen
    try { wrap.focus({ preventScroll: true }); } catch (e) {}
    return v;
}

/** Fallback path: play a finished Blob. */
function _playVideoBlob(blob, title, demo) {
    _vidRelease();
    _vidObjUrl = URL.createObjectURL(blob);
    _mountVideoPlayer(_vidObjUrl, title, { savedFull: !demo, demo: !!demo });
}

/** Normal path: stream through the built-in service worker. Returns false when the worker could not be primed. */
async function _playVideoStream(fileId, title, sessionPayload, offline) {
    const ctx = { u: APPS_SCRIPT_URL, c: sessionPayload.code, e: sessionPayload.email, d: sessionPayload.device_fp };
    if (!(await _vidSendCtx(fileId, ctx))) return false;
    if (_vidCurrentId !== fileId) return true;   // closed while preparing
    const src = new URL('__kvid__/' + encodeURIComponent(fileId) + '.mp4', _vidReg.scope).href;
    const info = await _vidSavedInfo(fileId);
    const complete = !!(info && info.count && info.have >= info.count);
    _mountVideoPlayer(src, title, {
        savedFull: complete,
        onFirstPlay: function () {
            // keep downloading ahead (and saving) while the student watches
            if (!offline && !complete && navigator.serviceWorker.controller) {
                navigator.serviceWorker.controller.postMessage({ type: 'VID_FILL', id: fileId });
            }
        }
    });
    return true;
}

/**
 * Download a video through the Gatekeeper in chunks (first chunk alone, the rest 3 at a time).
 * Returns { success:true, blob } or the Gatekeeper's failure reply. Throws AbortError when cancelled.
 */
async function _downloadVideoChunks(fileId, sessionPayload, signal) {
    const CHUNK = 3 * 1024 * 1024, PARALLEL = 3, RETRIES = 3;

    async function fetchChunk(start) {
        let last = null;
        for (let a = 0; a < RETRIES; a++) {
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
            try {
                const res = await fetch(APPS_SCRIPT_URL, {
                    method: 'POST',
                    headers: { "Content-Type": "text/plain;charset=utf-8" },
                    body: JSON.stringify({ action: 'get_video_chunk', file_id: fileId, start: start, length: CHUNK, session: sessionPayload }),
                    signal: signal
                });
                const j = await res.json();
                if (j && j.success && j.data && typeof j.data.base64 === 'string') return j;
                last = j;
                const code = j && (j.code || (j.data && j.data.code));
                if (_isDefinitiveDenial(j) || code === 'DRIVE_UNAVAILABLE') return j;   // retrying will not change the answer
            } catch (e) {
                if (e && e.name === 'AbortError') throw e;
                last = { success: false, message: 'Network error' };
            }
            await new Promise(function (r) { setTimeout(r, 800 * (a + 1)); });
        }
        return last || { success: false, message: 'Download failed' };
    }

    _docProgressStart();
    const first = await fetchChunk(0);
    if (!(first && first.success && first.data)) return first;

    const total = first.data.total;
    if (!total || total > _VID_MAX_BYTES) return { success: false, message: 'Video unavailable: file is too large for this device.' };
    const mime = first.data.mimeType || 'video/mp4';
    const count = Math.ceil(total / CHUNK);
    const parts = new Array(count);

    _docProg.total = total;
    _docProg.stage = 'transfer';
    function keep(i, b64) {
        const bytes = _b64ToBytes(b64);
        parts[i] = bytes;
        _docProg.got += bytes.length;
    }
    keep(0, first.data.base64);

    let next = 1, failure = null;
    async function worker() {
        while (!failure) {
            const i = next++;
            if (i >= count) return;
            const r = await fetchChunk(i * CHUNK);
            if (!(r && r.success && r.data)) { failure = r || { success: false, message: 'Download failed' }; return; }
            keep(i, r.data.base64);
        }
    }
    const workers = [];
    for (let w = 0; w < Math.min(PARALLEL, count - 1); w++) workers.push(worker());
    await Promise.all(workers);
    if (failure) return failure;

    let got = 0;
    for (let i = 0; i < count; i++) { if (!parts[i]) return { success: false, message: 'Download incomplete' }; got += parts[i].length; }
    if (got !== total) return { success: false, message: 'Download incomplete. Please try again.' };

    return { success: true, blob: new Blob(parts, { type: mime }) };
}

/** Server check before a saved copy is used. true = go ahead; false = the UI was already handled. */
async function _vidVerifyOnline(fileId, sessionPayload) {
    const lt = document.getElementById('doc-loader-text');
    if (lt) lt.textContent = 'Verifying access...';
    let allowed = false, timedOut = false;
    const vctl = new AbortController();
    _docAbort = vctl;
    const vtimer = setTimeout(() => { timedOut = true; vctl.abort(); }, 8000);
    try {
        const vres = await fetch(APPS_SCRIPT_URL, {
            method: 'POST',
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({ action: 'verify_video_access', file_id: fileId, session: sessionPayload }),
            signal: vctl.signal
        });
        const vdata = await vres.json();
        if (vdata.success) allowed = true;
        else if (_isDefinitiveDenial(vdata)) { _vidDenied(vdata); return false; }
        else allowed = await _localExpiryValid();
    } catch (e) {
        if (e && e.name === 'AbortError' && !timedOut) return false;      // the student closed the viewer
        allowed = await _localExpiryValid();
    } finally { clearTimeout(vtimer); }
    if (!allowed) {
        closeDocViewer();
        showLeaseExpired();
        return false;
    }
    return true;
}

/** Fallback path: download everything first, save a Blob, then play. */
async function _vidDownloadThenPlay(fileId, title, sessionPayload, key) {
    const lt = () => document.getElementById('doc-loader-text');
    const _vMeta = (_videosCache[currentTermKey] || []).find(x => String(x.fileId) === String(fileId));
    const _vSize = _vMeta && _vMeta.size ? ' (' + _vMeta.size + ')' : '';
    if (lt()) lt().textContent = 'Downloading securely' + _vSize + '. Keep this window open: the video plays when the download finishes and is saved for offline use.';
    _docAbort = new AbortController();
    const myAbort = _docAbort;
    const result = await _downloadVideoChunks(fileId, sessionPayload, myAbort.signal);
    if (myAbort.signal.aborted) return;   // viewer closed / another file opened meanwhile

    if (result && result.success && result.blob) {
        _docProgressFinish();
        _playVideoBlob(result.blob, title);
        const saved = await saveDocOffline(key, result.blob);
        const quota = !saved && _lastOfflineError && (_lastOfflineError.name === 'QuotaExceededError' || /quota/i.test(String(_lastOfflineError.message || '')));
        if (saved) {
            const persisted = await _ensurePersistentStorage();
            showAppNotification("✅ Saved. This video now plays offline.", "info", 2500);
            if (!persisted) setTimeout(_offlineTipOnce, 3000);
        } else {
            showAppNotification(quota
                ? "⚠️ Your phone is low on storage, so this video could not be saved for offline use."
                : "⚠️ This video could not be saved for offline use. It will download again next time.", "warning", 6000);
        }
    } else {
        _vidDenied(result);
    }
}

// Video access bouncer — same order as documents: instant viewer, local expiry when offline,
// server check before any saved copy is used, then stream (or download) through the Gatekeeper.
async function attemptOpenVideo(fileId, title) {
    if (!hasFullAccess) return _demoPlayVideo(fileId, title);

    const key = 'vid_' + fileId;
    const sessionPayload = { code: userCode, email: userEmail, device_fp: deviceFP || localStorage.getItem('device_fp') || 'unknown' };
    const loaderText = () => document.getElementById('doc-loader-text');

    showDocViewerLoading(title);
    _vidCurrentId = fileId;
    _vidFailHandled = false;
    if (loaderText()) loaderText().textContent = 'Preparing video...';

    const swReady = await _vidEnsureSW();
    if (_vidCurrentId !== fileId) return;   // the student closed the viewer or opened another video

    // ── OFFLINE: local expiry check, then a saved copy ──
    if (!navigator.onLine) {
        if (!(await _localExpiryValid())) {
            closeDocViewer();
            showLeaseExpired();
            return;
        }
        const legacy = await getOfflineDoc(key);
        if (legacy instanceof Blob) { _playVideoBlob(legacy, title); return; }
        const info = swReady ? await _vidSavedInfo(fileId) : null;
        if (info && info.count && info.have >= info.count && await _playVideoStream(fileId, title, sessionPayload, true)) return;
        closeDocViewer();
        showAppNotification("📡 You are offline and haven't saved this video yet.", "warning");
        return;
    }

    try {
        // ── ONLINE with something already saved: the server must still say yes ──
        const legacy = await getOfflineDoc(key);
        const info = swReady ? await _vidSavedInfo(fileId) : null;
        if (legacy instanceof Blob || info) {
            if (!(await _vidVerifyOnline(fileId, sessionPayload))) return;
            if (_vidCurrentId !== fileId) return;
            if (legacy instanceof Blob) { _playVideoBlob(legacy, title); return; }
        }

        // ── ONLINE: stream through the Gatekeeper (it checks access on the first chunk) ──
        if (swReady && await _playVideoStream(fileId, title, sessionPayload, false)) return;

        // ── The streaming player could not start: no download screen, just say why ──
        closeDocViewer();
        showAppNotification(swReady
            ? "⚠️ Could not start the video. Check your connection and try again."
            : "⚠️ Video player is still starting. Please refresh the page once (needs HTTPS) and open the video again.", "error", 6000);
    } catch (e) {
        if (e && e.name === 'AbortError') return;   // the student cancelled / closed the viewer
        closeDocViewer();
        showAppNotification("⚠️ Connection error. Could not load the video.", "error");
    }
}

// ============================================================
// === 4. SECURITY & AUTHENTICATION (GATEKEEPER) ===
// === v1.1 PATCH: three-reason session check + days_remaining tiers ===
// === All calls route to APPS_SCRIPT_URL → Gatekeeper backend ===
// ============================================================

async function checkAccessStatus() {
    const storedToken = localStorage.getItem(`token_${currentTermKey}`);
    const storedExpiry = localStorage.getItem(`expiry_${currentTermKey}`);
    const storedEmail = localStorage.getItem(`email_${currentTermKey}`);
    const storedCode = localStorage.getItem(`code_${currentTermKey}`);
    
    if (storedToken && storedExpiry && Date.now() < parseInt(storedExpiry) && storedEmail && storedCode) {
        userEmail = storedEmail;
        userCode = storedCode;
        enableFullAccessUI();
        // After enabling UI, fetch session status to update banner
        checkSessionStatus();
        // Start silent revalidation
        startSilentRevalidation();
        return;
    }
    enableDemoUI();
}

async function verifyCodeFromModal() {
    const userCodeInput = document.getElementById('access-code-input').value.trim();
    if (!userCodeInput) return kaeriAlert("Please enter a code.");
    const userEmailInput = await kaeriAskEmail("Enter the email you used to pay");
    if (!userEmailInput) return kaeriAlert("Email required for verification.");

    // Generate or retrieve device fingerprint
    deviceFP = localStorage.getItem('device_fp');
    if (!deviceFP) {
        deviceFP = navigator.userAgent + "_" + Math.random().toString(36).substring(7);
        localStorage.setItem('device_fp', deviceFP);
    }

    showAppNotification("🔍 Verifying with Server...", "info");

    try {
        const response = await fetch(APPS_SCRIPT_URL, {
            method: 'POST',
            redirect: "follow",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
                action: 'validate_access_code',   // Gatekeeper action
                code: userCodeInput,
                email: userEmailInput,
                device_fp: deviceFP,
                course: currentCourse,
                term: currentTerm
            })
        });

        const result = await response.json();

        if (result.success) {
            // Store session data
            const expiryTimestamp = result.data.expiry_timestamp;
            const sessionToken = result.data.session_token;
            localStorage.setItem(`token_${currentTermKey}`, sessionToken || "VALID");
            localStorage.setItem(`expiry_${currentTermKey}`, expiryTimestamp);
            localStorage.setItem(`email_${currentTermKey}`, userEmailInput);
            localStorage.setItem(`code_${currentTermKey}`, userCodeInput);
            
            userEmail = userEmailInput;
            userCode = userCodeInput;
            
            closePaymentModal();
            enableFullAccessUI();
            
            // Fetch session status and start silent revalidation
            checkSessionStatus();
            startSilentRevalidation();
            
            showAppNotification("✅ " + result.message, "success");
        } else {
            showAppNotification("❌ " + result.message, "error");
        }
    } catch (e) {
        showAppNotification("⚠️ Connection Error. Check internet.", "error");
    }
}

// ============================================================
// === NEW: Silent Revalidation & Session Status (GATEKEEPER) ===
// ============================================================

async function silentRevalidation() {
    if (!hasFullAccess || !userEmail || !userCode) return;
    const termKey = currentTermKey;
    
    try {
        const response = await fetch(APPS_SCRIPT_URL, {
            method: 'POST',
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
                action: 'silent_revalidation',   // Gatekeeper action
                email: userEmail,
                code: userCode,
                device_fp: deviceFP || localStorage.getItem('device_fp') || '',
                session_token: localStorage.getItem(`token_${currentTermKey}`) || ''
            })
        });
        const result = await response.json();
        if (result.success) _storeLease(result.data && result.data.lease, termKey);
        if (!result.success) {
            if (!_isDefinitiveSessionFailure(result.message)) {
                console.warn('Silent revalidation: server hiccup, keeping session', result.message);   // e.g. "Validation error"
                return;
            }
            // Session really invalid – log out
            handleSessionExpired(result.message);
        }
    } catch (e) {
        // Network error – ignore, but could optionally show a warning after several failures
        console.warn('Silent revalidation failed', e);
    }
}

async function checkSessionStatus() {
    if (!hasFullAccess || !userEmail || !userCode) return;
    
    try {
        const response = await fetch(APPS_SCRIPT_URL, {
            method: 'POST',
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify({
                action: 'check_session_status',   // Gatekeeper action
                email: userEmail,
                code: userCode
            })
        });
        const result = await response.json();
        
        if (!result.success) {
            // Session invalid — generic reason from server (but not an Apps Script hiccup such as "Status check failed")
            if (!_isDefinitiveSessionFailure(result.message)) {
                console.warn('Session status: server hiccup, keeping session', result.message);
                return;
            }
            handleSessionExpired(result.message);
            return;
        }
        
        const data = result.data;
        
        // ── three specific reasons for invalidity, each with its own message ──
        if (data.email_match === false) {
            handleSessionExpired('This code belongs to a different account.');
            return;
        }
        if (data.is_active === false) {
            handleSessionExpired('Your access has been revoked.');
            return;
        }
        if (data.is_expired === true) {
            handleSessionExpired('Your subscription has expired.');
            return;
        }
        
        // Update banner with expiry date
        if (data.expiry_date) {
            const expiryDate = new Date(data.expiry_date);
            updateModeBanner(`✅ FULL ACCESS (expires ${expiryDate.toLocaleDateString()})`);
            
            // Show notification with days remaining
            if (data.days_remaining !== null && data.days_remaining !== undefined) {
                const days = data.days_remaining;
                if (days > 0) {
                    showAppNotification(`ℹ️ Your license expires in ${days} day(s).`, 'info', 5000);
                } else if (days === 0) {
                    showAppNotification(`⚠️ Your license expires today!`, 'warning', 7000);
                }
            }
        }
    } catch (e) {
        console.warn('Session status check failed', e);
    }
}

function handleSessionExpired(message) {
    // Clear all stored session data
    localStorage.removeItem(`token_${currentTermKey}`);
    localStorage.removeItem(`expiry_${currentTermKey}`);
    localStorage.removeItem(`email_${currentTermKey}`);
    localStorage.removeItem(`code_${currentTermKey}`);
    localStorage.removeItem(`lease_${currentTermKey}`);
    hasFullAccess = false;
    userEmail = '';
    userCode = '';
    if (revalidationInterval) {
        clearInterval(revalidationInterval);
        revalidationInterval = null;
    }
    // Halt any document currently on screen and delete all offline copies
    closeDocViewer();
    clearOfflineDocs();
    // Drop the in-memory lists and the saved video list, then reload them for the demo view
    Object.keys(_docsCache).forEach(function (k) { delete _docsCache[k]; });
    Object.keys(_videosCache).forEach(function (k) { delete _videosCache[k]; });
    try { localStorage.removeItem('kaeri_videos_' + currentTermKey); } catch (e) {}
    if (currentCourse && currentTerm) {
        _loadDocsAvailability(currentTermKey, currentCourse, currentTerm);
        _loadVideosAvailability(currentTermKey, currentCourse, currentTerm);
    }
    enableDemoUI();
    showAppNotification(`⏳ ${message || 'Session expired. Please log in again.'}`, 'warning');
}

function startSilentRevalidation() {
    if (revalidationInterval) clearInterval(revalidationInterval);
    // Run every 5 minutes
    revalidationInterval = setInterval(silentRevalidation, KAERI_CONFIG.revalidationMs);
    // Also run once immediately after a short delay
    setTimeout(silentRevalidation, KAERI_CONFIG.revalidationWarmupMs);
}

// ============================================================
// === NEW: Silent Analytics Logging (GATEKEEPER) ===
// ============================================================

function logAnalyticsEvent(actionType, details) {
    // Fire and forget – user never sees this
    fetch(APPS_SCRIPT_URL, {
        method: 'POST',
        keepalive: true,
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({
            action: 'log_system_event',   // Gatekeeper action
            email: userEmail || (hasFullAccess ? 'full_access' : 'demo'),
            actionType: actionType,
            course: currentCourse,
            term: currentTerm,
            details: details,
            device_fp: deviceFP || localStorage.getItem('device_fp') || 'unknown'
        })
    }).catch(() => {}); // Silent failure
}

// ============================================================
// === MODIFIED: Demo Limit Function (Documents bypass) ===
// ============================================================

// The existing payment window opens underneath; closing this card reveals it.
function _demoLimitReached(type, info) {
    _demoRefresh();
    openPaymentModal();
    document.getElementById('demo-limit-card')?.remove();
    const mode = { mcq: 'MCQ', shortAnswer: 'Short Answer', essay: 'Essay Simulation', flashcard: 'Flashcards', video: 'Videos' }[type] || 'Documents';
    const box = document.createElement('div');
    box.id = 'demo-limit-card';
    box.style.cssText = 'position:fixed;inset:0;z-index:100001;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;padding:20px';
    box.innerHTML = `<div role="dialog" aria-modal="true" style="width:100%;max-width:340px;max-height:100%;overflow:auto;background:#161b22;color:#fff;padding:22px;border-radius:14px">
        <h3>🔒 Demo allowance exhausted</h3><p>You have used all your demo attempts for this learning mode.</p>
        <div data-rows style="background:#242a33;border-radius:10px;padding:6px 14px"></div>
        <button type="button" data-go style="width:100%;margin:14px 0 8px">Explore subscription options</button>
        <button type="button" data-x style="width:100%;margin:0;background:transparent">Close</button></div>`;
    const rows = [['Course', currentCourse], ['Term', currentTerm], ['Learning mode', mode], ['Granted attempts', info.limit],
        ['Next automatic reset', info.nextReset || 'None scheduled']];
    rows.forEach(([a, b]) => {
        const p = document.createElement('p'), l = document.createElement('span'), r = document.createElement('strong');
        p.style.cssText = 'display:flex;justify-content:space-between;gap:12px';
        l.textContent = a; r.textContent = b; p.append(l, r); box.querySelector('[data-rows]').append(p);
    });
    box.querySelector('[data-go]').onclick = () => box.remove();
    box.querySelector('[data-x]').onclick = () => { box.remove(); closePaymentModal(); };
    document.body.append(box);
}

async function blockDemo(type) {
    if (type === 'documents') return false;
    return !(await _learnUse(type));
}

// Free attempts are counted by Gatekeeper. localStorage only mirrors the count for display.
let _learnBusy = false;
async function _learnUse(type) {
    if (hasFullAccess) return true;
    if (!navigator.onLine) { showAppNotification('Connect to the internet to use the free demo.', 'warning'); return false; }
    if (_learnBusy) return false;
    _learnBusy = true;
    const term = currentTermKey, k = `demo_${type}_used_${term}`;
    try {
        const cfg = (await _demoApi('demo_config', {})).data;
        if (!cfg || !cfg.learn) { openPaymentModal(); return false; }
        const fp = deviceFP || localStorage.getItem('device_fp') || '';
        let me = JSON.parse(localStorage.getItem('kaeri_demo') || 'null') || await _demoSignIn(fp);
        if (!me) return false;
        const req = () => ({ email: me.email, token: me.token, device_fp: fp, mode: type, term: term, carry: Number(localStorage.getItem(k)) || 0 });
        let res = await _demoApi('demo_use', req());
        if (res.data && res.data.code === 'SIGN_IN') {
            me = await _demoSignIn(fp);
            if (!me) return false;
            res = await _demoApi('demo_use', req());
        }
        if (!res.success) {
            showAppNotification(res.message, 'warning');
            if (res.data && res.data.code === 'EXHAUSTED') { localStorage.setItem(k, res.data.limit); localStorage.setItem(`demo_lim_${type}_${term}`, res.data.limit); _demoLimitReached(type, res.data); }
            return false;
        }
        localStorage.setItem(`demo_lim_${type}_${term}`, res.data.limit);
        localStorage.setItem(k, Math.max(0, res.data.limit - res.data.left));
        showAppNotification(`Demo Mode: ${res.data.left} attempts remaining.`, 'info', 2000);
        return term === currentTermKey;
    } catch (e) {
        showAppNotification('Could not reach the server. Try again.', 'warning');
        return false;
    } finally { _learnBusy = false; }
}

// Picks up admin resets when the app opens.
async function _demoRefresh() {
    try {
        const me = JSON.parse(localStorage.getItem('kaeri_demo') || 'null');
        if (!me || !navigator.onLine) return;
        const res = await _demoApi('demo_status', { email: me.email, token: me.token, device_fp: localStorage.getItem('device_fp') || '' });
        if (!res.success) return;
        Object.keys(res.data.usage).forEach(key => {
            const [type, term] = [key.slice(0, key.indexOf('|')), key.slice(key.indexOf('|') + 1)];
            localStorage.setItem(`demo_${type}_used_${term}`, res.data.usage[key]);
            localStorage.setItem(`demo_lim_${type}_${term}`, res.data.limits[key]);
        });
        localStorage.setItem('demo_lim_own', res.data.own);
        _demoBell(res.data.inbox || []);
    } catch (e) {}
}
window.addEventListener('load', _demoRefresh);

// Demo notices inside the app, so they are seen even when email cannot be sent.
function _demoBell(inbox) {
    let bell = document.getElementById('demo-bell');
    if (!bell) {
        bell = document.createElement('button');
        bell.id = 'demo-bell';
        bell.type = 'button';
        bell.style.cssText = 'position:fixed;left:14px;bottom:calc(84px + env(safe-area-inset-bottom,0px));z-index:9000;width:auto;min-width:48px;height:48px;margin:0;padding:0 12px;border-radius:24px;background:#161b22;color:#fff;border:1px solid #30363d';
        document.body.append(bell);
    }
    const unread = inbox.filter(n => n.t > Number(localStorage.getItem('kaeri_demo_seen') || 0)).length;
    bell.textContent = unread ? `🔔 ${unread}` : '🔔';
    bell.setAttribute('aria-label', `Notifications, ${unread} unread`);
    bell.onclick = () => {
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;inset:0;z-index:100002;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;padding:20px';
        const panel = document.createElement('div');
        panel.style.cssText = 'width:100%;max-width:360px;max-height:100%;overflow:auto;background:#161b22;color:#fff;padding:20px;border-radius:14px';
        const add = (tag, text, css) => { const el = document.createElement(tag); el.textContent = text; if (css) el.style.cssText = css; panel.append(el); return el; };
        add('h3', 'Notifications');
        if (!inbox.length) add('p', 'No notifications yet.');
        inbox.forEach(n => {
            add('h4', n.title, 'border-top:1px solid #30363d;padding-top:10px');
            add('small', new Date(n.t).toLocaleString());
            add('p', n.text);
            n.rows.forEach(r => add('p', r.join('\n'), 'white-space:pre-line;font-size:.9em'));
        });
        add('button', 'Close', 'width:100%').onclick = () => box.remove();
        box.append(panel);
        document.body.append(box);
        localStorage.setItem('kaeri_demo_seen', String(Date.now()));
        bell.textContent = '🔔';
    };
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) _demoRefresh(); });

// ── Peek: has this term's demo budget for `type` any charges left? ──
// Does NOT modify storage, does NOT notify.
function canUseDemo(type) {
    return true;   // the server decides when the attempt is charged
}

// ── Charge: consume one attempt and notify the user. ──
// Callers must check canUseDemo() first if they want to gate the action.
function consumeDemoAttempt(type) {
    if (type === 'documents') return;
    if (hasFullAccess) return;

    const key = `demo_${type}_used_${currentTermKey}`;
    const attempts = parseInt(localStorage.getItem(key) || "0");
    const maxAttempts = getDemoLimit();
    const attemptsLeft = maxAttempts - attempts;

    if (attemptsLeft > 0) {
        showAppNotification(`Demo Mode: ${attemptsLeft} attempts remaining.`, "info", 2000);
    }
    localStorage.setItem(key, attempts + 1);
}
// ============================================================
// === 5. PROGRESS TRACKING ENGINE (localStorage only) ===
// ============================================================

const PROGRESS_KEY_PREFIX = 'kaeri_progress_v1_';

function _progressKey() {
    return `${PROGRESS_KEY_PREFIX}${currentTermKey}`;
}

function _loadProgress() {
    try {
        return JSON.parse(localStorage.getItem(_progressKey()) || 'null') || {
            sessions: [],
            streak: { count: 0, lastDate: null },
            totalQuestions: 0,
            totalCorrect: 0,
            flashcardSessions: 0,
            mcqBest: 0,
            saBest: 0,
            essayBest: 0
        };
    } catch(e) {
        return {
            sessions: [],
            streak: { count: 0, lastDate: null },
            totalQuestions: 0,
            totalCorrect: 0,
            flashcardSessions: 0,
            mcqBest: 0,
            saBest: 0,
            essayBest: 0
        };
    }
}

function _saveProgress(data) {
    try {
        if (data.sessions.length > 60) {
            data.sessions = data.sessions.slice(-60);
        }
        localStorage.setItem(_progressKey(), JSON.stringify(data));
    } catch(e) {}
}

function _updateStreak(data) {
    const today = new Date().toISOString().slice(0, 10);
    const last  = data.streak.lastDate;
    if (last === today) return;
    const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    if (last === yesterday) {
        data.streak.count += 1;
    } else {
        data.streak.count = 1;
    }
    data.streak.lastDate = today;
}

function recordProgressSession(type, score, total, label) {
    if (!currentTermKey) return;
    const data    = _loadProgress();
    const percent = total > 0 ? Math.round((score / total) * 100) : 0;
    data.sessions.push({ type, score, total, percent, ts: Date.now(), label: label || type });
    if (type !== 'flashcard') {
        data.totalQuestions += total;
        data.totalCorrect   += score;
    }
    if (type === 'mcq')         data.mcqBest          = Math.max(data.mcqBest,   percent);
    if (type === 'shortAnswer') data.saBest            = Math.max(data.saBest,    percent);
    if (type === 'essay')       data.essayBest         = Math.max(data.essayBest, percent);
    if (type === 'flashcard')   data.flashcardSessions += 1;
    _updateStreak(data);
    _saveProgress(data);
}

function _timeAgo(ts) {
    const diff  = Date.now() - ts;
    const mins  = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days  = Math.floor(diff / 864e5);
    if (mins  < 1)   return 'just now';
    if (mins  < 60)  return `${mins}m ago`;
    if (hours < 24)  return `${hours}h ago`;
    if (days  === 1) return 'yesterday';
    return `${days}d ago`;
}

function _confirmResetProgress() {
    const m = document.getElementById('reset-modal');
    if (m) m.classList.add('show');
}

function renderProgressDashboard() {
    const container = document.getElementById('quiz-form');
    container.innerHTML = '';
    document.getElementById('result').innerHTML = '';
    currentQuizType = 'dashboard';
    updateProgress(0, 0);

    if (!currentTermKey) {
        container.innerHTML = '<p style="text-align:center;color:#a0a8b4;">Load a course first.</p>';
        return;
    }

    const data     = _loadProgress();
    const sessions = data.sessions;

    const overallPct = data.totalQuestions > 0
        ? Math.round((data.totalCorrect / data.totalQuestions) * 100) : 0;

    const last7  = sessions.filter(s => Date.now() - s.ts < 7  * 864e5);
    const last30 = sessions.filter(s => Date.now() - s.ts < 30 * 864e5);
    const recent = sessions.slice(-10);

    function modeAvg(type) {
        const s = sessions.filter(x => x.type === type && x.total > 0);
        if (!s.length) return null;
        return Math.round(s.reduce((a, b) => a + b.percent, 0) / s.length);
    }
    const mcqAvg = modeAvg('mcq');
    const saAvg  = modeAvg('shortAnswer');
    const esAvg  = modeAvg('essay');

    const streakCount = data.streak.count || 0;
    const streakColor = streakCount >= 7 ? '#ffc107' : streakCount >= 3 ? '#72efdd' : '#a0a8b4';

    function bar(pct, color) {
        if (pct === null) return '<span style="color:#555;font-size:0.85em;">No data yet</span>';
        const fill = Math.max(0, Math.min(100, pct));
        return `<div style="display:flex;align-items:center;gap:8px;">
            <div style="flex:1;height:8px;background:#2b3a55;border-radius:4px;overflow:hidden;">
                <div style="width:${fill}%;height:100%;background:${color};border-radius:4px;"></div>
            </div>
            <span style="font-size:0.85em;color:white;font-weight:700;min-width:36px;text-align:right;">${pct}%</span>
        </div>`;
    }

    function sparkline(pts) {
        if (!pts.length) return '<span style="color:#555;font-size:0.8em;">No sessions yet</span>';
        const W = 200, H = 40, pad = 4;
        const maxV = Math.max(...pts.map(p => p.percent), 1);
        const xs = pts.map((_, i) => pad + i * ((W - pad*2) / Math.max(pts.length - 1, 1)));
        const ys = pts.map(p => H - pad - (p.percent / 100) * (H - pad*2));
        const poly = xs.map((x, i) => `${x},${ys[i]}`).join(' ');
        const dots = pts.map((p, i) => {
            const c = p.percent >= 70 ? '#72efdd' : p.percent >= 50 ? '#ffc107' : '#ef4444';
            return `<circle cx="${xs[i]}" cy="${ys[i]}" r="3" fill="${c}"/>`;
        }).join('');
        return `<svg width="${W}" height="${H}" style="overflow:visible;display:block;">
            <polyline points="${poly}" fill="none" stroke="#3e506e" stroke-width="1.5" stroke-linejoin="round"/>
            ${dots}
        </svg>`;
    }

    function sessionList() {
        const rev = [...sessions].reverse().slice(0, 5);
        if (!rev.length) return '<p style="color:#555;font-size:0.85em;text-align:center;">No sessions yet.</p>';
        const icon = { mcq:'\uD83D\uDCDD', shortAnswer:'\u270D\uFE0F', essay:'\uD83D\uDCC4', flashcard:'\uD83C\uDCCF' };
        return rev.map(s => {
            const color = s.percent >= 70 ? '#72efdd' : s.percent >= 50 ? '#ffc107' : '#ef4444';
            const lbl   = s.type === 'flashcard'
                ? `${icon[s.type]||'\uD83D\uDCDA'} ${s.label} \u2014 ${s.total} cards`
                : `${icon[s.type]||'\uD83D\uDCDA'} ${s.label} \u2014 ${s.score}/${s.total} (${s.percent}%)`;
            return `<div style="display:flex;justify-content:space-between;align-items:center;
                        padding:9px 12px;border-radius:8px;background:#0d1b2a;
                        border-left:3px solid ${color};margin-bottom:6px;">
                <span style="font-size:0.88em;color:white;">${lbl}</span>
                <span style="font-size:0.75em;color:#555;white-space:nowrap;margin-left:8px;">${_timeAgo(s.ts)}</span>
            </div>`;
        }).join('');
    }

    container.innerHTML = `
    <div style="max-width:520px;margin:0 auto;padding:4px;">

        <div style="text-align:center;margin-bottom:20px;">
            <h2 style="color:white;margin:0 0 4px 0;">\uD83D\uDCCA My Progress</h2>
            <p style="color:#a0a8b4;font-size:0.85em;margin:0;">${currentCourse} ${currentTerm}</p>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:18px;">
            <div style="background:#1e2a3a;border-radius:10px;padding:14px 10px;text-align:center;border:1px solid #2b3a55;">
                <div style="font-size:1.6em;font-weight:900;color:#72efdd;">${overallPct}%</div>
                <div style="font-size:0.72em;color:#a0a8b4;margin-top:3px;">Overall Accuracy</div>
            </div>
            <div style="background:#1e2a3a;border-radius:10px;padding:14px 10px;text-align:center;border:1px solid #2b3a55;">
                <div style="font-size:1.6em;font-weight:900;color:${streakColor};">${streakCount}\uD83D\uDD25</div>
                <div style="font-size:0.72em;color:#a0a8b4;margin-top:3px;">Day Streak</div>
            </div>
            <div style="background:#1e2a3a;border-radius:10px;padding:14px 10px;text-align:center;border:1px solid #2b3a55;">
                <div style="font-size:1.6em;font-weight:900;color:white;">${sessions.length}</div>
                <div style="font-size:0.72em;color:#a0a8b4;margin-top:3px;">Total Sessions</div>
            </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:18px;">
            <div style="background:#1e2a3a;border-radius:10px;padding:12px;border:1px solid #2b3a55;">
                <div style="font-size:0.72em;color:#a0a8b4;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:4px;">Questions Answered</div>
                <div style="font-size:1.3em;font-weight:700;color:white;">${data.totalQuestions.toLocaleString()}</div>
                <div style="font-size:0.75em;color:#72efdd;">${data.totalCorrect.toLocaleString()} correct</div>
            </div>
            <div style="background:#1e2a3a;border-radius:10px;padding:12px;border:1px solid #2b3a55;">
                <div style="font-size:0.72em;color:#a0a8b4;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:4px;">Activity</div>
                <div style="font-size:0.85em;color:white;">Last 7 days: <strong style="color:#72efdd;">${last7.length}</strong></div>
                <div style="font-size:0.85em;color:white;">Last 30 days: <strong style="color:#72efdd;">${last30.length}</strong></div>
            </div>
        </div>

        <div style="background:#1e2a3a;border-radius:10px;padding:16px;border:1px solid #2b3a55;margin-bottom:18px;">
            <div style="font-size:0.78em;color:#a0a8b4;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:14px;">Performance by Mode</div>
            <div style="margin-bottom:10px;${_dashModeVisible('renderQuiz', data.mcqBest) ? '' : 'display:none;'}">
                <div style="display:flex;justify-content:space-between;margin-bottom:4px;">
                    <span style="font-size:0.85em;color:white;">\uD83D\uDCDD MCQ</span>
                    <span style="font-size:0.75em;color:#a0a8b4;">Best: ${data.mcqBest}%</span>
                </div>
                ${bar(mcqAvg, '#72efdd')}
            </div>
            <div style="margin-bottom:10px;${_dashModeVisible('renderShortAnswers', data.saBest) ? '' : 'display:none;'}">
                <div style="display:flex;justify-content:space-between;margin-bottom:4px;">
                    <span style="font-size:0.85em;color:white;">\u270D\uFE0F Short Answer</span>
                    <span style="font-size:0.75em;color:#a0a8b4;">Best: ${data.saBest}%</span>
                </div>
                ${bar(saAvg, '#ffc107')}
            </div>
            <div style="margin-bottom:2px;${_dashModeVisible('renderEssaySimulation', data.essayBest) ? '' : 'display:none;'}">
                <div style="display:flex;justify-content:space-between;margin-bottom:4px;">
                    <span style="font-size:0.85em;color:white;">\uD83D\uDCC4 Essay Sim</span>
                    <span style="font-size:0.75em;color:#a0a8b4;">Best: ${data.essayBest}%</span>
                </div>
                ${bar(esAvg, '#e67e00')}
            </div>
            <div style="margin-top:12px;padding-top:10px;border-top:1px solid #2b3a55;${_dashModeVisible('renderFlashcardTopics', data.flashcardSessions) ? '' : 'display:none;'}">
                <span style="font-size:0.85em;color:white;">\uD83C\uDCCF Flashcard Sessions</span>
                <span style="float:right;font-size:0.85em;color:#a78bfa;font-weight:700;">${data.flashcardSessions}</span>
            </div>
        </div>

        <div style="background:#1e2a3a;border-radius:10px;padding:16px;border:1px solid #2b3a55;margin-bottom:18px;">
            <div style="font-size:0.78em;color:#a0a8b4;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:12px;">Score Trend (last ${recent.filter(s=>s.type!=='flashcard').length} quiz sessions)</div>
            <div style="overflow-x:auto;">${sparkline(recent.filter(s => s.type !== 'flashcard'))}</div>
            <div style="margin-top:8px;display:flex;gap:14px;font-size:0.72em;color:#a0a8b4;">
                <span><span style="color:#72efdd;">●</span> \u226570%</span>
                <span><span style="color:#ffc107;">●</span> 50\u201369%</span>
                <span><span style="color:#ef4444;">●</span> &lt;50%</span>
            </div>
        </div>

        <div style="background:#1e2a3a;border-radius:10px;padding:16px;border:1px solid #2b3a55;margin-bottom:20px;">
            <div style="font-size:0.78em;color:#a0a8b4;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:12px;">Recent Sessions</div>
            ${sessionList()}
        </div>

        <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-bottom:10px;">
            <button onclick="exitQuiz()" class="back-button" style="margin:0;">\u2B05\uFE0F Back to Course</button>
            <button onclick="_confirmResetProgress()"
                style="background:transparent;color:#ef4444;border:1px solid #ef4444;
                       padding:10px 16px;border-radius:8px;cursor:pointer;font-size:0.85em;">
                \uD83D\uDDD1\uFE0F Reset Progress
            </button>
        </div>
    </div>`;
}

// ============================================================
// === 5b. UI & NAVIGATION ===
// === v1.1 PATCH: + overlay manager, shell actions, focus utilities ===
// ============================================================

// --- Overlay manager (stack-based) ---
// Later rounds refactor existing modals (payment, print preview, doc viewer)
// to push/pop through these; for now they're a utility available to callers.
const overlayStack = [];

function openOverlay(el, trigger) {
    if (!el) return;
    overlayStack.push({
        el: el,
        trigger: trigger || document.activeElement,
        prevFocus: document.activeElement
    });
    el.classList.add('show');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    syncBodyScroll();
    const autofocus = el.querySelector('[data-autofocus]') || el;
    setTimeout(function () { focusAndReveal(autofocus); }, 50);
}

function closeOverlay(el) {
    if (!el) return;
    const i = overlayStack.findIndex(function (o) { return o.el === el; });
    if (i === -1) {
        el.classList.remove('show');
        syncBodyScroll();
        return;
    }
    const entry = overlayStack.splice(i, 1)[0];
    el.classList.remove('show');
    syncBodyScroll();
    if (entry.prevFocus && document.contains(entry.prevFocus)) {
        focusAndReveal(entry.prevFocus, { behavior: 'auto' });
    }
}

function syncBodyScroll() {
    document.body.style.overflow = overlayStack.length > 0 ? 'hidden' : '';
}

// --- Focus utilities (reduced-motion aware) ---
function prefersReducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function focusAndReveal(el, opts) {
    if (!el) return;
    opts = opts || {};
    try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) {} }
    try {
        el.scrollIntoView({
            block: 'nearest',
            inline: 'nearest',
            behavior: opts.behavior || (prefersReducedMotion() ? 'auto' : 'smooth')
        });
    } catch (e) {}
}

function mountScreen(el) {
    // Accessibility only: screen readers land on the new screen. Scrolling is handled by _focusScreen().
    if (!el) return;
    el.setAttribute('tabindex', '-1');
    try { el.focus({ preventScroll: true }); } catch (e) {}
}

// --- Shell action bar ---
// Renders the mode's footer buttons + an automatic "Back to Courses" chip
// whenever a course is loaded. All existing modes keep their current buttons;
// this is a new helper that later rounds route them through.
function setShellActions(buttons) {
    const bar = document.querySelector('.shell-actions');
    if (!bar) return;
    bar.innerHTML = '';

    if (currentCourse && currentTerm) {
        const backChip = document.createElement('button');
        backChip.className = 'back-button';
        backChip.innerHTML = '📚 Back to Courses';
        backChip.onclick = function () { backToMenu(); };
        backChip.style.background = '#2b3a55';
        backChip.style.color = '#72efdd';
        backChip.style.border = '1px solid #3e506e';
        backChip.style.fontWeight = '600';
        backChip.style.flexShrink = '0';
        bar.appendChild(backChip);
    }

    (buttons || []).forEach(function (btn) {
        if (!btn) return;
        btn.style.marginTop = '0';
        bar.appendChild(btn);
    });
}

// --- Existing UI state handlers (unchanged) ---

function enableFullAccessUI() {
    hasFullAccess = true;
    updateModeBanner("✅ FULL ACCESS"); // Will be updated with expiry by checkSessionStatus
    const banner = document.getElementById('mode-banner');
    if(banner) {
        banner.className = 'full-access-banner';
        banner.classList.remove('demo-mode-banner');
    }
    const unlockBtn = document.getElementById('unlock-btn');
    if(unlockBtn) unlockBtn.style.display = 'none';
    const priceChip = document.getElementById('price-banner');
    if(priceChip) priceChip.style.display = 'none';
    clearDemoLocks();
    // If the server hides the libraries from free users, load them again now that there is a session.
    try {
        const k = currentTermKey;
        if (k && (_docsLocked[k] !== undefined || _videosLocked[k] !== undefined)) {
            delete _docsCache[k]; delete _videosCache[k]; delete _docsLocked[k]; delete _videosLocked[k];
            if (currentCourse && currentTerm) {
                _loadDocsAvailability(k, currentCourse, currentTerm);
                _loadVideosAvailability(k, currentCourse, currentTerm);
            }
        }
    } catch (e) {}
}

function enableDemoUI() {
    hasFullAccess = false;
    updateModeBanner("🔒 Demo Mode");
    const banner = document.getElementById('mode-banner');
    if(banner) {
        banner.className = 'demo-mode-banner';
        banner.classList.remove('full-access-banner');
    }
    const unlockBtn = document.getElementById('unlock-btn');
    if(unlockBtn) unlockBtn.style.display = 'block';
    const priceChip = document.getElementById('price-banner');
    if(priceChip) priceChip.style.display = 'block';
}

function loadCourse(course, term) {
    // Mode kill switch: the previous term's modes/data must never be usable under the new term's title.
    hideModeButtons();
    currentMcqData = []; currentShortData = []; currentEssayData = []; currentFlashcardTopics = {};
    document.body.setAttribute('data-course', course);
    document.body.setAttribute('data-term', term);

    // Prices and durations are never passed in; they always come from the live config.
    const termLabel = String(term).replace(/^T/i, '');
    const titleEl = document.getElementById('course-title');
    if (titleEl) titleEl.textContent = course + ' Term ' + termLabel + ' Study Materials';

    renderCourseBanner(course, term);
    const banner = document.getElementById('price-banner');
    if (banner) banner.style.display = 'block';
    try { updatePlanCards(course); } catch (e) {}
    // Deep links / slow networks: config may not be here yet. Fetch (or refresh a stale copy) and re-render.
    loadSystemConfig().catch(function () { refreshPriceUI(); });
    navigate({ course: course, term: term });   // Back button returns to the previous screen

    const landing = document.getElementById('landing-view');
    if (landing) landing.style.display = 'none';
    const landH = document.getElementById('landing-header');
    if (landH) landH.style.display = 'none';
    const courseView = document.getElementById('course-view');
    if (courseView) courseView.style.display = 'block';
    const fixedH = document.getElementById('fixed-header');
    if (fixedH) fixedH.style.display = 'block';
    document.body.classList.add('view-course');
    window.scrollTo(0, 0);

    setTimeout(function () {
        const qf = document.getElementById('quiz-form');
        const rs = document.getElementById('result');
        if (qf) qf.innerHTML = '';
        if (rs) rs.innerHTML = '';
        updateProgress(0, 0);
        initializeCourseLogic();
    }, KAERI_CONFIG.courseLoadDelayMs);
}

function backToMenu() {
    document.getElementById('landing-view').style.display = 'block';
    document.getElementById('landing-header').style.display = 'block'; 
    document.getElementById('course-view').style.display = 'none';
    document.getElementById('fixed-header').style.display = 'none';
    document.getElementById('price-banner').style.display = 'none';
    document.body.classList.remove('view-course');
    document.body.classList.remove('quiz-running');
    document.body.classList.remove('in-mode');
    document.body.classList.remove('final-screen');
    showCourses(true);

    document.getElementById('quiz-form').innerHTML = '';
    document.getElementById('result').innerHTML = '';
    document.body.removeAttribute('data-course');
    document.body.removeAttribute('data-term');
    stopReading(); 
    closeDocViewer();
    window.scrollTo(0,0);
    
    // Stop revalidation when leaving course
    if (revalidationInterval) {
        clearInterval(revalidationInterval);
        revalidationInterval = null;
    }
}

function toggleTerms(courseId) {
    const termButtons = document.getElementById(courseId + '-terms');
    const courseButton = termButtons.previousElementSibling;
    if (termButtons.style.display === 'flex') {
        termButtons.style.display = 'none';
        courseButton.classList.remove('active');
    } else {
        document.querySelectorAll('.term-buttons').forEach(section => {
            if (section.id !== courseId + '-terms') {
                section.style.display = 'none';
                section.previousElementSibling.classList.remove('active');
            }
        });
        termButtons.style.display = 'flex';
        courseButton.classList.add('active');
    }
}

// ============================================================
// === REPLACED: openPaymentModal (with auto-load) ===
// ============================================================
function openPaymentModal(intent) {
    const modal = document.getElementById('payment-modal');
    if (modal) modal.classList.add('show');

    // A plan card passes { course, term }; every other caller passes nothing.
    purchaseIntent = (intent && typeof intent.course === 'string' && typeof intent.term === 'string')
        ? { course: _up(intent.course), term: _up(intent.term) }
        : null;

    const v = getViewedScope();
    const c = purchaseIntent ? purchaseIntent.course : (v.course || _up(currentCourse));
    const t = purchaseIntent ? purchaseIntent.term   : (v.term   || _up(currentTerm));
    const termName = document.getElementById('pay-term-name');
    if (termName) termName.textContent = (c && t) ? payScopeLabel(c, t) : 'Choose what to unlock';
    _showPayHeader(c, t);

    // ─── LIPILA: reset all views and initialize state ───
    window._lipilaCtx = {
        course: c,
        term: t,
        saleId: null, email: null, timer: null, countdown: null,
        amount: null,
        lipilaEnabled: false,
        pollIntervalMs: 5000,
        abandonTimeoutMinutes: 15
    };
    ['payMethodSelector','lipilaFormView','lipilaPinWaiting','lipilaSuccess','lipilaFailed','lipilaHeld','lipilaExpired'].forEach(function(id){
        var el = document.getElementById(id);
        if (el) el.classList.add('hidden');
    });
    var payViewEl = document.getElementById('pay-view');
    var statusViewEl = document.getElementById('status-view');
    var tabsEl = document.querySelector('.tabs');
    if (payViewEl) payViewEl.classList.add('hidden');
    if (statusViewEl) statusViewEl.classList.add('hidden');
    if (tabsEl) tabsEl.style.display = 'none';

    // Ask backend whether Lipila is available; decide which view to show
    callPaymentApi('getPaymentOptions', {}).then(function(res){
        window._lipilaCtx.lipilaEnabled = !!(res && res.lipilaEnabled);
        window._lipilaCtx.pollIntervalMs = (res && res.pollIntervalMs) || 5000;
        window._lipilaCtx.abandonTimeoutMinutes = (res && res.abandonTimeoutMinutes) || 15;

        // Try to resume an in-flight Lipila payment for the same course/term
        var pendingId = sessionStorage.getItem('lipila_pending_saleId');
        var pendingEmail = sessionStorage.getItem('lipila_pending_email');
        var pendingCourse = sessionStorage.getItem('lipila_pending_course');
        var pendingTerm = sessionStorage.getItem('lipila_pending_term');

        // A payment already in flight always wins over the current selection (prevents double charges).
        if (pendingId && pendingEmail) {
            window._lipilaCtx.saleId = pendingId;
            window._lipilaCtx.email = pendingEmail;
            if (pendingCourse) window._lipilaCtx.course = pendingCourse;
            if (pendingTerm) window._lipilaCtx.term = pendingTerm;
            document.getElementById('lipilaPinWaiting').classList.remove('hidden');
            document.getElementById('lipilaPhoneMasked').textContent =
                '••• ••• ' + (sessionStorage.getItem('lipila_pending_phone') || '').slice(-4);
            document.getElementById('lipilaAmountConfirm').textContent =
                'K' + (sessionStorage.getItem('lipila_pending_amount') || '0.00');
            startLipilaPolling(parseInt(sessionStorage.getItem('lipila_pending_started') || '0', 10) || 0);
            return;
        }

        // Normal flow
        if (window._lipilaCtx.lipilaEnabled) {
            document.getElementById('payMethodSelector').classList.remove('hidden');
        } else {
            if (tabsEl) tabsEl.style.display = '';
            if (payViewEl) payViewEl.classList.remove('hidden');
            var form = document.getElementById('paymentForm');
            if (form) form.classList.remove('hidden');
        }
    }).catch(function(){
        // If getPaymentOptions fails, fall back to manual only
        if (tabsEl) tabsEl.style.display = '';
        if (payViewEl) payViewEl.classList.remove('hidden');
        var form = document.getElementById('paymentForm');
        if (form) form.classList.remove('hidden');
    });

    // Loads (or reuses) live prices, fills the dropdowns and applies purchaseIntent.
    loadCourses();

    // Focus the code input after a short delay
    setTimeout(() => {
        const input = document.getElementById('access-code-input');
        if(input) input.focus();
    }, 400);
}


// ============================================================
// === REPLACED: closePaymentModal with idempotency reset ===
// ============================================================
function closePaymentModal() {
    // Stop any in-flight Lipila polling
    stopLipilaTimers();

    const modal = document.getElementById('payment-modal');
    if (modal) modal.classList.remove('show');

    // Reset the subscription guide (idempotency)
    const guide = document.getElementById('subscription-guide');
    if (guide) guide.removeAttribute('open');
}

function updateModeBanner(message) {
    const banner = document.getElementById("mode-banner");
    if (banner) banner.textContent = message;
}

function showAppNotification(message, type = 'info', duration = 5000) {
    const el = document.getElementById('app-notification');
    if (!el) return alert(message);
    
    const msgSpan = el.querySelector('.notification-message');
    if (msgSpan) msgSpan.textContent = message;
    else el.innerText = message;

    el.className = ''; 
    void el.offsetWidth; 
    el.className = 'show ' + type;

    if (el.timeoutId) clearTimeout(el.timeoutId);
    el.timeoutId = setTimeout(() => {
        el.classList.remove('show');
    }, duration);

    const closeBtn = el.querySelector('.close-btn');
    if (closeBtn) {
        closeBtn.onclick = () => {
            el.classList.remove('show');
            clearTimeout(el.timeoutId);
        };
    }
}

function updateProgress(current, total) {
    const fill = document.getElementById("progress-fill");
    const text = document.getElementById("progress-text");
    const percent = total === 0 ? 0 : (current / total) * 100;
    if (fill) fill.style.width = `${percent}%`;
    if (text) text.textContent = `Progress: ${current} of ${total}`;
    const wrap = document.getElementById("progress-wrap");
    if (wrap) wrap.classList.toggle('on', total > 0);
    _syncQuizStrip(current, total, percent);
}

function clearDemoLocks() {
    ["mcq", "shortAnswer", "essay", "flashcard", "documents"].forEach(
        m => localStorage.removeItem(`demo_${m}_used_${currentTermKey}`)
    );
}

// ============================================================
// === NEW: PAYMENT API FUNCTIONS (SERVER 3) ===
// ============================================================

function callPaymentApi(action, payload = {}, retries = 2) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), KAERI_CONFIG.paymentTimeoutMs);

    return fetch(PAYMENT_API_URL, {
        method: 'POST',
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ action, ...payload }),
        signal: controller.signal
    })
    .then(res => {
        clearTimeout(timeout);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    })
    .catch(err => {
        clearTimeout(timeout);
        if (retries > 0) {
            return new Promise(resolve => setTimeout(resolve, KAERI_CONFIG.paymentRetryGapMs))
                .then(() => callPaymentApi(action, payload, retries - 1));
        }
        throw err;
    });
}

function showAlert(icon, title, text) {
    return Swal.fire({
        icon, title, text,
        background: '#1b263b',
        color: '#e0e6ed',
        confirmButtonColor: '#007bff',
        confirmButtonText: 'OK',
        backdrop: 'rgba(13,27,42,0.85)'
    });
}

/** Amount + duration shown in the modal header. Live values only. */
function _showPayHeader(course, term) {
    const price = (course && term) ? getPriceFor(course, term) : null;
    const days  = (course && term) ? getDurationFor(course, term) : null;
    const amountEl = document.getElementById('pay-amount');
    if (amountEl) amountEl.textContent = price === null ? '—' : 'K' + price.toFixed(2);
    const durEl = document.getElementById('pay-duration');
    if (durEl) durEl.textContent = (price !== null && days) ? formatDays(days) + ' of access' : '';
}

function _hasOption(select, value) {
    return !!select && Array.prototype.some.call(select.options, function (o) { return o.value === value; });
}

/** Select a course + term in the form, synchronously (no timers, no races). */
function selectPurchase(course, term) {
    const cs = document.getElementById('courseSelect');
    const ts = document.getElementById('termSelect');
    if (!cs || !ts) return false;
    const c = _up(course), t = _up(term);
    if (!c || !_hasOption(cs, c)) { updatePrice(); return false; }
    cs.value = c;
    updateTerms();                              // rebuilds term options synchronously
    if (t && _hasOption(ts, t)) ts.value = t;
    updatePrice();
    return true;
}

/** Rebuilds the form from the live config and restores what the student wants selected. */
function renderPaymentForm() {
    const form = document.getElementById('paymentForm');
    if (form) form.classList.remove('hidden');
    const cs = document.getElementById('courseSelect');
    const ts = document.getElementById('termSelect');

    // Priority: card the student just tapped → what they already picked → the course they are studying.
    let want = null;
    if (purchaseIntent) {
        want = purchaseIntent;
        purchaseIntent = null;
    } else if (cs && cs.value) {
        want = { course: cs.value, term: ts ? ts.value : '' };
    } else {
        const v = getViewedScope();
        const c = v.course || _up(currentCourse);
        const t = v.term || _up(currentTerm);
        if (c) want = { course: c, term: t };
    }

    populateCourseDropdown();
    if (want) selectPurchase(want.course, want.term);
    updatePlanCards();
}

function loadCourses() {
    const loader = document.getElementById('init-loader');
    const form = document.getElementById('paymentForm');
    if (!loader || !form) return Promise.resolve();

    const hadCache = SYSTEM_CONFIG.loaded;
    if (hadCache) {
        // Instant: render from the cached config, refresh quietly behind it.
        loader.classList.add('hidden');
        renderPaymentForm();
    } else {
        loader.classList.remove('hidden');
        form.classList.add('hidden');
    }

    return loadSystemConfig()
        .then(function () {
            loader.classList.add('hidden');
            renderPaymentForm();
        })
        .catch(function (err) {
            loader.classList.add('hidden');
            if (!hadCache) {
                showAlert('error', 'Connection Error', (err && err.message && err.message !== 'Failed to fetch')
                    ? err.message : 'Could not reach the server. Check your connection and try again.');
            }
        });
}

function _courseOrder(keys) {
    // Real courses alphabetically, the Global entry (ALL) last.
    return keys.slice().sort(function (a, b) {
        if (a === 'ALL') return 1;
        if (b === 'ALL') return -1;
        return a < b ? -1 : (a > b ? 1 : 0);
    });
}

// Course codes currently rendered in the course list (the program/year the student is browsing).
function getLandingPageCourses() {
    const codes = new Set();
    document.querySelectorAll('#course-list .course-button').forEach(function (btn) {
        const m = btn.textContent.trim().match(/^([A-Z0-9]+)/i);
        if (m) codes.add(m[1].toUpperCase());
    });
    return Array.from(codes);
}

function populateCourseDropdown() {
    const courseSelect = document.getElementById('courseSelect');
    if (!courseSelect) return;
    courseSelect.innerHTML = '<option value="" disabled selected>Select Course...</option>';
    // Only offer courses on the student's current list (+ Global + the course being viewed/bought).
    const onScreen = getLandingPageCourses();
    const keep = new Set(onScreen);
    try {
        const v = getViewedScope();
        if (v && v.course) keep.add(String(v.course).toUpperCase());
        if (purchaseIntent && purchaseIntent.course) keep.add(String(purchaseIntent.course).toUpperCase());
    } catch (e) {}
    const allKeys = Object.keys(inventory || {});
    const visibleKeys = onScreen.length ? allKeys.filter(c => c === 'ALL' || keep.has(c.toUpperCase())) : allKeys;
    _courseOrder(visibleKeys).forEach(code => {
        const opt = document.createElement('option');
        opt.value = code;
        opt.textContent = code === 'ALL' ? 'Global Access (all courses)' : code;
        courseSelect.appendChild(opt);
    });
    const termSelect = document.getElementById('termSelect');
    if (termSelect) {
        termSelect.innerHTML = '<option value="" disabled selected>Select Course First</option>';
        termSelect.disabled = true;
    }
    updatePrice();
}

function updateTerms() {
    const course = document.getElementById('courseSelect')?.value;
    const terms = (inventory && inventory[course]) || {};
    const termSelect = document.getElementById('termSelect');
    if (!termSelect) return;
    termSelect.innerHTML = '<option value="" disabled selected>Select Term...</option>';
    termSelect.disabled = true;
    const termKeys = _courseOrder(Object.keys(terms));
    if (termKeys.length === 0) {
        termSelect.innerHTML = '<option value="" disabled selected>No terms</option>';
        updatePrice();
        return;
    }
    termKeys.forEach(t => {
        const opt = document.createElement('option');
        opt.value = t;
        opt.textContent = (t === 'ALL') ? (course === 'ALL' ? 'All courses & terms' : 'All terms (Full Course)') : t;
        termSelect.appendChild(opt);
    });
    termSelect.disabled = false;
    if (termKeys.length === 1) termSelect.value = termKeys[0];   // e.g. Global Access has only one choice
    updatePrice();
}

/** One function renders every price/duration line in the modal. Live values only. */
function updatePrice() {
    const course = document.getElementById('courseSelect')?.value;
    const term = document.getElementById('termSelect')?.value;
    const display = document.getElementById('priceDisplay');
    const durDisplay = document.getElementById('durationDisplay');

    const ready = !!(course && term);
    const price = ready ? getPriceFor(course, term) : null;
    const days  = ready ? getDurationFor(course, term) : null;

    if (display) display.textContent = price !== null ? 'K' + price.toFixed(2) : 'K0.00';
    if (durDisplay) durDisplay.textContent = (price !== null && days) ? formatDays(days) + ' (starts on first use)' : '—';
    const devices = ready ? getMaxDevicesFor(course, term) : null;
    const devRow = document.getElementById('devicesRow');
    const devEl = document.getElementById('devicesDisplay');
    if (devRow) devRow.style.display = (price !== null && devices) ? 'flex' : 'none';
    if (devEl) devEl.textContent = devices ? devices + (devices === 1 ? ' device' : ' devices') : '—';

    if (ready) {
        const termName = document.getElementById('pay-term-name');
        if (termName) termName.textContent = payScopeLabel(course, term);
        _showPayHeader(course, term);
    } else {
        _showPayHeader('', '');
    }
    updatePlanCards();
    lipilaSyncFromForm();
}


// ═══════════════════════════════════════════════════════════
// ═══ LIPILA FRONTEND FUNCTIONS ═══
// ═══════════════════════════════════════════════════════════

/** Local shims — safe even if toast / isValidZambianMobile don't exist elsewhere */
function _lipilaToast(msg, type) {
    return showAppNotification(String(msg || ''), type || 'info');
}
function _lipilaValidPhone(p) {
    return /^(\+260|0)(9[5-7]|7[5-7])\d{7}$/.test(String(p || '').replace(/[\s-]/g, ''));
}

function selectPaymentMethod(method) {
    var payViewEl = document.getElementById('pay-view');
    var tabsEl = document.querySelector('.tabs');
    var form = document.getElementById('paymentForm');

    document.getElementById('payMethodSelector').classList.add('hidden');

    if (method === 'lipila') {
        if (payViewEl) payViewEl.classList.add('hidden');
        if (tabsEl) tabsEl.style.display = 'none';
        document.getElementById('lipilaFormView').classList.remove('hidden');

        // Prefill what we know (never overwrite what the student already typed)
        var em = document.getElementById('lipilaEmail');
        var knownEmail = localStorage.getItem('student_email') || sessionStorage.getItem('student_email') || '';
        var manualEmail = form && form.querySelector('input[name="email"]');
        if (em && !em.value) em.value = knownEmail || (manualEmail && manualEmail.value) || '';
        var nm = document.getElementById('lipilaFullName');
        var manualName = form && form.querySelector('input[name="fullName"]');
        if (nm && !nm.value && manualName && manualName.value) nm.value = manualName.value;

        lipilaSyncFromForm();
        lipilaFetchPrice();
    } else {
        // Manual path — restore tabs and show the manual form (selection is shared, so it is already in place)
        document.getElementById('lipilaFormView').classList.add('hidden');
        if (tabsEl) tabsEl.style.display = '';
        if (payViewEl) payViewEl.classList.remove('hidden');
        if (form) form.classList.remove('hidden');
        // Carry details typed in the Lipila form over to the screenshot form
        var le = document.getElementById('lipilaEmail'), ln = document.getElementById('lipilaFullName');
        if (form && le && le.value) { var me = form.querySelector('input[name="email"]'); if (me && !me.value) me.value = le.value; }
        if (form && ln && ln.value) { var mn = form.querySelector('input[name="fullName"]'); if (mn && !mn.value) mn.value = ln.value; }
    }
}

function backToMethodSelector() {
    document.getElementById('lipilaFormView').classList.add('hidden');
    document.getElementById('payMethodSelector').classList.remove('hidden');
}

/* ── Course / Term for BOTH payment methods ──────────────────────────────
   The screenshot form's #courseSelect / #termSelect are the single source of
   truth. The Lipila selects are a live mirror of them: changing either pair
   updates the other, the header, the plan cards and the price boxes.        */

function _lipilaPriceNote(msg) {
    var n = document.getElementById('lipilaPriceNote');
    if (!n) return;
    n.textContent = msg || '';
    n.style.display = msg ? 'block' : 'none';
}

function _lipilaPayBtnRender() {
    var btn = document.getElementById('lipilaPayBtn');
    if (!btn) return;
    var ctx = window._lipilaCtx || {};
    var ready = !!(ctx.course && ctx.term);
    if (!ready) { btn.disabled = true; btn.textContent = 'Select course & term'; return; }
    if (typeof ctx.amount === 'number') { btn.disabled = false; btn.textContent = 'Pay K' + ctx.amount.toFixed(2); return; }
    btn.disabled = true;
    btn.textContent = ctx.priceError ? 'Price unavailable' : 'Checking price…';
}

function lipilaSyncFromForm() {
    var cs = document.getElementById('courseSelect'), ts = document.getElementById('termSelect');
    var lcs = document.getElementById('lipilaCourseSelect'), lts = document.getElementById('lipilaTermSelect');
    if (!cs || !ts || !lcs || !lts || !window._lipilaCtx) return;
    var ctx = window._lipilaCtx;

    if (lcs.innerHTML !== cs.innerHTML) lcs.innerHTML = cs.innerHTML;
    lcs.value = cs.value || '';
    if (lts.innerHTML !== ts.innerHTML) lts.innerHTML = ts.innerHTML;
    lts.disabled = ts.disabled;
    lts.value = ts.value || '';

    var course = cs.value || '', term = ts.value || '';
    var changed = (ctx.course !== course || ctx.term !== term);
    ctx.course = course; ctx.term = term;
    if (changed) { ctx.amount = null; ctx.priceError = false; }

    var ready = !!(course && term);
    var price = ready ? getPriceFor(course, term) : null;
    var days = ready ? getDurationFor(course, term) : null;
    var devices = ready ? getMaxDevicesFor(course, term) : null;
    var amtEl = document.getElementById('lipilaAmount');
    if (amtEl) amtEl.textContent = price !== null ? 'K' + price.toFixed(2) : 'K—';
    var durEl = document.getElementById('lipilaDuration');
    if (durEl) durEl.textContent = (price !== null && days) ? formatDays(days) + ' (starts on first use)' : '—';
    var devRow = document.getElementById('lipilaDevicesRow'), devEl = document.getElementById('lipilaDevices');
    if (devRow) devRow.style.display = (price !== null && devices) ? 'flex' : 'none';
    if (devEl) devEl.textContent = devices ? devices + (devices === 1 ? ' device' : ' devices') : '—';
    if (ready && price === null && SYSTEM_CONFIG.loaded) _lipilaPriceNote('This plan is not available right now. Choose another option.');
    else if (!ctx.priceError) _lipilaPriceNote('');

    _lipilaPayBtnRender();

    // Re-confirm the authoritative price whenever the choice changes while the Lipila form is on screen.
    var view = document.getElementById('lipilaFormView');
    if (changed && ready && ctx.lipilaEnabled && view && !view.classList.contains('hidden')) lipilaFetchPrice();
}

function lipilaCourseChanged() {
    var v = document.getElementById('lipilaCourseSelect').value;
    var cs = document.getElementById('courseSelect');
    if (!cs || !v) return;
    cs.value = v;
    updateTerms();            // rebuilds terms, calls updatePrice → mirrors back here
}

function lipilaTermChanged() {
    var v = document.getElementById('lipilaTermSelect').value;
    var ts = document.getElementById('termSelect');
    if (!ts || !v) return;
    ts.value = v;
    updatePrice();
}

var _lipilaPriceTimer = null, _lipilaPriceSeq = 0;
function lipilaFetchPrice() {
    var ctx = window._lipilaCtx;
    if (!ctx) return;
    clearTimeout(_lipilaPriceTimer);
    if (!ctx.course || !ctx.term) { _lipilaPayBtnRender(); return; }
    var seq = ++_lipilaPriceSeq, course = ctx.course, term = ctx.term;
    ctx.amount = null; ctx.priceError = false;
    _lipilaPayBtnRender();
    _lipilaPriceTimer = setTimeout(function () {
        callPaymentApi('getLipilaPrice', { course: course, term: term }, 2)
            .then(function (res) {
                if (seq !== _lipilaPriceSeq) return;            // a newer choice superseded this answer
                if (res && res.success && typeof res.amount === 'number') {
                    ctx.amount = res.amount; ctx.priceError = false;
                    var amtEl = document.getElementById('lipilaAmount');
                    if (amtEl) amtEl.textContent = 'K' + res.amount.toFixed(2);
                    _lipilaPriceNote('');
                } else {
                    ctx.priceError = true;
                    _lipilaPriceNote((res && res.message) || 'Instant payment is not available for this plan. Choose another, or pay by screenshot.');
                }
                _lipilaPayBtnRender();
            })
            .catch(function () {
                if (seq !== _lipilaPriceSeq) return;
                ctx.priceError = true;
                _lipilaPriceNote('Could not confirm the price. Check your connection and re-select the term to retry.');
                _lipilaPayBtnRender();
            });
    }, 200);
}

// In-app dialogs. The browser's own boxes are only a fallback if SweetAlert2 did not load.
function _kDialog(opts) {
    return Swal.fire(Object.assign({ background: '#1b263b', color: '#e0e6ed', confirmButtonColor: '#007bff',
        backdrop: 'rgba(13,27,42,0.85)', heightAuto: false }, opts));
}
function kaeriConfirm(title, text, okText) {
    if (typeof Swal === 'undefined') return Promise.resolve(window.confirm(text));
    return _kDialog({ icon: 'question', title: title, text: text, showCancelButton: true,
        confirmButtonText: okText || 'Continue', cancelButtonText: 'Cancel' }).then(r => !!r.isConfirmed);
}
function kaeriAlert(text) {
    if (typeof Swal === 'undefined') return Promise.resolve(window.alert(text));
    return _kDialog({ icon: 'warning', text: text });
}
function kaeriAskEmail(text) {
    if (typeof Swal === 'undefined') return Promise.resolve(window.prompt(text));
    return _kDialog({ title: text, input: 'email', showCancelButton: true, confirmButtonText: 'Verify' })
        .then(r => r.isConfirmed ? r.value : null);
}

function _lipilaAskPriceChange(oldAmt, newAmt, msg) {
    var text = msg || ('The price is now K' + newAmt.toFixed(2) + (typeof oldAmt === 'number' ? ' (was K' + oldAmt.toFixed(2) + ')' : '') + '. Continue?');
    if (typeof Swal === 'undefined') return Promise.resolve(window.confirm(text));
    return Swal.fire({
        icon: 'question', title: 'Price updated', text: text,
        showCancelButton: true, confirmButtonText: 'Pay K' + newAmt.toFixed(2), cancelButtonText: 'Cancel',
        background: '#1b263b', color: '#e0e6ed', confirmButtonColor: '#007bff',
        backdrop: 'rgba(13,27,42,0.85)'
    }).then(function (r) { return !!r.isConfirmed; });
}

function initiateLipila(confirmedAmount) {
    var ctx = window._lipilaCtx;
    var name = (document.getElementById('lipilaFullName').value || '').trim();
    var email = (document.getElementById('lipilaEmail').value || '').trim().toLowerCase();
    var phone = (document.getElementById('lipilaPhone').value || '').trim();
    if (!ctx.course) return _lipilaToast('Select a course', 'warning');
    if (!ctx.term) return _lipilaToast('Select a term', 'warning');
    if (!name) return _lipilaToast('Enter your full name', 'warning');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return _lipilaToast('Enter a valid email', 'warning');
    if (!_lipilaValidPhone(phone)) return _lipilaToast('Enter a valid Zambian mobile number', 'warning');
    if (typeof ctx.amount !== 'number') return _lipilaToast('Still confirming the price — try again in a moment', 'info');

    var course = ctx.course, term = ctx.term, sentAmount = ctx.amount;
    var btn = document.getElementById('lipilaPayBtn');
    if (btn.dataset.busy === '1') return;
    btn.dataset.busy = '1';
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>Starting…';
    var release = function () { btn.dataset.busy = '0'; _lipilaPayBtnRender(); };

    callPaymentApi('initiateLipilaPayment', {
        fullName: name, email: email, course: course, term: term,
        phone: phone, expectedAmount: sentAmount
    }, 3).then(function(res){
        if (res && res.success) {
            btn.dataset.busy = '0';
            ctx.saleId = res.saleId;
            ctx.email = email;
            var started = Date.now();
            try {
                sessionStorage.setItem('lipila_pending_saleId', res.saleId);
                sessionStorage.setItem('lipila_pending_email', email);
                sessionStorage.setItem('lipila_pending_course', course);
                sessionStorage.setItem('lipila_pending_term', term);
                sessionStorage.setItem('lipila_pending_phone', phone);
                sessionStorage.setItem('lipila_pending_amount', Number(res.amount).toFixed(2));
                sessionStorage.setItem('lipila_pending_started', String(started));
                sessionStorage.setItem('student_email', email);
                localStorage.setItem('student_email', email);
            } catch (e) {}
            if (res.pollIntervalMs) ctx.pollIntervalMs = res.pollIntervalMs;
            if (res.abandonTimeoutMinutes) ctx.abandonTimeoutMinutes = res.abandonTimeoutMinutes;

            document.getElementById('lipilaFormView').classList.add('hidden');
            document.getElementById('lipilaPinWaiting').classList.remove('hidden');
            document.getElementById('lipilaPhoneMasked').textContent =
                res.phoneMasked || ('••• ••• ' + phone.slice(-4));
            document.getElementById('lipilaAmountConfirm').textContent = 'K' + Number(res.amount).toFixed(2);
            if (res.reused) _lipilaToast('You already had a payment request open for this plan — resuming it.', 'info');
            startLipilaPolling(started);
            return;
        }
        if (res && res.code === 'PRICE_CHANGED' && typeof res.newAmount === 'number') {
            release();
            _lipilaAskPriceChange(sentAmount, res.newAmount, res.message).then(function (ok) {
                if (ok) { ctx.amount = res.newAmount; var a = document.getElementById('lipilaAmount'); if (a) a.textContent = 'K' + res.newAmount.toFixed(2); _lipilaPayBtnRender(); initiateLipila(); }
                else { lipilaFetchPrice(); }
            });
            return;
        }
        if (res && (res.code === 'LIPILA_UNAVAILABLE' || res.code === 'LIPILA_DOWN' || res.fallbackToManual)) {
            release();
            _lipilaToast(res.message || 'Instant payment is unavailable right now — switching to the screenshot option', 'warning');
            setTimeout(function(){ selectPaymentMethod('manual'); }, 1200);
            return;
        }
        release();
        _lipilaToast((res && res.message) || 'Could not start payment', 'error');
    }).catch(function(){
        release();
        _lipilaToast('Connection error. Please try again.', 'error');
    });
}

function startLipilaPolling(startedAt) {
    var ctx = window._lipilaCtx;
    stopLipilaTimers();                 // bumps ctx._gen so any older poll chain dies

    // Countdown from a wall-clock deadline (accurate even when the tab was throttled in the background)
    var total = (ctx.abandonTimeoutMinutes || 15) * 60;
    var started = startedAt || Date.now();
    var left = function () { return Math.max(0, total - Math.floor((Date.now() - started) / 1000)); };
    updateLipilaCountdown(left());
    ctx.countdown = setInterval(function(){ updateLipilaCountdown(left()); }, 1000);

    var transient = 0, inFlight = false, saleId = ctx.saleId, gen = ctx._gen;
    var ind = function (on) {
        var el = document.getElementById('lipilaTransientIndicator');
        if (el) el.classList.toggle('hidden', !on);
    };
    function schedule() {
        if (ctx.saleId !== saleId || ctx._gen !== gen) return;
        // Back off after repeated hiccups; stay slow while the tab is hidden.
        var base = ctx.pollIntervalMs || 5000;
        var delay = transient >= 3 ? Math.max(base * 3, 15000) : (document.hidden ? Math.max(base * 3, 15000) : base);
        ctx.timer = setTimeout(poll, delay);
    }
    function poll() {
        if (ctx.saleId !== saleId || ctx._gen !== gen || inFlight) return;
        inFlight = true;
        callPaymentApi('checkLipilaPayment', { saleId: saleId, email: ctx.email }, 1)
            .then(function(res){
                inFlight = false;
                if (ctx.saleId !== saleId) return;
                if (!res || res.transient) { transient++; ind(true); return schedule(); }
                transient = 0; ind(false);
                if (res.status === 'completed') return showLipilaSuccess(res);
                if (res.status === 'failed') return showLipilaFailed(res);
                if (res.status === 'held') return showLipilaHeld(res);
                if (res.status === 'expired') return showLipilaExpired(res);
                schedule();                                   // 'pending' → keep polling
            })
            .catch(function(){
                inFlight = false;
                if (ctx.saleId !== saleId) return;
                transient++; ind(true); schedule();
            });
    }
    ctx._poll = poll;
    poll();
}

// Check straight away when the student returns to the tab after approving on their phone.
document.addEventListener('visibilitychange', function () {
    var ctx = window._lipilaCtx;
    if (!document.hidden && ctx && ctx.saleId && ctx.timer && typeof ctx._poll === 'function') {
        clearTimeout(ctx.timer);
        ctx._poll();
    }
});

function updateLipilaCountdown(seconds) {
    var el = document.getElementById('lipilaCountdown');
    if (!el) return;
    if (seconds <= 0) { el.textContent = 'Finalising — this can take a moment…'; return; }
    var m = Math.floor(seconds / 60), s = seconds % 60;
    el.textContent = 'Expires in ' + m + ':' + (s < 10 ? '0' : '') + s;
}

function stopLipilaTimers() {
    if (window._lipilaCtx) {
        window._lipilaCtx._gen = (window._lipilaCtx._gen || 0) + 1;
        if (window._lipilaCtx.timer) { clearTimeout(window._lipilaCtx.timer); window._lipilaCtx.timer = null; }
        if (window._lipilaCtx.countdown) { clearInterval(window._lipilaCtx.countdown); window._lipilaCtx.countdown = null; }
    }
}

function clearLipilaSession() {
    sessionStorage.removeItem('lipila_pending_saleId');
    sessionStorage.removeItem('lipila_pending_email');
    sessionStorage.removeItem('lipila_pending_course');
    sessionStorage.removeItem('lipila_pending_term');
    sessionStorage.removeItem('lipila_pending_phone');
    sessionStorage.removeItem('lipila_pending_amount');
    sessionStorage.removeItem('lipila_pending_started');
}

function showLipilaSuccess(res) {
    stopLipilaTimers();
    clearLipilaSession();
    document.getElementById('lipilaPinWaiting').classList.add('hidden');
    document.getElementById('lipilaSuccess').classList.remove('hidden');
    document.getElementById('lipilaSuccessCode').textContent = res.code || '—';
    document.getElementById('lipilaSuccessScope').textContent =
        (typeof res.amount === 'number' ? 'K' + res.amount.toFixed(2) + ' · ' : '') +
        (res.course ? payScopeLabel(_up(res.course), _up(res.term)) : '');
    document.getElementById('lipilaSuccessEmail').textContent = window._lipilaCtx.email || '';
}

function showLipilaFailed(res) {
    stopLipilaTimers();
    clearLipilaSession();
    document.getElementById('lipilaPinWaiting').classList.add('hidden');
    document.getElementById('lipilaFailed').classList.remove('hidden');
    document.getElementById('lipilaFailedReason').textContent =
        res.message || 'No money was taken. Please try again or use the screenshot option.';
}

function showLipilaHeld(res) {
    stopLipilaTimers();
    clearLipilaSession();
    document.getElementById('lipilaPinWaiting').classList.add('hidden');
    document.getElementById('lipilaHeld').classList.remove('hidden');
}

function showLipilaExpired(res) {
    stopLipilaTimers();
    clearLipilaSession();
    document.getElementById('lipilaPinWaiting').classList.add('hidden');
    document.getElementById('lipilaExpired').classList.remove('hidden');
}

function copyLipilaCode(btn) {
    var code = document.getElementById('lipilaSuccessCode').textContent;
    if (!code || code === '—') return;
    navigator.clipboard.writeText(code).then(function(){
        btn.textContent = '✓ Copied';
        setTimeout(function(){ btn.textContent = 'Copy'; }, 2000);
    }).catch(function(){
        var ta = document.createElement('textarea');
        ta.value = code; document.body.appendChild(ta); ta.select();
        try {
            document.execCommand('copy');
            btn.textContent = '✓ Copied';
            setTimeout(function(){ btn.textContent = 'Copy'; }, 2000);
        } catch(e) {}
        document.body.removeChild(ta);
    });
}

function useLipilaCodeNow() {
    var code = document.getElementById('lipilaSuccessCode').textContent;
    closePaymentModal();
    setTimeout(function(){
        var input = document.getElementById('access-code-input');
        if (input) { input.value = code; input.focus(); }
    }, 300);
}

function retryLipila() {
    document.getElementById('lipilaFailed').classList.add('hidden');
    document.getElementById('lipilaExpired').classList.add('hidden');
    document.getElementById('lipilaHeld').classList.add('hidden');
    document.getElementById('lipilaFormView').classList.remove('hidden');
    var payViewEl = document.getElementById('pay-view');
    var tabsEl = document.querySelector('.tabs');
    if (payViewEl) payViewEl.classList.add('hidden');
    if (tabsEl) tabsEl.style.display = 'none';
    window._lipilaCtx.saleId = null;
    lipilaSyncFromForm();
    lipilaFetchPrice();
}

function fallbackToManual() {
    document.getElementById('lipilaFailed').classList.add('hidden');
    document.getElementById('lipilaExpired').classList.add('hidden');
    document.getElementById('lipilaHeld').classList.add('hidden');
    document.getElementById('lipilaFormView').classList.add('hidden');
    var payViewEl = document.getElementById('pay-view');
    var tabsEl = document.querySelector('.tabs');
    var form = document.getElementById('paymentForm');
    if (payViewEl) payViewEl.classList.remove('hidden');
    if (tabsEl) tabsEl.style.display = '';
    if (form) form.classList.remove('hidden');
}


function handleFile(input) {
    const fileName = document.getElementById('fileName');
    const dropZone = document.getElementById('dropZone');
    if (!fileName || !dropZone) return;

    if (input.files && input.files.length > 0) {
        const file = input.files[0];
        const maxSize = KAERI_CONFIG.maxPaymentScreenshotBytes;
        if (file.size > maxSize) {
            showAlert('warning', 'File Too Large', 'Please upload an image smaller than 5MB.');
            input.value = '';
            fileName.textContent = 'Tap to upload screenshot';
            dropZone.classList.remove('has-file');
            return;
        }
        if (!file.type.startsWith('image/')) {
            showAlert('warning', 'Invalid File', 'Please upload an image file (PNG, JPG, WEBP).');
            input.value = '';
            fileName.textContent = 'Tap to upload screenshot';
            dropZone.classList.remove('has-file');
            return;
        }
        fileName.innerHTML = `<span style="color:#72efdd;">${file.name}</span>`;
        dropZone.classList.add('has-file');
    } else {
        fileName.textContent = 'Tap to upload screenshot';
        dropZone.classList.remove('has-file');
    }
}

function handleSubmit() {
    if (isSubmitting) return;

    const form = document.getElementById('paymentForm');
    const fileInput = document.getElementById('fileInput');
    const file = fileInput?.files[0];

    const fullName = form?.querySelector('input[name="fullName"]')?.value.trim();
    const email = form?.querySelector('input[name="email"]')?.value.trim();
    const course = document.getElementById('courseSelect')?.value;
    const term = document.getElementById('termSelect')?.value;
    const momoNumber = form?.querySelector('input[name="momoNumber"]')?.value.trim();
    const transRef = form?.querySelector('input[name="transRef"]')?.value.trim();

    if (!fullName) return showAlert('warning', 'Missing Field', 'Please enter your full name.');
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showAlert('warning', 'Invalid Email', 'Please enter a valid email address.');
    if (!course) return showAlert('warning', 'Missing Course', 'Please select a course.');
    if (!term) return showAlert('warning', 'Missing Term', 'Please select a term.');
    if (!momoNumber || momoNumber.length < 9) return showAlert('warning', 'Invalid Phone', 'Please enter a valid Mobile Money number.');
    if (!transRef) return showAlert('warning', 'Missing Reference', 'Please enter your transaction reference.');
    if (!file) return showAlert('warning', 'Proof Required', 'Please upload a screenshot of your payment.');

    isSubmitting = true;
    const submitBtn = document.getElementById('paySubmitBtn');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = '<span class="spinner"></span> Processing...';
    }

    const reader = new FileReader();
    reader.onload = function(evt) {
        const payload = {
            fullName, email, course, term,
            phone: momoNumber,
            txnRef: transRef,
            screenshotBase64: evt.target.result
        };

        callPaymentApi('submitPayment', { payload }, KAERI_CONFIG.paymentRetries)
            .then(res => {
                if (res.success) {
                    showAlert('success', 'Submitted!', res.message || 'Payment submitted successfully! Verification takes ~24 hours.')
                        .then(() => {
                            form?.reset();
                            const fn = document.getElementById('fileName');
                            const dz = document.getElementById('dropZone');
                            if (fn) fn.textContent = 'Tap to upload screenshot';
                            if (dz) dz.classList.remove('has-file');
                            updatePrice();
                            closePaymentModal();
                        });
                } else {
                    showAlert('error', 'Submission Failed', res.message || 'An error occurred. Please try again.');
                }
            })
            .catch(() => {
                showAlert('error', 'Network Error', 'Could not reach the server. Please check your connection.');
            })
            .finally(() => {
                isSubmitting = false;
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.innerHTML = '✅ Submit Payment';
                }
            });
    };

    reader.onerror = function() {
        showAlert('error', 'File Error', 'Failed to read the image file. Please try again.');
        isSubmitting = false;
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerHTML = '✅ Submit Payment';
        }
    };

    reader.readAsDataURL(file);
}

/** Current state of an access code in Check Status. Empty if the server sends none. */
function codeStatusHtml(item) {
    const info = ({
        unactivated: ['Unactivated', 'badge-warning', 'Not used yet. Enter this code to activate it.'],
        active:      ['Active', 'badge-success', 'In use.'],
        expired:     ['Expired', 'badge-danger', 'Your access period has ended. Please renew.'],
        revoked:     ['Revoked', 'badge-danger', 'This code is blocked. Please contact support.']
    })[item.codeStatus];
    if (!info) return '';
    const until = item.codeExpiry
        ? (item.codeStatus === 'active' ? ' Expires ' : item.codeStatus === 'expired' ? ' Expired on ' : '')
        : '';
    return `<div style="color:#8899a6;font-size:0.85rem;margin-top:8px;">
        Code: <span class="badge ${info[1]}">${info[0]}</span> ${info[2]}${until ? until + escapeHtml(item.codeExpiry) + '.' : ''}
    </div>`;
}

function checkHistory() {
    if (isChecking) return;
    const email = document.getElementById('checkEmail')?.value.trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return showAlert('warning', 'Invalid Email', 'Please enter a valid email address.');
    }

    isChecking = true;
    const historyList = document.getElementById('historyList');
    if (historyList) {
        historyList.innerHTML = '<div class="skeleton" style="height:60px;"></div><div class="skeleton" style="height:60px;"></div>';
    }

    callPaymentApi('getStudentPurchaseHistory', { email }, 2)
        .then(res => {
            if (!historyList) return;
            historyList.innerHTML = '';
            if (!res.success) {
                historyList.innerHTML = `<p style="text-align:center;color:#8899a6;padding:20px;">${res.message || 'Could not fetch history.'}</p>`;
                return;
            }
            const data = res.data || [];
            if (data.length === 0) {
                historyList.innerHTML = '<p style="text-align:center;color:#8899a6;padding:20px;">No records found for this email.</p>';
                return;
            }
            data.forEach(item => {
                const st = String(item.status || '');
                const badgeClass = st === 'Completed' ? 'badge-success' :
                                   (st === 'Failed' || st === 'Abandoned' || st === 'Timed_Out_Unconfirmed') ? 'badge-danger' : 'badge-warning';
                const statusLabel = ({
                    'Pending_Lipila': 'Processing', 'Paid_Pending_Review': 'Under review', 'Paid_Code_Failed': 'Under review',
                    'Disputed': 'Under review', 'Timed_Out_Unconfirmed': 'Expired', 'Abandoned': 'Expired'
                })[st] || st;
                const methodLabel = item.paymentMethod === 'LIPILA' || item.paymentMethod === 'Lipila' || item.saleId ? '💳 Lipila' : '📱 Screenshot';
                let contentHtml = '';
                if (item.status === 'Completed' && item.accessCode) {
                    contentHtml = `
                        <div class="code-with-copy">
                            <span class="code-text">${escapeHtml(item.accessCode)}</span>
                            <button class="copy-btn" onclick="copyCode('${escapeHtml(item.accessCode)}', this)">
                                <i class="fas fa-copy"></i> Copy
                            </button>
                        </div>
                        ${codeStatusHtml(item)}
                    `;
                } else if (item.status === 'Failed') {
                    contentHtml = `<div style="color:#8899a6;font-size:0.85rem;margin-top:5px;">${escapeHtml(item.verificationNotes || 'Failed')}</div>`;
                } else if (st === 'Pending_Lipila') {
                    contentHtml = `<div style="color:#8899a6;font-size:0.85rem;margin-top:5px;">Waiting for your PIN confirmation on your phone. Your code will appear here once paid.</div>
                        <button class="btn btn-inline btn-secondary" style="width:auto;padding:6px 14px;margin-top:8px;" onclick="checkHistory()">↻ Refresh status</button>`;
                } else if (statusLabel === 'Under review') {
                    contentHtml = `<div style="color:#8899a6;font-size:0.85rem;margin-top:5px;">${escapeHtml(item.verificationNotes || 'Payment received — our team is confirming it. You will get your code by email.')}</div>`;
                } else {
                    contentHtml = `<div style="color:#8899a6;font-size:0.85rem;margin-top:5px;">${escapeHtml(item.verificationNotes || 'Pending...')}</div>`;
                }

                historyList.innerHTML += `
                    <div class="history-item">
                        <div style="display:flex;justify-content:space-between;margin-bottom:5px;">
                            <span style="font-weight:700">${escapeHtml(item.course)} ${escapeHtml(item.term)}</span>
                            <span class="badge ${badgeClass}">${escapeHtml(statusLabel)}</span>
                        </div>
                        <div style="color:#8899a6;font-size:0.85rem;">${escapeHtml(item.date)} • ${methodLabel} • Ref: ${escapeHtml(item.transactionRef || item.saleId || '-')}</div>
                        ${contentHtml}
                    </div>
                `;
            });
        })
        .catch(() => {
            if (historyList) {
                historyList.innerHTML = `<p style="text-align:center;color:#8899a6;padding:20px;">Network error. Please try again later.</p>`;
            }
        })
        .finally(() => {
            isChecking = false;
        });
}

function copyCode(text, btnElement) {
    if (!text) return;
    const original = btnElement.innerHTML;
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text)
            .then(() => {
                btnElement.innerHTML = '✅ Copied!';
                btnElement.classList.add('copied');
                setTimeout(() => {
                    btnElement.innerHTML = original;
                    btnElement.classList.remove('copied');
                }, 2500);
            })
            .catch(() => fallbackCopy(text, btnElement));
    } else {
        fallbackCopy(text, btnElement);
    }
}

function fallbackCopy(text, btnElement) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    try {
        document.execCommand('copy');
        btnElement.innerHTML = '✅ Copied!';
        btnElement.classList.add('copied');
        setTimeout(() => {
            btnElement.innerHTML = '<i class="fas fa-copy"></i> Copy';
            btnElement.classList.remove('copied');
        }, 2500);
    } catch (e) {
        showAlert('warning', 'Copy Failed', 'Could not copy. Please select and copy manually.');
    }
    document.body.removeChild(textarea);
}

function escapeHtml(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

function switchPayTab(tab) {
    const payView = document.getElementById('pay-view');
    const statusView = document.getElementById('status-view');
    const tabButtons = document.querySelectorAll('.tab-btn');
    const tabsContainer = document.querySelector('.tabs');

    // The standalone heading belongs only to Check Status opened from the mobile money screens (see openPayStatus)
    var statusTitleEl = document.getElementById('statusTitle');
    if (statusTitleEl) statusTitleEl.style.display = 'none';

    // Hide any visible Lipila screens when switching to a tab view
    ['payMethodSelector','lipilaFormView','lipilaPinWaiting','lipilaSuccess','lipilaFailed','lipilaHeld','lipilaExpired'].forEach(function(id){
        var el = document.getElementById(id);
        if (el) el.classList.add('hidden');
    });

    // Show the tabs container (may have been hidden by the Lipila method selector)
    if (tabsContainer) tabsContainer.style.display = '';

    tabButtons.forEach(b => b.classList.remove('active'));
    if (payView) payView.classList.add('hidden');
    if (statusView) statusView.classList.add('hidden');

    if (tab === 'pay') {
        tabButtons[0]?.classList.add('active');
        if (payView) payView.classList.remove('hidden');
    } else {
        tabButtons[1]?.classList.add('active');
        if (statusView) statusView.classList.remove('hidden');
    }

    // "← Payment options" is only useful when the student can choose between mobile money and screenshot upload.
    var sb = document.getElementById('statusBackBtn');
    if (sb) sb.style.display = (tab !== 'pay' && window._lipilaCtx && window._lipilaCtx.lipilaEnabled) ? '' : 'none';
}

/** Check Status for the mobile money screens. It is its own screen: no Submit Payment / Check Status tabs
 *  (those belong to the manual screenshot flow), just a heading, a way back, and the email lookup.
 *  The student's email is filled in when we already know it. */
function openPayStatus() {
    switchPayTab('status');
    var tabsEl = document.querySelector('.tabs');
    if (tabsEl) tabsEl.style.display = 'none';
    var title = document.getElementById('statusTitle');
    if (title) title.style.display = '';
    var back = document.getElementById('statusBackBtn');
    if (back) back.style.display = '';
    var inp = document.getElementById('checkEmail');
    if (inp && !inp.value) {
        var ctx = window._lipilaCtx || {};
        var lip = document.getElementById('lipilaEmail');
        var known = ctx.email || sessionStorage.getItem('lipila_pending_email') || (lip && lip.value) ||
                    localStorage.getItem('student_email') || sessionStorage.getItem('student_email') || '';
        if (known) inp.value = known;
    }
}

/** From Check Status back to "How do you want to pay?". */
function backToMethodsFromStatus() {
    var statusViewEl = document.getElementById('status-view');
    var payViewEl = document.getElementById('pay-view');
    var tabsEl = document.querySelector('.tabs');
    if (statusViewEl) statusViewEl.classList.add('hidden');
    if (payViewEl) payViewEl.classList.add('hidden');
    if (tabsEl) tabsEl.style.display = 'none';
    var sb = document.getElementById('statusBackBtn');
    if (sb) sb.style.display = 'none';
    var stt = document.getElementById('statusTitle');
    if (stt) stt.style.display = 'none';
    var sel = document.getElementById('payMethodSelector');
    if (sel) sel.classList.remove('hidden');
}


// ═══════════════════════════════════════════════════════════
// ═══ LIPILA VISIBILITY HANDLER (Patch 3.4) ═══
// ═══════════════════════════════════════════════════════════
document.addEventListener('visibilitychange', function(){
    if (document.hidden && window._lipilaCtx && window._lipilaCtx.timer) {
        clearInterval(window._lipilaCtx.timer);
        window._lipilaCtx.timer = null;
    } else if (!document.hidden && window._lipilaCtx && window._lipilaCtx.saleId && !window._lipilaCtx.timer) {
        var pinWaiting = document.getElementById('lipilaPinWaiting');
        if (pinWaiting && !pinWaiting.classList.contains('hidden')) {
            startLipilaPolling();
        }
    }
});
// ============================================================
// === 6. QUIZ ENGINE with Tiered Access ===
// === v1.1 PATCH: paid MCQ wizard (3 screens) — demo contract untouched ===
// === v1.3 PATCH: demo MCQ bulk-select picker (multi-select sub-topics),
//                 fixed 10 questions/run, shuffle forced ON ===
// === v1.6 PATCH: naturalSort applied to unit and sub-topic ordering ===
// ============================================================

// ────────────────────────────────────────────────────────────
// ── MCQ wizard state (paid only; demo never touches it) ────
// ────────────────────────────────────────────────────────────
const mcqSetupState = {
    selectedUnits:  new Set(),
    selectedSubs:   {},          // { unitName: Set<subName> }
    orderedUnits:   [],          // sequence of units to walk through
    subScreenIndex: 0,
    count:          10,
    shuffleQs:      true,
    shuffleOpts:    true,
    groupByTopic:   false
};

// ────────────────────────────────────────────────────────────
// ── Demo MCQ picker state (bulk-select, resets on course change)
// ────────────────────────────────────────────────────────────
const _demoMcqState = {
    step:               'unit',              // 'unit' | 'sub'
    selectedUnit:       null,                // single unit context when in 'sub' step
    selectedSubsByUnit: {}                   // { unitName: Set<subName> } — persists across unit switches
};

function resetMcqWizardState() {
    mcqSetupState.selectedUnits.clear();
    mcqSetupState.selectedSubs   = {};
    mcqSetupState.orderedUnits   = [];
    mcqSetupState.subScreenIndex = 0;
    mcqSetupState.count          = 10;
    mcqSetupState.shuffleQs      = true;
    mcqSetupState.shuffleOpts    = true;
    mcqSetupState.groupByTopic   = false;

    _demoMcqState.step               = 'unit';
    _demoMcqState.selectedUnit       = null;
    _demoMcqState.selectedSubsByUnit = {};
}

// ────────────────────────────────────────────────────────────
// ── Topic index — group questions by mainTopic + topic ─────
// ────────────────────────────────────────────────────────────
function buildMcqTopicIndex(questions) {
    const index = {};
    for (const q of questions) {
        const unit = q.mainTopic || 'Ungrouped';
        const sub  = q.topic     || 'General';
        if (!index[unit]) index[unit] = {};
        if (!index[unit][sub]) index[unit][sub] = [];
        index[unit][sub].push(q);
    }
    return index;
}

// Escape a string for inline onclick use (only \\ and ')
function _escInline(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// Read how many demo attempts remain for this term.
function _demoAttemptsLeft() {
    const key = 'demo_mcq_used_' + currentTermKey;
    const used = parseInt(localStorage.getItem(key) || '0');
    return Math.max(0, getDemoLimit('mcq') - used);
}

// ────────────────────────────────────────────────────────────
// ── Entry point (unchanged name — HTML depends on it) ──────
// ────────────────────────────────────────────────────────────
function renderQuiz() {
    // FREE USER: peek only — do NOT consume. Consumption happens on Start.
    if (!hasFullAccess && !canUseDemo('mcq')) {
        showAppNotification('Demo limit reached. Unlock Full Access!', 'warning');
        openPaymentModal();
        return;
    }

    // Same entry screen for demo and paid students: Quick Quiz or Custom Quiz.
    renderMcqEntry();
}

// ────────────────────────────────────────────────────────────
// ── MCQ entry screen — Quick Quiz (direct) / Custom Quiz (existing wizard)
// ────────────────────────────────────────────────────────────
function renderMcqEntry() {
    // No questions loaded: let the existing screens show their own empty/retry message.
    if (!currentMcqData || currentMcqData.length === 0) {
        renderCustomMcq();
        return;
    }

    const container = document.getElementById('quiz-form');
    container.innerHTML = '';
    document.getElementById('result').innerHTML = '';
    currentQuizType = 'mcqEntry';
    updateProgress(0, 0);

    const attemptsLeft = hasFullAccess ? 0 : _demoAttemptsLeft();
    const demoNote = hasFullAccess ? ''
        : '<div style="text-align:center;margin-bottom:16px;color:#ffc107;font-size:0.82em;'
        + 'background:#0d1b2a;border:1px solid #3e506e;border-radius:6px;padding:8px;">'
        + '🔒 Demo Mode: <strong>' + attemptsLeft + ' attempt' + (attemptsLeft === 1 ? '' : 's') + '</strong> remaining'
        + '</div>';

    const cardStyle = 'width:100%;box-sizing:border-box;text-align:left;cursor:pointer;'
        + 'border-radius:12px;padding:18px 16px;margin:0 0 12px 0;display:block;';

    container.innerHTML = '<div style="max-width:560px;margin:0 auto;">'
        + _mcqPoolBannerHtml()
        + '<div style="text-align:center;margin-bottom:20px;">'
        + '<h2 style="color:white;margin:0 0 4px 0;">📝 MCQ Practice</h2>'
        + '<p style="color:#a0a8b4;font-size:0.85em;margin:0;">'
        + currentCourse + ' ' + currentTerm + ' · ' + currentMcqData.length + ' questions</p></div>'
        + demoNote
        + '<button type="button" id="mcq-quick-btn" onclick="startQuickMcq()" style="' + cardStyle
        + 'background:#28a745;border:2px solid #34c759;color:white;">'
        + '<div style="font-size:1.1em;font-weight:700;">⚡ Quick Quiz</div>'
        + '<div style="font-size:0.82em;opacity:0.9;margin-top:4px;font-weight:400;">'
        + 'Start now · 10 random questions</div></button>'
        + '<button type="button" id="mcq-custom-btn" onclick="renderCustomMcq()" style="' + cardStyle
        + 'background:#1e2a3a;border:2px solid #2b3a55;color:white;">'
        + '<div style="font-size:1.1em;font-weight:700;">🎯 Custom Quiz</div>'
        + '<div style="font-size:0.82em;color:#a0a8b4;margin-top:4px;font-weight:400;">'
        + 'Choose your units and sub-topics</div></button>'
        + '<button type="button" onclick="exitQuiz()" class="back-button" '
        + 'style="width:100%;margin:8px 0 0 0;">⬅️ Back to Menu</button>'
        + '</div>';
}

// Custom Quiz = the original, unchanged selection flow.
function renderCustomMcq() {
    if (!hasFullAccess) {
        if (!canUseDemo('mcq')) {
            showAppNotification('Demo limit reached. Unlock Full Access!', 'warning');
            openPaymentModal();
            return;
        }
        renderDemoMcqPicker();
        return;
    }
    renderMcqMenu();
}

// Quick Quiz = 10 random questions from the student's accessible pool,
// built by the existing quiz engine (same access/demo-charge rules as Start).
async function startQuickMcq() {
    if (!currentMcqData || currentMcqData.length === 0) {
        showAppNotification('⚠️ No questions available yet', 'warning');
        return;
    }

    // CHARGE POINT — same rule as the demo Start button.
    if (!hasFullAccess) {
        if (!canUseDemo('mcq')) {
            showAppNotification('Demo limit reached. Unlock Full Access!', 'warning');
            openPaymentModal();
            return;
        }
        if (!(await _learnUse('mcq'))) return;
    }

    const tree = buildMcqTopicIndex(currentMcqData);
    const quickState = {
        selectedUnits: new Set(Object.keys(tree)),
        selectedSubs:  {},
        count:         10,
        shuffleQs:     true,
        shuffleOpts:   true,
        groupByTopic:  false
    };
    Object.keys(tree).forEach(function (u) {
        quickState.selectedSubs[u] = new Set(Object.keys(tree[u]));
    });
    const opts = { shuffleQs: true, shuffleOpts: true, groupByTopic: false };

    const questions = buildMcqQuiz(tree, quickState, opts);
    if (questions.length === 0) {
        showAppNotification('⚠️ Could not build quiz', 'warning');
        return;
    }

    currentQuizData      = questions;
    currentQuizType      = 'mcq';
    currentQuestionIndex = 0;
    currentScore         = 0;
    isSubmissionLocked   = false;

    logAnalyticsEvent('quiz_start', 'MCQ QUICK · ' + questions.length + 'Q');

    document.getElementById('result').innerHTML = '';
    displayMcqQuestion();
}

// ────────────────────────────────────────────────────────────
// ── Demo picker router — chooses which step to render ──────
// ────────────────────────────────────────────────────────────
function renderDemoMcqPicker() {
    if (!currentMcqData || currentMcqData.length === 0) {
        const container = document.getElementById('quiz-form');
        container.innerHTML = '<div style="text-align:center;padding:40px 20px;">'
            + _emptyOrRetrying('mcq', '<h3>📭 No questions yet</h3>'
            + '<p style="color:#a0a8b4;">No MCQ content for ' + currentCourse + ' ' + currentTerm + '.</p>')
            + '</div>';
        return;
    }

    const tree  = buildMcqTopicIndex(currentMcqData);
    const units = Object.keys(tree).sort(naturalSort);

    // Reset step context only — keep selectedSubsByUnit so Try Again / unit switches persist picks.
    _demoMcqState.selectedUnit = null;

    // If the term has only one unit, skip the unit step.
    if (units.length === 1) {
        _demoMcqState.selectedUnit = units[0];
        _demoMcqState.step         = 'sub';
        renderDemoSubPicker(units[0]);
        return;
    }

    _demoMcqState.step = 'unit';
    renderDemoUnitPicker();
}

// ────────────────────────────────────────────────────────────
// ── Demo step 1 — unit picker (only if term has > 1 unit) ──
// ────────────────────────────────────────────────────────────
function renderDemoUnitPicker() {
    const container = document.getElementById('quiz-form');
    container.innerHTML = '';
    document.getElementById('result').innerHTML = '';
    currentQuizType = 'mcqDemoUnit';
    updateProgress(0, 0);

    const tree  = buildMcqTopicIndex(currentMcqData);
    const units = Object.keys(tree).sort(naturalSort);
    const attemptsLeft = _demoAttemptsLeft();

    let html = '<div style="max-width:560px;margin:0 auto;">'
        + _mcqPoolBannerHtml()
        + '<div style="text-align:center;margin-bottom:22px;">'
        + '<h2 style="color:white;margin:0 0 4px 0;">📚 Choose a Unit</h2>'
        + '<p style="color:#a0a8b4;font-size:0.85em;margin:0;">'
        + currentCourse + ' ' + currentTerm + ' · ' + units.length + ' units · ' + currentMcqData.length + ' questions'
        + '</p></div>'
        + '<div style="text-align:center;margin-bottom:16px;color:#ffc107;font-size:0.82em;'
        + 'background:#0d1b2a;border:1px solid #3e506e;border-radius:6px;padding:8px;">'
        + '🔒 Demo Mode: <strong>' + attemptsLeft + ' attempt' + (attemptsLeft === 1 ? '' : 's') + '</strong> remaining'
        + '</div>'
        + '<div>';

    units.forEach(function (u) {
        const subs = Object.keys(tree[u]);
        const qCount = subs.reduce(function (s, k) { return s + tree[u][k].length; }, 0);
        const safeU = _escInline(u);

        // Badge: how many sub-topics ticked in this unit
        const pickedSet = _demoMcqState.selectedSubsByUnit[u];
        const pickedCount = pickedSet ? pickedSet.size : 0;
        const badge = pickedCount > 0
            ? '<div style="font-size:0.72em;color:#72efdd;font-weight:700;'
              + 'background:#0d1b2a;padding:2px 8px;border-radius:10px;display:inline-block;margin-top:4px;">'
              + '● ' + pickedCount + ' selected</div>'
            : '';

        html += '<div class="demo-mcq-unit-row" '
            + 'onclick="demoSelectUnit(\'' + safeU + '\')" '
            + 'style="background:#1e2a3a;border:2px solid ' + (pickedCount > 0 ? '#28a745' : '#2b3a55') + ';'
            + 'border-radius:10px;padding:16px;margin-bottom:10px;cursor:pointer;transition:0.2s;">'
            + '<div style="display:flex;align-items:center;gap:12px;">'
            + '<div style="flex:1;">'
            + '<div style="color:white;font-size:1em;font-weight:600;line-height:1.3;">' + u + '</div>'
            + '<div style="color:#a0a8b4;font-size:0.78em;margin-top:3px;">'
            + subs.length + ' sub-topics · ' + qCount + ' questions</div>'
            + badge
            + '</div>'
            + '<div style="color:#72efdd;font-size:1.2em;font-weight:700;">→</div>'
            + '</div></div>';
    });

    html += '</div>'
        + '<button type="button" onclick="exitQuiz()" class="back-button" '
        + 'style="width:100%;margin:16px 0 0 0;">⬅️ Back to Menu</button>'
        + '</div>';

    container.innerHTML = html;
}

function demoSelectUnit(unit) {
    _demoMcqState.selectedUnit = unit;
    _demoMcqState.step         = 'sub';

    // Do NOT reset subs for this unit — keep any prior selections.
    if (!_demoMcqState.selectedSubsByUnit[unit]) {
        _demoMcqState.selectedSubsByUnit[unit] = new Set();
    }

    renderDemoSubPicker(unit);
}

// ────────────────────────────────────────────────────────────
// ── Demo step 2 — bulk-select sub-topic picker ─────────────
// ────────────────────────────────────────────────────────────
// UX: checkboxes instead of radios. User can pick any combination.
// Run length is fixed at 10 (or fewer if the pool is smaller).
// Shuffle is forced ON as an operator default.
function renderDemoSubPicker(unit) {
    const container = document.getElementById('quiz-form');
    container.innerHTML = '';
    document.getElementById('result').innerHTML = '';
    currentQuizType = 'mcqDemoSub';
    updateProgress(0, 0);

    const tree  = buildMcqTopicIndex(currentMcqData);
    const subs  = Object.keys(tree[unit] || {}).sort(naturalSort);
    const units = Object.keys(tree).sort(naturalSort);
    const multiUnit = units.length > 1;
    const attemptsLeft = _demoAttemptsLeft();
    const safeU = _escInline(unit);

    // Read this unit's persistent selection (defaults to empty Set)
    const selectedSubs = _demoMcqState.selectedSubsByUnit[unit] || new Set();

    let html = '<div style="max-width:560px;margin:0 auto;">'
        + (multiUnit ? '' : _mcqPoolBannerHtml())
        + '<div style="text-align:center;margin-bottom:20px;">';

    if (multiUnit) {
        html += '<div style="color:#a0a8b4;font-size:0.8em;letter-spacing:1px;'
            + 'text-transform:uppercase;margin-bottom:6px;">'
            + '<span onclick="renderDemoUnitPicker()" style="cursor:pointer;color:#72efdd;">← All units</span>'
            + '</div>';
    }

    html += '<h2 style="color:white;margin:0 0 4px 0;">📖 ' + unit + '</h2>'
        + '<p style="color:#a0a8b4;font-size:0.85em;margin:0;">'
        + subs.length + ' sub-topics · pick any combination'
        + '</p></div>'
        + '<div style="text-align:center;margin-bottom:16px;color:#ffc107;font-size:0.82em;'
        + 'background:#0d1b2a;border:1px solid #3e506e;border-radius:6px;padding:8px;">'
        + '🔒 Demo Mode: <strong>' + attemptsLeft + ' attempt' + (attemptsLeft === 1 ? '' : 's') + '</strong> remaining'
        + '</div>'
        + '<div style="display:flex;gap:8px;margin:0 0 12px 0;">'
        + '<button type="button" onclick="demoSelectAllSubs(true)" style="flex:1;background:#2b3a55;color:#72efdd;border:1px solid #3e506e;padding:10px;border-radius:8px;font-weight:600;cursor:pointer;margin:0;">✓ All</button>'
        + '<button type="button" onclick="demoSelectAllSubs(false)" style="flex:1;background:#2b3a55;color:#a0a8b4;border:1px solid #3e506e;padding:10px;border-radius:8px;font-weight:600;cursor:pointer;margin:0;">✗ None</button>'
        + '</div>'
        + '<div id="demo-mcq-sub-list">';

    subs.forEach(function (sub) {
        const qCount = tree[unit][sub].length;
        const isSelected = selectedSubs.has(sub);
        const safeS = _escInline(sub);
        html += '<div class="demo-mcq-sub-row" data-unit="' + safeU + '" data-sub="' + safeS + '" '
            + 'onclick="demoToggleSub(\'' + safeS + '\')" '
            + 'style="background:#1e2a3a;border:2px solid ' + (isSelected ? '#28a745' : '#2b3a55') + ';'
            + 'border-radius:10px;padding:14px 16px;margin-bottom:10px;display:flex;align-items:center;gap:14px;cursor:pointer;">'
            + '<div class="demo-mcq-cb" style="width:18px;height:18px;border-radius:4px;border:2px solid '
                + (isSelected ? '#28a745' : '#3e506e') + ';background:'
                + (isSelected ? '#28a745' : 'transparent') + ';flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:0.75em;color:white;font-weight:900;">'
                + (isSelected ? '✓' : '')
            + '</div>'
            + '<div style="flex:1;">'
            + '<div style="color:white;font-size:0.95em;font-weight:600;">' + sub + '</div>'
            + '<div style="color:#a0a8b4;font-size:0.75em;margin-top:2px;">' + qCount + ' question' + (qCount === 1 ? '' : 's') + '</div>'
            + '</div>'
            + '</div>';
    });

    html += '</div>'
        + '<div id="demo-mcq-summary" style="background:#0d1b2a;border:1px solid #3e506e;'
            + 'border-radius:8px;padding:12px;text-align:center;color:#a0a8b4;font-size:0.88em;'
            + 'margin:16px 0;"></div>'
        + '<button type="button" id="demo-mcq-start" onclick="startDemoSubTopicMcq()" '
            + 'style="width:100%;background:#28a745;color:white;border:none;padding:14px;'
            + 'border-radius:8px;font-weight:700;font-size:1em;margin:0 0 12px 0;'
            + 'opacity:0.5;cursor:not-allowed;" disabled>'
            + '▶️ Select sub-topics above</button>'
        + '<div style="background:#0d1b2a;border:1px dashed #ffc107;border-radius:8px;'
            + 'padding:12px 14px;text-align:center;font-size:0.82em;color:#a0a8b4;line-height:1.5;">'
            + '<span style="color:#ffc107;font-weight:700;">🔓 Unlock to set question counts, '
            + 'control shuffling, and group by sub-topic</span>'
            + '</div>'
        + '<button type="button" onclick="exitQuiz()" class="back-button" '
            + 'style="width:100%;margin:12px 0 0 0;">⬅️ Back to Menu</button>'
        + '</div>';

    container.innerHTML = html;
    _updateDemoMcqSummary();
}

function demoToggleSub(sub) {
    const unit = _demoMcqState.selectedUnit;
    if (!_demoMcqState.selectedSubsByUnit[unit]) {
        _demoMcqState.selectedSubsByUnit[unit] = new Set();
    }
    const set = _demoMcqState.selectedSubsByUnit[unit];

    if (set.has(sub)) set.delete(sub);
    else              set.add(sub);

    document.querySelectorAll('.demo-mcq-sub-row').forEach(function (row) {
        const isSelected = set.has(row.dataset.sub);
        row.style.border = isSelected ? '2px solid #28a745' : '2px solid #2b3a55';
        const cb = row.querySelector('.demo-mcq-cb');
        if (cb) {
            cb.style.border     = isSelected ? '2px solid #28a745' : '2px solid #3e506e';
            cb.style.background = isSelected ? '#28a745' : 'transparent';
            cb.textContent      = isSelected ? '✓' : '';
        }
    });
    _updateDemoMcqSummary();
}

function demoSelectAllSubs(selectAll) {
    const tree = buildMcqTopicIndex(currentMcqData);
    const unit = _demoMcqState.selectedUnit;
    const subs = Object.keys(tree[unit] || {});

    _demoMcqState.selectedSubsByUnit[unit] = selectAll ? new Set(subs) : new Set();
    const set = _demoMcqState.selectedSubsByUnit[unit];

    document.querySelectorAll('.demo-mcq-sub-row').forEach(function (row) {
        const isSelected = set.has(row.dataset.sub);
        row.style.border = isSelected ? '2px solid #28a745' : '2px solid #2b3a55';
        const cb = row.querySelector('.demo-mcq-cb');
        if (cb) {
            cb.style.border     = isSelected ? '2px solid #28a745' : '2px solid #3e506e';
            cb.style.background = isSelected ? '#28a745' : 'transparent';
            cb.textContent      = isSelected ? '✓' : '';
        }
    });
    _updateDemoMcqSummary();
}

// Honest summary — real pool count, real run count, operator-fixed 10.
function _updateDemoMcqSummary() {
    const el  = document.getElementById('demo-mcq-summary');
    const btn = document.getElementById('demo-mcq-start');
    if (!el || !btn) return;

    const unit = _demoMcqState.selectedUnit;
    const set  = _demoMcqState.selectedSubsByUnit[unit] || new Set();

    if (!unit || set.size === 0) {
        el.innerHTML = 'Select one or more sub-topics to begin';
        btn.disabled = true;
        btn.style.opacity = '0.5';
        btn.style.cursor = 'not-allowed';
        btn.textContent = '▶️ Select sub-topics above';
        return;
    }

    const tree = buildMcqTopicIndex(currentMcqData);
    let poolSize = 0;
    set.forEach(function (sub) {
        poolSize += ((tree[unit] && tree[unit][sub]) || []).length;
    });

    const runCount = Math.min(10, poolSize);

    el.innerHTML = '<strong style="color:#72efdd;">' + runCount + '</strong> question'
        + (runCount === 1 ? '' : 's')
        + ' from <strong style="color:#72efdd;">' + set.size + '</strong> sub-topic'
        + (set.size === 1 ? '' : 's')
        + ' <span style="color:#a0a8b4;">(of ' + poolSize + ' available)</span>';

    btn.disabled = false;
    btn.style.opacity = '1';
    btn.style.cursor = 'pointer';
    btn.textContent = '▶️ Start ' + runCount + '-question quiz';
}

async function startDemoSubTopicMcq() {
    const unit = _demoMcqState.selectedUnit;
    const set  = unit ? _demoMcqState.selectedSubsByUnit[unit] : null;

    if (!unit || !set || set.size === 0) {
        showAppNotification('⚠️ Select at least one sub-topic', 'warning');
        return;
    }

    // ── CHARGE POINT — the moment of no return. ──
    if (!hasFullAccess) {
        if (!canUseDemo('mcq')) {
            showAppNotification('Demo limit reached. Unlock Full Access!', 'warning');
            openPaymentModal();
            return;
        }
        if (!(await _learnUse('mcq'))) return;
    }

    const tree = buildMcqTopicIndex(currentMcqData);
    const demoState = {
        selectedUnits: new Set([unit]),
        selectedSubs:  { [unit]: new Set(set) },
        count:         10,
        shuffleQs:     true,
        shuffleOpts:   true,
        groupByTopic:  false
    };
    const opts = { shuffleQs: true, shuffleOpts: true, groupByTopic: false };

    const questions = buildMcqQuiz(tree, demoState, opts);
    if (questions.length === 0) {
        showAppNotification('⚠️ Could not build quiz', 'warning');
        return;
    }

    currentQuizData      = questions;
    currentQuizType      = 'mcq';
    currentQuestionIndex = 0;
    currentScore         = 0;
    isSubmissionLocked   = false;

    logAnalyticsEvent('quiz_start',
        'MCQ DEMO · ' + set.size + ' sub-topics · ' + questions.length + 'Q');

    document.getElementById('result').innerHTML = '';
    displayMcqQuestion();
}

// ────────────────────────────────────────────────────────────
// ── Paid wizard screen 1: main topics ──────────────────────
// ────────────────────────────────────────────────────────────
function renderMcqMenu() {
    const container = document.getElementById('quiz-form');
    container.innerHTML = '';
    document.getElementById('result').innerHTML = '';
    currentQuizType = 'mcqMenu';
    updateProgress(0, 0);

    if (!currentMcqData || currentMcqData.length === 0) {
        container.innerHTML = '<div style="text-align:center;padding:40px 20px;">'
            + _emptyOrRetrying('mcq', '<h3>📭 No questions yet</h3>'
            + '<p style="color:#a0a8b4;">No MCQ content for ' + currentCourse + ' ' + currentTerm + '.</p>')
            + '</div>';
        return;
    }

    const tree  = buildMcqTopicIndex(currentMcqData);
    const units = Object.keys(tree).sort(naturalSort);

    if (mcqSetupState.selectedUnits.size === 0 && mcqSetupState.orderedUnits.length === 0) {
        units.forEach(function (u) {
            mcqSetupState.selectedUnits.add(u);
            mcqSetupState.selectedSubs[u] = new Set(Object.keys(tree[u]));
        });
        mcqSetupState.orderedUnits = units.slice();
    } else {
        Array.from(mcqSetupState.selectedUnits).forEach(function (u) {
            if (!tree[u]) {
                mcqSetupState.selectedUnits.delete(u);
                delete mcqSetupState.selectedSubs[u];
            }
        });
        Object.keys(mcqSetupState.selectedSubs).forEach(function (u) {
            if (!tree[u]) { delete mcqSetupState.selectedSubs[u]; return; }
            const validSubs = new Set(Object.keys(tree[u]));
            const current = mcqSetupState.selectedSubs[u];
            if (!current) return;
            Array.from(current).forEach(function (s) { if (!validSubs.has(s)) current.delete(s); });
        });
    }

    mcqMenuNormalize();                 // a unit with no sub-topics is not selected
    mcqSetupState.menuUnits = units;    // row i of the list is units[i]

    let html = '<div style="max-width:560px;margin:0 auto;">'
        + _mcqPoolBannerHtml()
        + '<div style="text-align:center;margin-bottom:22px;">'
        + '<h2 style="color:white;margin:0 0 4px 0;">📚 Select Main Topic</h2>'
        + '<p style="color:#a0a8b4;font-size:0.85em;margin:0;">'
        + currentCourse + ' ' + currentTerm + ' · ' + currentMcqData.length + ' questions · ' + units.length + ' units'
        + '</p></div>'
        + '<div style="display:flex;gap:8px;margin:0 0 10px 0;">'
        + '<button type="button" onclick="mcqMenuSelectAllUnits(true)" style="flex:1;background:#2b3a55;color:#72efdd;border:1px solid #3e506e;padding:10px;border-radius:8px;font-weight:600;cursor:pointer;margin:0;">✓ All</button>'
        + '<button type="button" onclick="mcqMenuSelectAllUnits(false)" style="flex:1;background:#2b3a55;color:#a0a8b4;border:1px solid #3e506e;padding:10px;border-radius:8px;font-weight:600;cursor:pointer;margin:0;">✗ None</button>'
        + '</div>'
        + '<div id="mcq-menu-summary" style="background:#0d1b2a;border:1px solid #3e506e;border-radius:8px;padding:12px;text-align:center;color:#a0a8b4;font-size:0.88em;margin-bottom:14px;"></div>'
        + '<div id="mcq-unit-list">';

    units.forEach(function (u) {
        const subs = Object.keys(tree[u]);
        const qCount = subs.reduce(function (s, k) { return s + tree[u][k].length; }, 0);
        const checked = mcqSetupState.selectedUnits.has(u);
        const ratio = mcqSetupState.selectedSubs[u] ? mcqSetupState.selectedSubs[u].size / subs.length : 0;
        const cbState = (!checked || ratio === 0) ? 'unchecked' : (ratio === 1) ? 'checked' : 'partial';
        const safeU = _escInline(u);

        html += '<div class="mcq-unit-row" style="background:#1e2a3a;border:2px solid ' + (cbState === 'unchecked' ? '#2b3a55' : '#28a745') + ';border-radius:10px;padding:14px 16px;margin-bottom:10px;display:flex;align-items:center;gap:14px;cursor:pointer;">'
            + '<label class="mcq-hit" style="display:flex;align-items:center;justify-content:center;align-self:stretch;margin:-14px 0 -14px -16px;padding:0 6px 0 16px;min-width:52px;cursor:pointer;"><input type="checkbox" class="mcq-unit-cb" data-unit="' + safeU + '" ' + (cbState === 'checked' ? 'checked' : '') + (cbState === 'partial' ? ' data-partial="1"' : '') + ' onclick="event.stopPropagation(); mcqMenuToggleUnit(\'' + safeU + '\', this.checked)" style="transform:scale(1.3);accent-color:#72efdd;cursor:pointer;flex-shrink:0;"></label>'
            + '<div style="flex:1;" onclick="mcqMenuDrillUnit(\'' + safeU + '\')">'
            + '<div style="color:white;font-size:1em;font-weight:600;line-height:1.3;">' + u + '</div>'
            + '<div style="color:#a0a8b4;font-size:0.78em;margin-top:3px;">' + subs.length + ' sub-topics · ' + qCount + ' questions</div>'
            + '</div>'
            + '<div style="color:#72efdd;font-size:1.2em;font-weight:700;" onclick="mcqMenuDrillUnit(\'' + safeU + '\')">→</div>'
            + '</div>';
    });

    html += '</div>'
        + '<button type="button" onclick="mcqMenuContinue()" style="width:100%;background:#28a745;color:white;border:none;padding:14px;border-radius:8px;font-weight:700;font-size:1em;cursor:pointer;margin:0 0 8px 0;">Continue →</button>'
        + '<button type="button" onclick="exitQuiz()" class="back-button" style="width:100%;margin:0;">⬅️ Back to Menu</button>'
        + '</div>';

    container.innerHTML = html;
    mcqMenuSyncRows(tree);
    mcqMenuUpdateSummary(tree);
}

function mcqMenuToggleUnit(unit, checked) {
    const tree = buildMcqTopicIndex(currentMcqData);
    if (checked) {
        // Always the full list of sub-topics. Keeping an old, empty selection is what made a box refuse to tick.
        mcqSetupState.selectedUnits.add(unit);
        mcqSetupState.selectedSubs[unit] = new Set(Object.keys(tree[unit] || {}));
    } else {
        mcqSetupState.selectedUnits.delete(unit);
        delete mcqSetupState.selectedSubs[unit];
    }
    // Update the rows in place. Drawing the whole list again sent the page back to the top on every tap.
    mcqMenuSyncRows(tree);
    mcqMenuUpdateSummary(tree);
}

// A unit with no sub-topics chosen is not a selected unit.
function mcqMenuNormalize() {
    Array.from(mcqSetupState.selectedUnits).forEach(function (u) {
        const s = mcqSetupState.selectedSubs[u];
        if (!s || s.size === 0) {
            mcqSetupState.selectedUnits.delete(u);
            delete mcqSetupState.selectedSubs[u];
        }
    });
}

// Ticks, the dash for a partly chosen unit, and the green border always follow the saved selection.
function mcqMenuSyncRows(tree) {
    const units = mcqSetupState.menuUnits || [];
    document.querySelectorAll('#mcq-unit-list .mcq-unit-row').forEach(function (row, i) {
        const u = units[i];
        const cb = row.querySelector('input.mcq-unit-cb');
        if (!cb || u === undefined) return;
        const total = Object.keys((tree && tree[u]) || {}).length;
        const sel = (mcqSetupState.selectedUnits.has(u) && mcqSetupState.selectedSubs[u]) ? mcqSetupState.selectedSubs[u].size : 0;
        cb.checked = total > 0 && sel === total;
        cb.indeterminate = sel > 0 && sel < total;
        row.style.border = '2px solid ' + (sel > 0 ? '#28a745' : '#2b3a55');
    });
}

function mcqMenuSelectAllUnits(checked) {
    const tree = buildMcqTopicIndex(currentMcqData);
    if (checked) {
        Object.keys(tree).forEach(function (u) {
            mcqSetupState.selectedUnits.add(u);
            mcqSetupState.selectedSubs[u] = new Set(Object.keys(tree[u]));
        });
    } else {
        mcqSetupState.selectedUnits.clear();
        mcqSetupState.selectedSubs = {};
    }
    mcqMenuSyncRows(tree);          // in place: no jump to the top
    mcqMenuUpdateSummary(tree);
}

function mcqMenuUpdateSummary(tree) {
    const el = document.getElementById('mcq-menu-summary');
    if (!el) return;
    mcqMenuNormalize();
    let subCount = 0;
    let qCount = 0;
    mcqSetupState.selectedUnits.forEach(function (u) {
        const subs = mcqSetupState.selectedSubs[u];
        if (!subs) return;
        subCount += subs.size;
        subs.forEach(function (s) { qCount += ((tree[u] && tree[u][s]) || []).length; });
    });
    if (mcqSetupState.selectedUnits.size === 0) {
        el.innerHTML = 'No units selected';
    } else {
        el.innerHTML = '<strong style="color:#72efdd;">' + mcqSetupState.selectedUnits.size + '</strong> units · '
            + '<strong style="color:#72efdd;">' + subCount + '</strong> sub-topics · '
            + '<strong style="color:#72efdd;">' + qCount + '</strong> questions';
    }
}

function mcqMenuDrillUnit(unit) {
    const tree = buildMcqTopicIndex(currentMcqData);
    const subs = Object.keys(tree[unit] || {}).sort(naturalSort);
    if (subs.length === 0) {
        showAppNotification("No sub-topics in this unit.", "info");
        return;
    }
    const cur = mcqSetupState.selectedSubs[unit];
    if (!mcqSetupState.selectedUnits.has(unit) || !cur || cur.size === 0) {
        mcqSetupState.selectedUnits.add(unit);
        mcqSetupState.selectedSubs[unit] = new Set(subs);
    }
    mcqSetupState.orderedUnits = [unit].concat(
        Array.from(mcqSetupState.selectedUnits).filter(function (u) { return u !== unit; })
    );
    mcqSetupState.subScreenIndex = 0;
    renderMcqSubTopicMenu();
}

function mcqMenuContinue() {
    mcqMenuNormalize();
    if (mcqSetupState.selectedUnits.size === 0) {
        showAppNotification("⚠️ Select at least one unit", "warning");
        return;
    }
    mcqSetupState.orderedUnits = Array.from(mcqSetupState.selectedUnits).sort(naturalSort);
    mcqSetupState.subScreenIndex = 0;
    renderMcqSubTopicMenu();
}

// ────────────────────────────────────────────────────────────
// ── Paid wizard screen 2: sub-topics per unit ──────────────
// ────────────────────────────────────────────────────────────
function renderMcqSubTopicMenu() {
    const container = document.getElementById('quiz-form');
    container.innerHTML = '';
    document.getElementById('result').innerHTML = '';
    currentQuizType = 'mcqSubMenu';
    updateProgress(0, 0);

    const tree = buildMcqTopicIndex(currentMcqData);
    const unit = mcqSetupState.orderedUnits[mcqSetupState.subScreenIndex];
    if (!unit) { renderMcqSetupScreen(); return; }

    const subs = Object.keys(tree[unit] || {}).sort(naturalSort);
    mcqSetupState.subMenuList = subs;   // row i of the list is subs[i]
    const selectedSubs = mcqSetupState.selectedSubs[unit] || new Set();
    const totalInUnit  = subs.reduce(function (s, k) { return s + tree[unit][k].length; }, 0);
    const totalSteps   = mcqSetupState.orderedUnits.length;
    const safeU        = _escInline(unit);

    let html = '<div style="max-width:560px;margin:0 auto;">'
        + '<div style="text-align:center;margin-bottom:22px;">'
        + '<div style="color:#a0a8b4;font-size:0.8em;letter-spacing:1px;text-transform:uppercase;margin-bottom:6px;">Unit ' + (mcqSetupState.subScreenIndex + 1) + ' of ' + totalSteps + '</div>'
        + '<h2 style="color:white;margin:0 0 4px 0;">📖 ' + unit + '</h2>'
        + '<p style="color:#a0a8b4;font-size:0.85em;margin:0;">Choose sub-topics · ' + subs.length + ' available · ' + totalInUnit + ' questions</p>'
        + '</div>'
        + '<div style="display:flex;gap:8px;margin:0 0 10px 0;">'
        + '<button type="button" onclick="mcqSubSelectAll(\'' + safeU + '\', true)" style="flex:1;background:#2b3a55;color:#72efdd;border:1px solid #3e506e;padding:10px;border-radius:8px;font-weight:600;cursor:pointer;margin:0;">✓ All</button>'
        + '<button type="button" onclick="mcqSubSelectAll(\'' + safeU + '\', false)" style="flex:1;background:#2b3a55;color:#a0a8b4;border:1px solid #3e506e;padding:10px;border-radius:8px;font-weight:600;cursor:pointer;margin:0;">✗ None</button>'
        + '</div>'
        + '<div id="mcq-sub-summary" style="background:#0d1b2a;border:1px solid #3e506e;border-radius:8px;padding:12px;text-align:center;color:#a0a8b4;font-size:0.88em;margin-bottom:14px;"></div>'
        + '<div id="mcq-sub-list">';

    subs.forEach(function (sub) {
        const qCount = tree[unit][sub].length;
        const checked = selectedSubs.has(sub);
        const safeS = _escInline(sub);
        html += '<div class="mcq-sub-row" style="background:#1e2a3a;border:2px solid ' + (checked ? '#28a745' : '#2b3a55') + ';border-radius:10px;padding:14px 16px;margin-bottom:10px;display:flex;align-items:center;gap:14px;cursor:pointer;">'
            + '<label class="mcq-hit" style="display:flex;align-items:center;justify-content:center;align-self:stretch;margin:-14px 0 -14px -16px;padding:0 6px 0 16px;min-width:52px;cursor:pointer;"><input type="checkbox" class="mcq-sub-cb" data-unit="' + safeU + '" data-sub="' + safeS + '" data-count="' + qCount + '" ' + (checked ? 'checked' : '') + ' onclick="event.stopPropagation(); mcqSubToggle(\'' + safeU + '\', \'' + safeS + '\', this.checked)" style="transform:scale(1.3);accent-color:#72efdd;cursor:pointer;flex-shrink:0;"></label>'
            + '<div style="flex:1;" onclick="mcqSubToggle(\'' + safeU + '\', \'' + safeS + '\', !this.parentElement.querySelector(\'input\').checked)">'
            + '<div style="color:white;font-size:0.95em;font-weight:600;">' + sub + '</div>'
            + '<div style="color:#a0a8b4;font-size:0.75em;margin-top:2px;">' + qCount + ' questions</div>'
            + '</div></div>';
    });

    html += '</div>'
        + '<div style="display:flex;gap:8px;">'
        + '<button type="button" onclick="mcqSubBack()" style="flex:1;background:#2b3a55;color:white;border:1px solid #3e506e;padding:14px;border-radius:8px;font-weight:700;cursor:pointer;margin:0;">← Back</button>'
        + '<button type="button" onclick="mcqSubContinue()" style="flex:2;background:#28a745;color:white;border:none;padding:14px;border-radius:8px;font-weight:700;cursor:pointer;margin:0;">Continue →</button>'
        + '</div>'
        + '</div>';

    container.innerHTML = html;
    mcqSubSync(unit);
    mcqSubUpdateSummary(unit);
}

function mcqSubToggle(unit, sub, checked) {
    if (!mcqSetupState.selectedSubs[unit]) mcqSetupState.selectedSubs[unit] = new Set();
    if (checked) mcqSetupState.selectedSubs[unit].add(sub);
    else mcqSetupState.selectedSubs[unit].delete(sub);
    mcqSubSync(unit);               // ticks and borders follow the saved selection, whichever part of the row was tapped
    mcqSubUpdateSummary(unit);
}

function mcqSubSync(unit) {
    const list = mcqSetupState.subMenuList || [];
    const sel = mcqSetupState.selectedSubs[unit] || new Set();
    document.querySelectorAll('#mcq-sub-list .mcq-sub-row').forEach(function (row, i) {
        const cb = row.querySelector('input');
        const on = sel.has(list[i]);
        if (cb) cb.checked = on;
        row.style.border = on ? '2px solid #28a745' : '2px solid #2b3a55';
    });
}

function mcqSubSelectAll(unit, checked) {
    const tree = buildMcqTopicIndex(currentMcqData);
    if (checked) mcqSetupState.selectedSubs[unit] = new Set(Object.keys(tree[unit]));
    else mcqSetupState.selectedSubs[unit] = new Set();
    mcqSubSync(unit);               // in place: no jump to the top
    mcqSubUpdateSummary(unit);
}

function mcqSubUpdateSummary(unit) {
    const el = document.getElementById('mcq-sub-summary');
    if (!el) return;
    const tree = buildMcqTopicIndex(currentMcqData);
    const subs = mcqSetupState.selectedSubs[unit] || new Set();
    let qCount = 0;
    subs.forEach(function (s) { qCount += ((tree[unit] && tree[unit][s]) || []).length; });
    if (subs.size === 0) {
        el.innerHTML = 'No sub-topics selected in this unit';
    } else {
        el.innerHTML = '<strong style="color:#72efdd;">' + subs.size + '</strong> of '
            + Object.keys(tree[unit]).length + ' sub-topics · '
            + '<strong style="color:#72efdd;">' + qCount + '</strong> questions';
    }
}

function mcqSubBack() {
    if (mcqSetupState.subScreenIndex > 0) {
        mcqSetupState.subScreenIndex--;
        renderMcqSubTopicMenu();
    } else {
        renderMcqMenu();
    }
}

async function mcqSubContinue() {
    const unit = mcqSetupState.orderedUnits[mcqSetupState.subScreenIndex];
    const subs = mcqSetupState.selectedSubs[unit];

    if (!subs || subs.size === 0) {
        const proceed = await kaeriConfirm('Skip this unit?', 'No sub-topics selected in ' + unit + '.', 'Skip unit');
        if (!proceed) return;
        mcqSetupState.selectedUnits.delete(unit);
        const idx = mcqSetupState.orderedUnits.indexOf(unit);
        if (idx > -1) mcqSetupState.orderedUnits.splice(idx, 1);
        if (mcqSetupState.subScreenIndex >= mcqSetupState.orderedUnits.length) {
            renderMcqSetupScreen();
        } else {
            renderMcqSubTopicMenu();
        }
        return;
    }

    mcqSetupState.subScreenIndex++;
    if (mcqSetupState.subScreenIndex >= mcqSetupState.orderedUnits.length) {
        renderMcqSetupScreen();
    } else {
        renderMcqSubTopicMenu();
    }
}

// ────────────────────────────────────────────────────────────
// ── Paid wizard screen 3: count + shuffle options ──────────
// ────────────────────────────────────────────────────────────
function renderMcqSetupScreen() {
    const container = document.getElementById('quiz-form');
    container.innerHTML = '';
    document.getElementById('result').innerHTML = '';
    currentQuizType = 'mcqSetup';
    updateProgress(0, 0);

    const tree = buildMcqTopicIndex(currentMcqData);

    let poolSize = 0;
    mcqSetupState.selectedUnits.forEach(function (u) {
        const subs = mcqSetupState.selectedSubs[u];
        if (!subs) return;
        subs.forEach(function (s) { poolSize += ((tree[u] && tree[u][s]) || []).length; });
    });

    if (poolSize === 0) {
        container.innerHTML = '<div style="text-align:center;padding:40px 20px;">'
            + '<h3>⚠️ No questions selected</h3>'
            + '<p style="color:#a0a8b4;">Nothing to quiz on with the current selection.</p>'
            + '<button class="restart-button" onclick="renderMcqMenu()" style="margin-top:12px;">← Back to topics</button>'
            + '</div>';
        return;
    }

    if (mcqSetupState.count > poolSize) mcqSetupState.count = poolSize;
    if (mcqSetupState.count < 1) mcqSetupState.count = Math.min(10, poolSize);

    const presets = [5, 10, 20, 30, 50].filter(function (n) { return n <= poolSize; });

    let html = '<div style="max-width:560px;margin:0 auto;">'
        + '<div style="text-align:center;margin-bottom:22px;">'
        + '<h2 style="color:white;margin:0 0 4px 0;">⚙️ Quiz Setup</h2>'
        + '<p style="color:#a0a8b4;font-size:0.85em;margin:0;">' + mcqSetupState.selectedUnits.size + ' units · ' + poolSize + ' questions available</p>'
        + '</div>'
        + '<div style="background:#1e2a3a;border:1px solid #2b3a55;border-radius:10px;padding:16px;margin-bottom:16px;">'
        + '<div style="font-size:0.78em;color:#a0a8b4;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:12px;">Number of Questions</div>'
        + '<div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-bottom:12px;">'
        + presets.map(function (n) {
            return '<button type="button" onclick="mcqSetCount(' + n + ')" data-preset="' + n + '" style="flex:1;min-width:52px;background:' + (n === mcqSetupState.count ? '#28a745' : '#2b3a55') + ';color:white;border:none;padding:10px 8px;border-radius:8px;font-weight:700;cursor:pointer;margin:0;font-size:0.9em;">' + n + '</button>';
        }).join('')
        + '<button type="button" onclick="mcqSetCount(' + poolSize + ')" data-preset="' + poolSize + '" style="flex:1;min-width:52px;background:' + (poolSize === mcqSetupState.count ? '#28a745' : '#2b3a55') + ';color:' + (poolSize === mcqSetupState.count ? 'white' : '#ffc107') + ';border:none;padding:10px 8px;border-radius:8px;font-weight:700;cursor:pointer;margin:0;font-size:0.9em;">ALL</button>'
        + '</div>'
        + '<input type="number" id="mcq-count-input" value="' + mcqSetupState.count + '" min="1" max="' + poolSize + '" oninput="mcqOnCustomCount(this.value)" style="width:100%;padding:10px;border-radius:8px;border:1px solid #3e506e;background:#0d1b2a;color:white;box-sizing:border-box;text-align:center;font-size:0.95em;">'
        + '</div>'
        + '<div style="background:#1e2a3a;border:1px solid #2b3a55;border-radius:10px;padding:16px;margin-bottom:20px;">'
        + '<div style="font-size:0.78em;color:#a0a8b4;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:10px;">Shuffling</div>'
        + '<label style="display:flex;align-items:center;justify-content:space-between;padding:8px 0;cursor:pointer;">'
        + '<span style="color:#e0e6ed;font-size:0.9em;">🔀 Shuffle question order</span>'
        + '<input type="checkbox" ' + (mcqSetupState.shuffleQs ? 'checked' : '') + ' onchange="mcqSetupState.shuffleQs = this.checked" style="transform:scale(1.2);accent-color:#72efdd;"></label>'
        + '<label style="display:flex;align-items:center;justify-content:space-between;padding:8px 0;border-top:1px solid #2b3a55;cursor:pointer;">'
        + '<span style="color:#e0e6ed;font-size:0.9em;">🔀 Shuffle answer choices</span>'
        + '<input type="checkbox" ' + (mcqSetupState.shuffleOpts ? 'checked' : '') + ' onchange="mcqSetupState.shuffleOpts = this.checked" style="transform:scale(1.2);accent-color:#72efdd;"></label>'
        + '<label style="display:flex;align-items:center;justify-content:space-between;padding:8px 0;border-top:1px solid #2b3a55;cursor:pointer;">'
        + '<span style="color:#e0e6ed;font-size:0.9em;">🌱 Keep questions grouped by sub-topic</span>'
        + '<input type="checkbox" ' + (mcqSetupState.groupByTopic ? 'checked' : '') + ' onchange="mcqSetupState.groupByTopic = this.checked" style="transform:scale(1.2);accent-color:#72efdd;"></label>'
        + '</div>'
        + '<div style="display:flex;gap:8px;">'
        + '<button type="button" onclick="mcqSubBack()" style="flex:1;background:#2b3a55;color:white;border:1px solid #3e506e;padding:14px;border-radius:8px;font-weight:700;cursor:pointer;margin:0;">⬅ Back</button>'
        + '<button type="button" onclick="startSelectedMcq()" style="flex:2;background:#28a745;color:white;border:none;padding:14px;border-radius:8px;font-weight:700;cursor:pointer;margin:0;">🚀 Start Quiz</button>'
        + '</div>'
        + '</div>';

    container.innerHTML = html;
}

function mcqSetCount(n) {
    mcqSetupState.count = n;
    const input = document.getElementById('mcq-count-input');
    if (input) input.value = n;
    document.querySelectorAll('#quiz-form button[data-preset]').forEach(function (b) {
        const isActive = parseInt(b.dataset.preset) === n;
        const isAll = b.textContent.trim() === 'ALL';
        b.style.background = isActive ? '#28a745' : '#2b3a55';
        b.style.color = isActive ? 'white' : (isAll ? '#ffc107' : 'white');
    });
}

function mcqOnCustomCount(value) {
    const n = parseInt(value);
    if (!isNaN(n) && n > 0) mcqSetupState.count = n;
    document.querySelectorAll('#quiz-form button[data-preset]').forEach(function (b) {
        b.style.background = '#2b3a55';
        b.style.color = b.textContent.trim() === 'ALL' ? '#ffc107' : 'white';
    });
}

// ────────────────────────────────────────────────────────────
// ── Pure question picker ───────────────────────────────────
// ────────────────────────────────────────────────────────────
function buildMcqQuiz(tree, state, opts) {
    const shuffleQs = opts.shuffleQs;
    const shuffleOpts = opts.shuffleOpts;
    const groupByTopic = opts.groupByTopic;

    let pool = [];
    state.selectedUnits.forEach(function (unit) {
        const subs = state.selectedSubs[unit];
        if (!subs) return;
        subs.forEach(function (sub) {
            const bucket = (tree[unit] && tree[unit][sub]) || [];
            pool.push.apply(pool, bucket);
        });
    });
    if (pool.length === 0) return [];

    if (groupByTopic) {
        const groups = {};
        const groupKeys = [];
        pool.forEach(function (q) {
            const k = (q.mainTopic || 'Ungrouped') + '::' + (q.topic || 'General');
            if (!groups[k]) { groups[k] = []; groupKeys.push(k); }
            groups[k].push(q);
        });
        const orderedGroups = groupKeys.map(function (k) { return groups[k]; });
        if (shuffleQs) orderedGroups.forEach(function (g) { shuffle(g); });

        const targetCount = Math.max(1, parseInt(state.count) || 10);
        pool = [];
        let i = 0;
        while (pool.length < targetCount) {
            let added = false;
            for (const g of orderedGroups) {
                if (i < g.length) {
                    pool.push(g[i]);
                    added = true;
                    if (pool.length >= targetCount) break;
                }
            }
            if (!added) break;
            i++;
        }
    } else if (shuffleQs) {
        shuffle(pool);
    }

    let count = parseInt(state.count) || 10;
    if (count > pool.length) count = pool.length;
    if (count < 1) count = 1;

    let picked = pool.slice(0, count);

    picked = picked.map(function (q) {
        return shuffleOpts ? shuffleQuestionOptions(q) : Object.assign({}, q);
    });

    return picked;
}

function startSelectedMcq() {
    const tree = buildMcqTopicIndex(currentMcqData);
    const opts = {
        shuffleQs:    mcqSetupState.shuffleQs,
        shuffleOpts:  mcqSetupState.shuffleOpts,
        groupByTopic: mcqSetupState.groupByTopic
    };

    let poolSize = 0;
    mcqSetupState.selectedUnits.forEach(function (u) {
        const subs = mcqSetupState.selectedSubs[u];
        if (!subs) return;
        subs.forEach(function (s) { poolSize += ((tree[u] && tree[u][s]) || []).length; });
    });

    const requested = parseInt(mcqSetupState.count) || 10;
    if (requested > poolSize) {
        showAppNotification('ℹ️ Only ' + poolSize + ' available. Using all.', "info", 2000);
    }

    const questions = buildMcqQuiz(tree, mcqSetupState, opts);
    if (questions.length === 0) {
        showAppNotification("⚠️ No questions match your selection", "warning");
        return;
    }

    currentQuizData      = questions;
    currentQuizType      = 'mcq';
    currentQuestionIndex = 0;
    currentScore         = 0;
    isSubmissionLocked   = false;

    logAnalyticsEvent('quiz_start',
        'MCQ · ' + mcqSetupState.selectedUnits.size + ' units · ' + questions.length + 'Q');

    document.getElementById("result").innerHTML = "";
    displayMcqQuestion();
}

// ────────────────────────────────────────────────────────────
// ── Short Answer entry (demo contract unchanged) ────────────
// ────────────────────────────────────────────────────────────
async function renderShortAnswers() {
    if (!currentShortData || currentShortData.length === 0) {
        showAppNotification('No short answer questions for this term.', 'info', 2000);
        return;
    }
    if (!hasFullAccess) {
        if ((await blockDemo('shortAnswer'))) return;
        startActualShortAnswer(10);
        return;
    }

    const totalAvailable = currentShortData.length;

    if (totalAvailable <= 5) {
        startActualShortAnswer(totalAvailable);
        return;
    }

    const container = document.getElementById("quiz-form");
    const steps = [5, 10, 20, 30, 40, 50, totalAvailable];
    const stepLabels = ['5', '10', '20', '30', '40', '50', 'ALL'];

    container.innerHTML = `
        <div style="background:#1e2a3a; padding:30px; border-radius:15px; border:2px solid #ffc107; text-align:center; max-width:450px; margin:20px auto;">
            <h2 style="color:white; margin-bottom:10px;">✍️ Premium Short Answer Setup</h2>
            <p style="color:#a0a8b4; margin-bottom:20px;">Choose your practice size</p>

            <div style="margin:30px 0;">
                <div style="display:flex; flex-wrap:wrap; gap:8px; justify-content:center; margin:20px 0;">
                    ${steps.map((step, index) => `
                        <button onclick="selectShortAnswerStep(${step}, '${stepLabels[index]}')"
                            style="flex:1; min-width:45px; background:${step === 10 ? '#28a745' : '#2b3a55'};
                                   color:white; border:none; padding:12px 8px; border-radius:8px;
                                   font-weight:bold; cursor:pointer;">
                            ${stepLabels[index]}
                        </button>
                    `).join('')}
                </div>

                <div style="margin-top:25px; padding-top:20px; border-top:1px solid #3e506e;">
                    <p style="color:#a0a8b4; margin-bottom:10px;">Custom number:</p>
                    <div style="display:flex; gap:10px;">
                        <input type="number" id="custom-sa-count" min="1" max="${totalAvailable}" value="10"
                               style="flex:2; padding:12px; border-radius:8px; border:1px solid #3e506e;
                                      background:#0d1b2a; color:white;">
                        <button onclick="startCustomShortAnswer()"
                                style="flex:1; background:#007bff; color:white; border:none;
                                       padding:12px; border-radius:8px; font-weight:bold; cursor:pointer;">
                            Go
                        </button>
                    </div>
                </div>

                <div style="margin-top:20px; color:#ffc107; background:#0d1b2a; padding:10px; border-radius:6px;">
                    📚 ${totalAvailable} questions available
                </div>
            </div>

            <div style="margin-top:20px;">
                <button onclick="exitQuiz()" class="back-button" style="margin-top:0;">⬅️ Back</button>
            </div>
        </div>
    `;
}

function displayMcqQuestion() {
    isSubmissionLocked = false; 
    const container = document.getElementById("quiz-form");
    const q = currentQuizData[currentQuestionIndex];
    updateProgress(currentQuestionIndex + 1, currentQuizData.length);
    
    if (!q) return showFinalMcqScore();
    
    let html = `
        <div class="question-header"><h3>MCQ ${currentQuestionIndex + 1} / ${currentQuizData.length}</h3></div>
        <div class="question-box">${parseKaeriMarkdown(q.q)}<div class="options">
    `;
    
    if (q.options) {
        q.options.forEach((opt, i) => {
            html += `<label><input type="radio" name="mcq" value="${i}"/> ${String.fromCharCode(65 + i)}. ${parseKaeriMarkdown(opt)}</label>`;
        });
    }
    
    html += `</div><button id="mcq-submit-btn" onclick="checkMcqAnswer()">✅ Submit</button></div>`;
    container.innerHTML = html;
    
    renderMath();
    document.getElementById("result").innerHTML = "";
    _focusScreen();
    readCurrentQuestion();
}

function checkMcqAnswer() {
    if (isSubmissionLocked) return;
    const selected = document.querySelector('input[name="mcq"]:checked');
    if (!selected) return showAppNotification("Select an option!", "warning");

    isSubmissionLocked = true;
    const submitBtn = document.getElementById("mcq-submit-btn");
    if(submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Processing...";
        submitBtn.style.backgroundColor = "#6c757d"; 
    }
    document.querySelectorAll('input[name="mcq"]').forEach(input => input.disabled = true);

    const resultDiv = document.getElementById("result");
    resultDiv.innerHTML = "";
    
    const q = currentQuizData[currentQuestionIndex];
    const userAnswer = parseInt(selected.value);
    let feedbackText = "";
    
    if (userAnswer === q.correct) {
        currentScore++;
        resultDiv.innerHTML = "<p>✔️ Correct!</p>";
        feedbackText = "Correct!";
        try { recordMcqAnswer(q, true); } catch (e) {}
    } else {
        resultDiv.innerHTML = `<p>❌ Correct: ${String.fromCharCode(65 + q.correct)}. ${parseKaeriMarkdown(q.options[q.correct])}</p>`;
        feedbackText = `Wrong. The correct answer is option ${String.fromCharCode(65 + q.correct)}.`;
        try { recordMcqAnswer(q, false); } catch (e) {}
    }
    
    const explanationBox = `<div class="explanation-box">${parseKaeriMarkdown(q.explanation || '')}</div>`;
    resultDiv.innerHTML += explanationBox;
    feedbackText += ` Explanation: ${humanizeLaTeX(q.explanation || '')}`;
    
    currentQuestionIndex++;

    const isLastMcq = currentQuestionIndex >= currentQuizData.length;
    const nextBtn = document.createElement("button");
    nextBtn.innerText = isLastMcq ? "Finish Quiz" : "Next ➡️";
    nextBtn.onclick = isLastMcq
        ? () => { document.getElementById("result").innerHTML = ""; showFinalMcqScore(); }
        : displayMcqQuestion;
    resultDiv.appendChild(nextBtn);

    renderMath();
    readText(feedbackText); 
}

function showFinalMcqScore() {
    const container = document.getElementById("quiz-form");
    container.innerHTML = "";
    updateProgress(currentQuizData.length, currentQuizData.length);
    const percent = Math.round((currentScore / currentQuizData.length) * 100);
    let comment = percent >= 90 ? "🎉 Excellent work!" : percent >= 70 ? "✅ Good job!" : percent >= 50 ? "⚠️ Fair attempt." : "❌ Keep practicing!";
    
    container.innerHTML = `<h2>Quiz Complete!</h2><p>Your Score: ${currentScore} / ${currentQuizData.length} (${percent}%)</p><p><em>${comment}</em></p>`;
    
    const restartBtn = document.createElement("button");
    restartBtn.innerText = "🔍 Try Again";
    restartBtn.className = "restart-button";
    restartBtn.style.marginRight = "10px";
    restartBtn.onclick = renderQuiz;
    container.appendChild(restartBtn);

    const challengeBtn = document.createElement("button");
    challengeBtn.innerHTML = "⚔️ Challenge a Friend";
    challengeBtn.className = "challenge-button";
    challengeBtn.onclick = () => challengeFriend(currentScore, currentQuizData.length, "MCQ");
    container.appendChild(challengeBtn);

    try {
        const poolN = getMcqWrongPool().length;
        if (poolN > 0) {
            const poolBtn = document.createElement("button");
            poolBtn.type = "button";
            poolBtn.innerText = "🔁 Practice " + poolN + " to fix";
            poolBtn.style.backgroundColor = "#6610f2";
            poolBtn.style.color = "white";
            poolBtn.style.marginLeft = "10px";
            poolBtn.onclick = startMcqWrongPoolPractice;
            container.appendChild(poolBtn);
        }
    } catch (e) {}

    const previewBtn = document.createElement("button");
    previewBtn.innerText = "👁️ Preview & Print";
    previewBtn.style.backgroundColor = "#007bff"; 
    previewBtn.style.color = "white";
    previewBtn.style.marginLeft = "10px";
    previewBtn.onclick = generatePrintPreview;
    container.appendChild(previewBtn);

    const switchDiv = document.createElement("div");
    switchDiv.style.cssText = "margin-top:30px; padding:18px; background:#0d1b2a; border-radius:12px; border:1px solid #3e506e; text-align:center;";
    switchDiv.innerHTML = `
        <p style="color:#a0a8b4; margin:0 0 12px 0; font-size:0.9em;">🔄 <strong style="color:#72efdd;">Switch Learning Mode</strong></p>
        <div style="display:flex; flex-wrap:wrap; gap:8px; justify-content:center;">
            <button onclick="renderShortAnswers()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">✍️ Short Answer</button>
            <button onclick="renderEssaySimulation()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">📄 Essay Sim</button>
            <button onclick="renderFlashcardTopics()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">🃏 Flashcards</button>
        </div>
    `;
    if (_pruneSwitchPanel(switchDiv)) container.appendChild(switchDiv);

    recordProgressSession('mcq', currentScore, currentQuizData.length, `${currentCourse} ${currentTerm} MCQ`);
    logAnalyticsEvent('quiz_complete', `MCQ score: ${currentScore}/${currentQuizData.length} (${percent}%)`);
}

function displayShortAnswerQuestion() {
    isSubmissionLocked = false;
    const container = document.getElementById("quiz-form");
    const q = currentQuizData[currentQuestionIndex];
    updateProgress(currentQuestionIndex + 1, currentQuizData.length);
    if (!q) return showFinalShortAnswerScore();
    
    container.innerHTML = `<h3>Short Answer ${currentQuestionIndex + 1} / ${currentQuizData.length}</h3><div class="question-box">${parseKaeriMarkdown(q.q)}</div><textarea id="short-answer-input"></textarea><button id="sa-submit-btn" onclick="checkShortAnswer()">✅ Submit</button>`;
    
    renderMath();
    document.getElementById("result").innerHTML = "";
    _focusScreen();
    readCurrentQuestion();
}

function checkShortAnswer() {
    if (isSubmissionLocked) return;
    const inputEl = document.getElementById("short-answer-input");
    const ans = inputEl.value.trim().toLowerCase();
    
    if (!ans) return showAppNotification("Please type your answer!", "warning");
    isSubmissionLocked = true;

    const submitBtn = document.getElementById("sa-submit-btn");
    if(submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Checked ✓";
        submitBtn.style.backgroundColor = "#6c757d";
    }
    inputEl.disabled = true;

    const resultDiv = document.getElementById("result");
    resultDiv.innerHTML = "";
    
    const q = currentQuizData[currentQuestionIndex];
    const matched = q.keywords.some(k => ans.includes(k.toLowerCase()));
    let feedbackText = "";
    
    if (matched) {
        currentScore++;
        resultDiv.innerHTML = "<p>✔️ Correct!</p>";
        feedbackText = "Correct!";
    } else {
        resultDiv.innerHTML = `<p>❌ Keywords: ${q.keywords.join(', ')}</p>`;
        feedbackText = `Wrong. The required keywords are: ${q.keywords.join(', ')}.`;
    }
    
    const explanationBox = `<div class="explanation-box">${parseKaeriMarkdown(q.explanation || '')}</div>`;
    resultDiv.innerHTML += explanationBox;
    feedbackText += ` Explanation: ${humanizeLaTeX(q.explanation || '')}`;
    
    currentQuestionIndex++;

    const isLastSA = currentQuestionIndex >= currentQuizData.length;
    const nextBtn = document.createElement("button");
    nextBtn.innerText = isLastSA ? "Finish" : "Next ➡️";
    nextBtn.onclick = isLastSA
        ? () => { document.getElementById("result").innerHTML = ""; showFinalShortAnswerScore(); }
        : displayShortAnswerQuestion;
    resultDiv.appendChild(nextBtn);

    renderMath();
    readText(feedbackText); 
}

function showFinalShortAnswerScore() {
    const container = document.getElementById("quiz-form");
    container.innerHTML = "";
    updateProgress(currentQuizData.length, currentQuizData.length);
    const percent = Math.round((currentScore / currentQuizData.length) * 100);
    let comment = percent >= 90 ? "🎉 Excellent work!" : percent >= 70 ? "✅ Good job!" : percent >= 50 ? "⚠️ Fair attempt." : "❌ Keep practicing!";
    
    container.innerHTML = `<h2>Quiz Complete!</h2><p>Your Score: ${currentScore} / ${currentQuizData.length} (${percent}%)</p><p><em>${comment}</em></p>`;
    
    const restartBtn = document.createElement("button");
    restartBtn.innerText = "🔁 Try Again";
    restartBtn.className = "restart-button";
    restartBtn.style.marginRight = "10px";
    restartBtn.onclick = renderShortAnswers;
    container.appendChild(restartBtn);

    const challengeBtn = document.createElement("button");
    challengeBtn.innerHTML = "⚔️ Challenge a Friend";
    challengeBtn.className = "challenge-button";
    challengeBtn.onclick = () => challengeFriend(currentScore, currentQuizData.length, "Short Answer");
    container.appendChild(challengeBtn);

    const previewBtn = document.createElement("button");
    previewBtn.innerText = "👁️ Preview & Print";
    previewBtn.style.backgroundColor = "#007bff"; 
    previewBtn.style.color = "white";
    previewBtn.style.marginLeft = "10px";
    previewBtn.onclick = generatePrintPreview;
    container.appendChild(previewBtn);

    const switchDiv = document.createElement("div");
    switchDiv.style.cssText = "margin-top:30px; padding:18px; background:#0d1b2a; border-radius:12px; border:1px solid #3e506e; text-align:center;";
    switchDiv.innerHTML = `
        <p style="color:#a0a8b4; margin:0 0 12px 0; font-size:0.9em;">🔄 <strong style="color:#72efdd;">Switch Learning Mode</strong></p>
        <div style="display:flex; flex-wrap:wrap; gap:8px; justify-content:center;">
            <button onclick="renderQuiz()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">📝 MCQ</button>
            <button onclick="renderEssaySimulation()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">📄 Essay Sim</button>
            <button onclick="renderFlashcardTopics()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">🃏 Flashcards</button>
        </div>
    `;
    if (_pruneSwitchPanel(switchDiv)) container.appendChild(switchDiv);

    recordProgressSession('shortAnswer', currentScore, currentQuizData.length, `${currentCourse} ${currentTerm} Short Answer`);
    logAnalyticsEvent('quiz_complete', `Short Answer score: ${currentScore}/${currentQuizData.length} (${percent}%)`);
}

function renderEssaySimulation() {
    const container = document.getElementById("quiz-form");
    container.innerHTML = "";
    document.getElementById("result").innerHTML = "";

    if (currentEssayData.length === 0) {
        container.innerHTML = _emptyOrRetrying('essay', "<p>No essay simulations available for this term yet.</p>");
        updateProgress(0, 0);
        return;
    }

    // Setup screen: not a running quiz (keeps beforeunload / key handlers quiet)
    currentQuizType = 'essayMenu';
    currentQuizData = [];
    currentQuestionIndex = 0;
    currentEssay = null;
    updateProgress(0, 0);

    const header = document.createElement("h2");
    header.innerText = "Select Essay Topic";
    header.style.textAlign = "center"; 
    header.style.marginBottom = "25px";
    container.appendChild(header);

    const listDiv = document.createElement('div');
    listDiv.className = 'flashcard-topic-buttons'; 

    currentEssayData.forEach((essay, index) => {
        const btn = document.createElement("button");
        btn.textContent = essay.title; 
        btn.onclick = () => attemptStartEssay(index); 
        listDiv.appendChild(btn);
    });

    container.appendChild(listDiv);
}

function attemptStartEssay(index) {
    confirmStartEssay(index);
}

// Single, atomic charge → then run (picker tap and retry share this path).
async function confirmStartEssay(index) {
    if ((await blockDemo('essay'))) return;
    startSpecificEssay(index);
}

// Essay steps are MCQ items in a sequence: options shuffle per attempt via the MCQ shuffler
// (orderMatters honoured). Step order itself is never shuffled.
function shuffleEssayOptions(essay) {
    if (!essay || !Array.isArray(essay.steps)) return essay;
    return Object.assign({}, essay, {
        steps: essay.steps.map(function (step) {
            return shuffleQuestionOptions(step);
        })
    });
}

function startSpecificEssay(index) {
    currentQuizType = 'essay';
    currentEssay = shuffleEssayOptions(currentEssayData[index]);
    currentEssayIndex = index;
    currentStepIndex = 0;
    essayScore = 0;
    document.getElementById("result").innerHTML = "";
    showEssayStep(0);
    logAnalyticsEvent('essay_start', currentEssay.title);
}

function showEssayStep(index) {
    isSubmissionLocked = false;
    const container = document.getElementById("quiz-form");
    const essay = currentEssay;
    const step = essay.steps[index];
    updateProgress(index + 1, essay.steps.length);
    if (!step) return showFinalEssayScore();
    
    let html = `
        <div class="question-header"><h3>📄 ${essay.title} — Step ${index + 1} of ${essay.steps.length}</h3>${essay.topic ? `<p>Topic: ${essay.topic}</p>` : ''}</div>
        <div class="question-box"><p><strong>Q:</strong> ${parseKaeriMarkdown(step.q)}</p><div class="options">
    `;
    step.options.forEach((opt, i) => {
        html += `<label class="option"><input type="radio" name="step-option" value="${i}" /> <span>${String.fromCharCode(65 + i)}. ${parseKaeriMarkdown(opt)}</span></label>`;
    });
    
    html += `</div><button id="essay-submit-btn" onclick="checkEssayStep()">✅ Submit Step</button></div>`;
    container.innerHTML = html;
    
    renderMath();
    document.getElementById("result").innerHTML = "";
    _focusScreen();
    readCurrentQuestion();
}

function checkEssayStep() {
    if (isSubmissionLocked) return;
    const selectedOption = document.querySelector('input[name="step-option"]:checked');
    if (!selectedOption) return showAppNotification("Please select an option!", "warning");

    isSubmissionLocked = true;
    const submitBtn = document.getElementById("essay-submit-btn");
    if(submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Processing...";
        submitBtn.style.backgroundColor = "#6c757d";
    }
    document.querySelectorAll('input[name="step-option"]').forEach(input => input.disabled = true);

    const resultDiv = document.getElementById("result");
    resultDiv.innerHTML = "";
    
    const essay = currentEssay;
    const step = essay.steps[currentStepIndex];
    const userAnswer = parseInt(selectedOption.value);
    const correct = userAnswer === step.correct;
    let feedbackText = "";
    
    if (correct) {
        essayScore++;
        resultDiv.innerHTML = "<p>✔️ Correct!</p>";
        feedbackText = "Correct!";
    } else {
        resultDiv.innerHTML = `<p>❌ Correct: ${String.fromCharCode(65 + step.correct)}. ${parseKaeriMarkdown(step.options[step.correct])}</p>`;
        feedbackText = `Wrong. The correct option is ${String.fromCharCode(65 + step.correct)}.`;
    }
    
    const explanationBox = `<div class="explanation-box">${parseKaeriMarkdown(step.explanation || '')}</div>`;
    resultDiv.innerHTML += explanationBox;
    feedbackText += ` Explanation: ${humanizeLaTeX(step.explanation || '')}`;

    const isLastStep = currentStepIndex >= essay.steps.length - 1;
    const nextBtn = document.createElement("button");
    nextBtn.innerText = isLastStep ? "Finish" : "Next ➡️";
    nextBtn.onclick = () => {
        if (!isLastStep) {
            currentStepIndex++;
            showEssayStep(currentStepIndex);
        } else {
            document.getElementById("result").innerHTML = "";
            showFinalEssayScore();
        }
    };
    resultDiv.appendChild(nextBtn);

    renderMath();
    readText(feedbackText); 
}

function showFinalEssayScore() {
    const container = document.getElementById("quiz-form");
    container.innerHTML = "";
    updateProgress(currentEssay.steps.length, currentEssay.steps.length);
    
    const percent = Math.round((essayScore / currentEssay.steps.length) * 100);
    let comment = percent >= 90 ? "🎉 Excellent process understanding!" : percent >= 70 ? "✅ Good step-by-step grasp!" : percent >= 50 ? "⚠️ Some steps need revision." : "❌ Keep improving!";
    
    container.innerHTML = `<h2>Simulation Complete!</h2><p>Your Score: ${essayScore} / ${currentEssay.steps.length} (${percent}%)</p><p><em>${comment}</em></p>`;
    
    const retryBtn = document.createElement("button");
    retryBtn.innerText = "🔁 Retry This Essay";
    retryBtn.className = "restart-button";
    retryBtn.style.marginRight = "10px";
    retryBtn.onclick = () => confirmStartEssay(currentEssayIndex);
    container.appendChild(retryBtn);

    const challengeBtn = document.createElement("button");
    challengeBtn.innerHTML = "⚔️ Challenge a Friend";
    challengeBtn.className = "challenge-button";
    challengeBtn.onclick = () => challengeFriend(essayScore, currentEssay.steps.length, "Essay Simulation");
    container.appendChild(challengeBtn);

    const previewBtn = document.createElement("button");
    previewBtn.innerText = "👁️ Preview & Print";
    previewBtn.style.backgroundColor = "#007bff"; 
    previewBtn.style.color = "white";
    previewBtn.style.marginLeft = "10px";
    previewBtn.onclick = generatePrintPreview;
    container.appendChild(previewBtn);

    const backBtn = document.createElement("button");
    backBtn.innerText = "⬅️ Back to Topics";
    backBtn.className = "back-button"; 
    backBtn.onclick = renderEssaySimulation;
    container.appendChild(backBtn);

    const switchDiv = document.createElement("div");
    switchDiv.style.cssText = "margin-top:30px; padding:18px; background:#0d1b2a; border-radius:12px; border:1px solid #3e506e; text-align:center;";
    switchDiv.innerHTML = `
        <p style="color:#a0a8b4; margin:0 0 12px 0; font-size:0.9em;">🔄 <strong style="color:#72efdd;">Switch Learning Mode</strong></p>
        <div style="display:flex; flex-wrap:wrap; gap:8px; justify-content:center;">
            <button onclick="renderQuiz()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">📝 MCQ</button>
            <button onclick="renderShortAnswers()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">✍️ Short Answer</button>
            <button onclick="renderFlashcardTopics()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">🃏 Flashcards</button>
        </div>
    `;
    if (_pruneSwitchPanel(switchDiv)) container.appendChild(switchDiv);

    recordProgressSession('essay', essayScore, currentEssay.steps.length, currentEssay.title);
    logAnalyticsEvent('essay_complete', `${currentEssay.title} score: ${essayScore}/${currentEssay.steps.length} (${percent}%)`);
}


// ============================================================
// === 7. SRS ENGINE (SPACED REPETITION - SM-2 ALGORITHM) ===
// ============================================================

const SRS_KEY_PREFIX = "kaeri_srs_v1_";

// 1. Get SRS Data for a specific card
function getCardSRS(topic, cardIndex) {
    const key = `${SRS_KEY_PREFIX}${currentTermKey}`;
    const allData = JSON.parse(localStorage.getItem(key) || "{}");
    if (!allData[topic]) allData[topic] = {};
    return allData[topic][cardIndex] || { 
        interval: 0, repetition: 0, efactor: 2.5, dueDate: 0, isNew: true
    };
}

// 2. Save SRS Data
function saveCardSRS(topic, cardIndex, srsData) {
    const key = `${SRS_KEY_PREFIX}${currentTermKey}`;
    const allData = JSON.parse(localStorage.getItem(key) || "{}");
    if (!allData[topic]) allData[topic] = {};
    allData[topic][cardIndex] = srsData;
    localStorage.setItem(key, JSON.stringify(allData));
}

// 3. The Algorithm (Calculate next review date)
function calculateNextReview(topic, cardIndex, quality) {
    let card = getCardSRS(topic, cardIndex);
    
    if (quality < 3) {
        card.repetition = 0;
        card.interval = 1; 
    } else {
        if (card.repetition === 0) {
            switch(quality) {
                case 3: card.interval = 2; break; 
                case 4: card.interval = 4; break; 
                case 5: card.interval = 7; break; 
                default: card.interval = 1;
            }
        } else if (card.repetition === 1) {
            card.interval = (card.interval >= 6) ? Math.round(card.interval * card.efactor) : 6;
        } else {
            card.interval = Math.round(card.interval * card.efactor);
        }
        card.repetition += 1;
    }

    card.efactor = card.efactor + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02));
    if (card.efactor < 1.3) card.efactor = 1.3;

    const now = new Date();
    card.dueDate = now.setDate(now.getDate() + card.interval);
    card.isNew = false;

    saveCardSRS(topic, cardIndex, card);
    return card;
}


// ============================================================
// === 7b. MCQ WRONG-ANSWER POOL (replaces MCQ SRS) ===
// ============================================================
// Flashcards keep SM-2 (Section 7). MCQs use an honest pool:
//   • a question enters "to fix" when answered wrong
//   • it leaves after MCQ_MASTERY_STREAK correct answers in a row
//   • answered right but not yet mastered (and never missed) = "building"
//   • never answered = "new"
// Right and wrong answers are both counted, so correct work shows up immediately.
// Records are small ({w,s,c,a,t}) and keyed by a hash of the question, per term:
//   w = times wrong, s = current right-in-a-row, c = times right, a = attempts, t = last seen

const MCQ_MASTERY_STREAK = 3;

function _mcqPoolKey() {
    return 'kaeri_pool_v1_' + (currentTermKey || 'global');
}

function _hashStr(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}

/** Stable id for a question (works for shuffled copies too). */
function _mcqItemId(q) {
    if (!q) return '';
    const base = (q.id != null && String(q.id) !== '')
        ? 'id:' + q.id
        : (q.mainTopic || '') + '#' + (q.topic || '') + '#' + String(q.q || q.question || '');
    return base ? _hashStr(base) : '';
}

function _loadMcqPool() {
    let store = null;
    try {
        const raw = localStorage.getItem(_mcqPoolKey());
        if (raw) store = JSON.parse(raw);
    } catch (e) { store = null; }
    if (store && typeof store === 'object' && !Array.isArray(store)) return store;

    // First run for this term: carry over the previous "missed questions" list, if any.
    store = {};
    try {
        const legacyKey = 'kaeri_mcq_wrong_' + (currentTermKey || 'global');
        const raw = localStorage.getItem(legacyKey);
        if (raw) {
            const legacy = JSON.parse(raw);
            if (Array.isArray(legacy)) {
                legacy.forEach(function (lq) {
                    const id = _mcqItemId(lq);
                    if (id) store[id] = { w: 1, s: 0, c: 0, a: 1, t: Date.now() };
                });
            }
            localStorage.removeItem(legacyKey);
            _saveMcqPool(store);
        }
    } catch (e) {}
    return store;
}

function _saveMcqPool(store) {
    try { localStorage.setItem(_mcqPoolKey(), JSON.stringify(store || {})); } catch (e) { /* quota */ }
}

/** Call once per answered MCQ. */
function recordMcqAnswer(q, wasCorrect) {
    const id = _mcqItemId(q);
    if (!id) return;
    const store = _loadMcqPool();
    const rec = store[id] || { w: 0, s: 0, c: 0, a: 0, t: 0 };
    const prevC = (rec.c != null) ? rec.c : (rec.s || 0);   // older records: streak is the best count we have
    rec.t = Date.now();
    rec.a = (rec.a || 0) + 1;
    if (wasCorrect) {
        rec.s = (rec.s || 0) + 1;
        rec.c = prevC + 1;
    } else {
        rec.w = (rec.w || 0) + 1;
        rec.s = 0;
        rec.c = prevC;
    }
    store[id] = rec;
    _saveMcqPool(store);
}

function _isToFix(rec) { return !!rec && (rec.w || 0) > 0 && (rec.s || 0) < MCQ_MASTERY_STREAK; }

/**
 * Honest numbers for the current term.
 * toFix + building + mastered + fresh = total questions.
 * right / wrong = answers recorded so far (so correct work is visible, not only mistakes).
 */
function computeMcqPoolCounts() {
    const store = _loadMcqPool();
    let toFix = 0, building = 0, mastered = 0, fresh = 0, right = 0, wrong = 0;
    (currentMcqData || []).forEach(function (q) {
        const rec = store[_mcqItemId(q)];
        if (!rec) { fresh++; return; }
        const w = rec.w || 0, s = rec.s || 0;
        const c = (rec.c != null) ? rec.c : s;
        right += c; wrong += w;
        if (s >= MCQ_MASTERY_STREAK) mastered++;
        else if (w > 0) toFix++;
        else if (c > 0) building++;
        else fresh++;
    });
    return { toFix: toFix, building: building, mastered: mastered, fresh: fresh, right: right, wrong: wrong, attempts: right + wrong };
}

/** Questions currently in the pool (array of question objects). */
function getMcqWrongPool() {
    const store = _loadMcqPool();
    return (currentMcqData || []).filter(function (q) { return _isToFix(store[_mcqItemId(q)]); });
}

/** Wipes the tracking for this term (called after the student confirms in the reset dialog). */
function clearMcqWrongPool() {
    try {
        localStorage.removeItem(_mcqPoolKey());
        localStorage.removeItem('kaeri_mcq_wrong_' + (currentTermKey || 'global'));
    } catch (e) {}
}

async function startWrongPoolQuiz() {
    const pool = getMcqWrongPool();
    if (!pool.length) {
        showAppNotification('🎉 Nothing to fix. Try new questions!', 'success', 2500);
        return;
    }
    // Free users: a pool session uses a demo attempt, same as any other MCQ run.
    if (!hasFullAccess) {
        if (!canUseDemo('mcq')) {
            showAppNotification('Demo limit reached. Unlock Full Access!', 'warning');
            openPaymentModal();
            return;
        }
        if (!(await _learnUse('mcq'))) return;
    }
    const container = document.getElementById('quiz-form');
    if (container) container.innerHTML = '';
    const result = document.getElementById('result');
    if (result) result.innerHTML = '';

    currentQuizData = shuffle(pool.map(shuffleQuestionOptions));
    currentQuizType = 'mcq';
    currentQuestionIndex = 0;
    currentScore = 0;
    isSubmissionLocked = false;
    logAnalyticsEvent('quiz_start', 'MCQ POOL · ' + currentQuizData.length + 'Q');
    displayMcqQuestion();
}
function startMcqWrongPoolPractice() { startWrongPoolQuiz(); }

/** Banner shown at the top of the MCQ menus. */
function _mcqPoolBannerHtml() {
    if (!currentMcqData || currentMcqData.length === 0) return '';
    let c;
    try { c = computeMcqPoolCounts(); } catch (e) { return ''; }
    const num = function (n, color) { return '<strong style="color:' + color + ';">' + n + '</strong>'; };
    const allDone = c.toFix === 0 && c.building === 0 && c.fresh === 0;
    const pct = c.attempts > 0 ? Math.round((c.right / c.attempts) * 100) : 0;

    return '<div id="mcq-pool-banner" style="background:#1e2a3a;border:1px solid #2b3a55;border-radius:10px;padding:14px;margin-bottom:16px;">'
        + '<div style="text-align:center;color:#e0e6ed;font-size:0.95em;">'
        + (allDone
            ? '🏆 All ' + num(c.mastered, '#28a745') + ' questions mastered!'
            : '<div style="display:flex;flex-wrap:wrap;gap:4px 14px;justify-content:center;">'
              + '<span>🎯 ' + num(c.toFix, '#ef4444') + ' to fix</span>'
              + '<span>📈 ' + num(c.building, '#ffc107') + ' building</span>'
              + '<span>✅ ' + num(c.mastered, '#28a745') + ' mastered</span>'
              + '<span>✨ ' + num(c.fresh, '#72efdd') + ' new</span>'
              + '</div>')
        + '</div>'
        + (c.attempts > 0
            ? '<div style="text-align:center;color:#a0a8b4;font-size:0.82em;margin-top:8px;">'
              + '✔ ' + num(c.right, '#28a745') + ' right · ✖ ' + num(c.wrong, '#ef4444') + ' wrong · ' + pct + '% accuracy</div>'
            : '')
        + ((c.toFix > 0 || c.building > 0)
            ? '<div style="text-align:center;color:#6c7a90;font-size:0.74em;margin-top:6px;">Get a question right ' + MCQ_MASTERY_STREAK + ' times in a row to master it.</div>'
            : '')
        + (c.toFix > 0
            ? '<button type="button" onclick="startWrongPoolQuiz()" style="width:100%;margin-top:10px;background:#dc3545;color:#fff;border:none;padding:12px;border-radius:8px;font-weight:700;cursor:pointer;">Practice ' + c.toFix + ' to fix</button>'
            : '')
        + (c.attempts > 0
            ? '<div style="text-align:center;margin-top:8px;"><button type="button" onclick="askResetPool()" style="background:none;border:none;color:#8892b0;font-size:0.78em;text-decoration:underline;cursor:pointer;padding:6px;">Reset tracking</button></div>'
            : '')
        + '</div>';
}

/** Re-draws the banner in place (after a reset). */
function refreshMcqPoolBanner() {
    const el = document.getElementById('mcq-pool-banner');
    if (!el) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = _mcqPoolBannerHtml();
    if (tmp.firstElementChild) el.replaceWith(tmp.firstElementChild); else el.remove();
}

// ---------- Reset tracking (in-app confirm, not a browser popup) ----------
function askResetPool() { openOverlay(document.getElementById('pool-reset-modal')); }
function closePoolResetModal() { closeOverlay(document.getElementById('pool-reset-modal')); }
function confirmResetPool() {
    closePoolResetModal();
    clearMcqWrongPool();
    showAppNotification('🎯 Question tracking reset.', 'info', 2000);
    refreshMcqPoolBanner();
}

/** One-time cleanup of the retired MCQ spaced-repetition data. */
function _cleanupRetiredMcqSrs() {
    try {
        if (localStorage.getItem('pool_migrated_v1')) return;
        Object.keys(localStorage)
            .filter(function (k) { return k.indexOf('kaeri_mcq_srs_v1_') === 0; })
            .forEach(function (k) { localStorage.removeItem(k); });
        localStorage.setItem('pool_migrated_v1', '1');
    } catch (e) {}
}


// ============================================================
// === 8. FLASHCARD ENGINE - HYBRID MASTER (LINEAR + SRS) ===
// ============================================================

// JS-string escape first, then HTML-attribute escape (value sits inside onclick="...").
function _escOnclickArg(topic) {
    return _escAttr(topic).replace(/&/g, '&amp;').replace(/"/g, '&quot;')
                          .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// --- TOPIC SELECTION & MODE CHOICE ---
// Two-level picker: Parent → Subtopic, mirroring the MCQ wizard's mainTopic → topic.
// Data stays flat ("Parent: Child"); grouping is display-only. The full string is the SRS key
// and is always passed unchanged to attemptStartFlashcard / getCardSRS.
// ============================================================
// === FLASHCARD PROGRESS SCREENS (v1.9) ======================
// Every status is read from the card's own spaced-repetition record (see calculateNextReview):
//   Card   : New      = never answered
//            Learning = answered, next review is under 21 days away
//            Mastered = answered, next review is 21 or more days away
//   Due    : an answered card whose review date has arrived. A New card is never "due".
//   Topic  : Not started = no card answered yet
//            In progress = some cards answered, some still new
//            Completed   = every card has been answered at least once (reviews still come back: see Due)
//   The progress bar and percentage = share of cards answered at least once; its colours show how deep (learning / mastered).
// ============================================================
const FC_MASTERED_DAYS = 21;

function _fcReadSRS() {
    try { return JSON.parse(localStorage.getItem(SRS_KEY_PREFIX + currentTermKey) || '{}') || {}; }
    catch (e) { return {}; }
}

function _fcTopicStats(topic, cards, all) {
    const now = Date.now();
    const rec = (all && all[topic]) || {};
    const s = { total: cards.length, fresh: 0, learning: 0, mastered: 0, due: 0, nextDue: 0 };
    for (let i = 0; i < cards.length; i++) {
        const r = rec[i];
        if (!r || r.isNew) { s.fresh++; continue; }
        if (r.interval >= FC_MASTERED_DAYS) s.mastered++; else s.learning++;
        if (r.dueDate <= now) s.due++;
        else if (!s.nextDue || r.dueDate < s.nextDue) s.nextDue = r.dueDate;
    }
    return s;
}

function _fcSum(list) {
    const t = { total: 0, fresh: 0, learning: 0, mastered: 0, due: 0, nextDue: 0 };
    list.forEach(function (s) {
        t.total += s.total; t.fresh += s.fresh; t.learning += s.learning; t.mastered += s.mastered; t.due += s.due;
        if (s.nextDue && (!t.nextDue || s.nextDue < t.nextDue)) t.nextDue = s.nextDue;
    });
    return t;
}

function _fcStatus(s) {
    if (s.total - s.fresh === 0) return { key: 'notstarted', label: 'Not started' };
    if (s.fresh > 0) return { key: 'progress', label: 'In progress' };
    return { key: 'completed', label: 'Completed' };
}

function _fcPct(s) {
    return s.total ? Math.round((s.total - s.fresh) / s.total * 100) : 0;
}

// Resume state is deliberately separate from SRS mastery/progress. It never changes SRS keys.
const FC_RESUME_PREFIX = 'kaeri_fc_resume_v1_';
function _fcResumeKey(topic, mode) { return FC_RESUME_PREFIX + currentTermKey + '_' + encodeURIComponent(topic) + '_' + mode; }
function _fcSaveResume() {
    if (!currentFlashcardTopic || currentFlashcardMode !== 'linear' || !currentFlashcards.length) return;
    try { localStorage.setItem(_fcResumeKey(currentFlashcardTopic, currentFlashcardMode), JSON.stringify({ index: currentCardIndex, originalIndex: (currentFlashcards[currentCardIndex] || {}).originalIndex, front: isCardFront, updatedAt: Date.now() })); } catch (e) {}
}
function _fcReadResume(topic, mode) {
    try { const x = JSON.parse(localStorage.getItem(_fcResumeKey(topic, mode)) || 'null');
        return x && Number.isInteger(x.index) && x.index >= 0 ? x : null;
    } catch (e) { return null; }
}
function _fcClearResume(topic, mode) { try { localStorage.removeItem(_fcResumeKey(topic, mode)); } catch (e) {} }

// The one definition of "a saved position worth continuing", used by every screen.
function _fcReadKey() { return 'kaeri_fc_read_v1_' + currentTermKey; }
function _fcSeen() {
    try { return JSON.parse(localStorage.getItem(_fcReadKey()) || '{}') || {}; } catch (e) { return {}; }
}
function _fcMarkRead() {                 // Standard only; each card counts once; never touches SRS
    if (currentFlashcardMode !== 'linear') return;
    const card = currentFlashcards[currentCardIndex];
    if (!card) return;
    try {
        const all = _fcSeen();
        (all[currentFlashcardTopic] = all[currentFlashcardTopic] || {})[card.originalIndex] = 1;
        localStorage.setItem(_fcReadKey(), JSON.stringify(all));
    } catch (e) {}
}
function _fcMeter(label, done, total, cls) {
    const box = _fcEl('div', 'fc-meter ' + cls);
    box.appendChild(_fcEl('div', 'fc-sub', label + ': ' + done + ' of ' + total));
    const bar = _fcEl('div', 'fc-bar'), fill = _fcEl('span', '');
    fill.style.width = (total ? done / total * 100 : 0) + '%';
    bar.appendChild(fill); box.appendChild(bar);
    return box;
}

// Read count and reading position, worded once for both the topic list and the Standard/SRS screen.
// The saved place is the exact card last on screen, whether reached with Next or Prev.
function _fcReading(topic) {
    const total = (currentFlashcardTopics[topic] || []).length;
    const read = Object.keys(_fcSeen()[topic] || {}).filter(function (k) { return k < total; }).length;
    const x = _fcReadResume(topic, 'linear');
    const i = x ? (Number.isInteger(x.originalIndex) ? x.originalIndex : x.index) : 0;
    const card = i < total ? i + 1 : 1;
    const note = x ? 'continue reading from card ' + card : (read ? 'reading restarts at card 1' : '');
    return { read: read, total: total, note: note };
}

function _fcSaved(topic) {
    const found = ['linear'].map(function (mode) {   // SRS keeps no position: the algorithm builds each session
        const x = _fcReadResume(topic, mode);
        if (!x) return null;
        const i = Number.isInteger(x.originalIndex) ? x.originalIndex : x.index;
        if (i >= (currentFlashcardTopics[topic] || []).length) return null;
        if (i === 0 && x.index === 0 && x.front !== false) return null;
        return { mode: mode, card: i + 1, at: x.updatedAt || 0 };
    }).filter(Boolean);
    return found.sort(function (a, b) { return b.at - a.at; });   // newest first
}

// Level 1: next incomplete subtopic (wraps to skipped ones). Level 2: next incomplete main topic. Level 3: deck done.
function _fcNextRecommendation(topic, reading) {   // reading = Standard path
    const groups = _groupFlashcardTopics(currentFlashcardTopics);
    const parent = _topicParent(topic), parents = Object.keys(groups), all = _fcReadSRS();
    const seen = reading ? _fcSeen() : {};
    const open = function (x) {
        if (!x.cards.length) return false;
        if (reading) return Object.keys(seen[x.full] || {}).filter(function (k) { return k < x.cards.length; }).length < x.cards.length;
        return _fcStatus(_fcTopicStats(x.full, x.cards, all)).key !== 'completed';
    };
    const after = function (list, p) { return list.slice(p + 1).concat(list.slice(0, p)); };
    const subs = groups[parent] || [];
    const pos = subs.findIndex(function (x) { return x.full === topic; });
    if (pos < 0 || (!reading && open(subs[pos]))) return null;
    const next = after(subs, pos).find(open);
    if (next) return { level: 1, label: 'Next recommended subtopic', destination: next.child, topic: next.full, parent: parent };
    const nextParent = after(parents, parents.indexOf(parent)).find(function (p) { return groups[p].some(open); });
    if (nextParent) return { level: 2, label: 'Next recommended main topic', destination: nextParent, parent: nextParent, topic: groups[nextParent].find(open).full };
    return { level: 3 };
}

function _fcWhen(ts) {
    const a = new Date(); a.setHours(0, 0, 0, 0);
    const b = new Date(ts); b.setHours(0, 0, 0, 0);
    const d = Math.round((b - a) / 86400000);
    if (d <= 0) return 'today';
    if (d === 1) return 'tomorrow';
    return 'in ' + d + ' days';
}

function _fcSubline(s) {
    const parts = [s.total + ' card' + (s.total === 1 ? '' : 's')];
    if (s.total - s.fresh === 0) parts.push('all new');
    else {
        parts.push(s.fresh > 0 ? s.fresh + ' new' : 'all studied');
        if (s.due === 0 && s.nextDue) parts.push('next review ' + _fcWhen(s.nextDue));
    }
    return parts.join(' · ');
}

function _fcCounts(s) {
    if (s.total - s.fresh === 0) return 'All ' + s.total + ' cards are new';
    const p = [];
    if (s.due) p.push(s.due + ' due');
    if (s.fresh) p.push(s.fresh + ' new');
    if (s.learning) p.push(s.learning + ' learning');
    if (s.mastered) p.push(s.mastered + ' mastered');
    return p.join(' · ');
}

function _fcEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
}

// Rows are <div role="button">, not <button>: the page's "#quiz-form button:last-child" rule paints the last button yellow.
function _fcActivate(el, fn, label) {
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    if (label) el.setAttribute('aria-label', label);
    el.addEventListener('click', fn);
    el.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); }
    });
}

function _fcBar(s) {
    const t = s.total || 1;
    const bar = _fcEl('div', 'fc-bar');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', _fcPct(s) + '% complete: ' + s.mastered + ' mastered, ' + s.learning + ' learning, ' + s.fresh + ' new');
    const m = _fcEl('span', 'fc-bar-m'); m.style.width = (s.mastered / t * 100) + '%';
    const l = _fcEl('span', 'fc-bar-l'); l.style.width = (s.learning / t * 100) + '%';
    bar.appendChild(m); bar.appendChild(l);
    return bar;
}

// "Your revision progress ...... 35%" above a deck's own bar
function _fcProgressHead(s) {
    const h = _fcEl('div', 'fc-prog');
    h.appendChild(_fcEl('span', '', 'Your revision progress'));
    h.appendChild(_fcEl('b', '', _fcPct(s) + '%'));
    return h;
}

function _fcBadges(s) {
    const st = _fcStatus(s);
    const box = _fcEl('div', 'fc-badges');
    box.appendChild(_fcEl('span', 'fc-badge fc-b-' + st.key, st.label));
    if (s.due > 0) box.appendChild(_fcEl('span', 'fc-badge fc-b-due', s.due + ' due'));   // reviews waiting, never for new cards
    return box;
}

async function _fcStartSrs(topic) {
    if ((await blockDemo('flashcard'))) return;
    startFlashcards(topic, 'srs');
}

// Top card of a deck: Due / New / Mastered counts, the bar, and one button for what to study next.
function _fcSummary(total, items) {
    const box = _fcEl('div', 'fc-summary');
    const stats = _fcEl('div', 'fc-stats');
    [['due', String(total.due), 'Due'], ['new', String(total.fresh), 'New'], ['mas', _fcPct(total) + '%', 'Complete']].forEach(function (c) {
        const cell = _fcEl('div', 'fc-stat ' + c[0]);
        cell.appendChild(_fcEl('b', '', c[1]));
        cell.appendChild(_fcEl('span', '', c[2]));
        stats.appendChild(cell);
    });
    box.appendChild(stats);
    box.appendChild(_fcBar(total));
    box.appendChild(_fcEl('div', 'fc-legend', _fcCounts(total)));

    // Order: reviews due, then unfinished work, then new topics.
    const due = items.find(function (x) { return x.st.due > 0; });
    const open = items.find(function (x) { return _fcSaved(x.sub.full).length || (x.st.fresh > 0 && x.st.fresh < x.st.total); });
    const next = due || open || items.find(function (x) { return x.st.fresh > 0; });
    if (next) {
        const saved = !due && _fcSaved(next.sub.full)[0];
        const txt = due ? '▶ Review ' + next.st.due + ' due · ' + next.sub.child
            : (open ? '▶ Continue ' : '▶ Start ') + next.sub.child;
        const cta = _fcEl('div', 'fc-cta', txt);
        _fcActivate(cta, async function () {
            if (!saved) return _fcStartSrs(next.sub.full);
            if (!(await blockDemo('flashcard'))) startFlashcards(next.sub.full, saved.mode, true);
        });
        box.appendChild(cta);
    } else {
        const msg = total.nextDue ? "You're all caught up. Next review " + _fcWhen(total.nextDue) + '.' : "You're all caught up.";
        box.appendChild(_fcEl('div', 'fc-caught', msg));
    }
    return box;
}

function _groupFlashcardTopics(flat) {
    const groups = {};
    for (const full in flat) {
        if (!Object.prototype.hasOwnProperty.call(flat, full)) continue;
        const sep = full.indexOf(':');
        const parent = sep > -1 ? full.slice(0, sep).trim() : 'Other';
        const child  = sep > -1 ? full.slice(sep + 1).trim() : full;
        (groups[parent] = groups[parent] || []).push({
            full: full,            // SRS key — never touched
            child: child,          // display label
            cards: flat[full]
        });
    }
    return groups;
}

// Which parent group does a topic belong to? ("Microscopy: Darkfield" → "Microscopy")
function _topicParent(topic) {
    const sep = String(topic || '').indexOf(':');
    return sep > -1 ? String(topic).slice(0, sep).trim() : 'Other';
}

function _topicDueCount(topic, cards) {
    const now = Date.now();
    let due = 0;
    (cards || currentFlashcardTopics[topic] || []).forEach(function (_, i) {
        const srs = getCardSRS(topic, i);
        if (srs.isNew || srs.dueDate <= now) due++;
    });
    return due;
}

function renderFlashcardTopics() {
    const container = document.getElementById("quiz-form");
    container.innerHTML = "";
    document.getElementById("result").innerHTML = "";
    currentQuizType = 'flashcard';
    updateProgress(0, 0);

    if (Object.keys(currentFlashcardTopics).length === 0) {
        container.innerHTML = _emptyOrRetrying('flashcard', "<p>No flashcards available for this term.</p>");
        return;
    }

    const groups = _groupFlashcardTopics(currentFlashcardTopics);
    const parentNames = Object.keys(groups);   // authored order

    // Only one parent → skip the parent screen
    if (parentNames.length === 1) {
        renderFlashcardSubtopics(parentNames[0]);
        return;
    }

    const header = document.createElement("h2");
    header.innerText = "Choose your learning area";
    header.style.textAlign = "center";
    header.style.marginBottom = "6px";
    container.appendChild(header);
    const sub = _fcEl('p', 'fc-lead', 'Continue your revision one area at a time.');
    container.appendChild(sub);

    const all = _fcReadSRS();
    const wrap = _fcEl('div', 'fc-wrap');
    parentNames.forEach(function (parent) {
        const subs = groups[parent];
        const st = _fcSum(subs.map(function (x) { return _fcTopicStats(x.full, x.cards, all); }));
        const status = _fcStatus(st);

        const deck = _fcEl('div', 'fc-deck');
        const top = _fcEl('div', 'fc-deck-top');
        top.appendChild(_fcEl('div', 'fc-deck-name', parent));
        top.appendChild(_fcBadges(st));
        deck.appendChild(top);
        const info = st.total + ' cards · ' + subs.length + ' topic' + (subs.length === 1 ? '' : 's')
            + (st.due ? '' : ' · SRS ' + _fcPct(st) + '%');   // the due badge needs the room otherwise
        const line = _fcEl('div', 'fc-deck-line');
        line.appendChild(_fcEl('span', 'fc-sub', info));
        line.appendChild(_fcEl('span', 'fc-go', '›'));
        deck.appendChild(line);
        deck.appendChild(_fcBar(st));
        _fcActivate(deck, function () { renderFlashcardSubtopics(parent); }, parent + ', ' + _fcPct(st) + '% complete, ' + status.label + (st.due ? ', ' + st.due + ' due' : ''));
        wrap.appendChild(deck);
    });
    container.appendChild(wrap);
}

function renderFlashcardSubtopics(parent) {
    const container = document.getElementById("quiz-form");
    container.innerHTML = "";
    document.getElementById("result").innerHTML = "";
    currentQuizType = 'flashcard';
    updateProgress(0, 0);

    const groups = _groupFlashcardTopics(currentFlashcardTopics);
    const subs = groups[parent] || [];
    if (!subs.length) { renderFlashcardTopics(); return; }
    const multiParent = Object.keys(groups).length > 1;

    if (multiParent) {
        const back = document.createElement("button");
        back.className = "back-button";
        back.textContent = "⬅ All topics";
        back.style.marginBottom = "15px";
        back.onclick = function () { renderFlashcardTopics(); };
        container.appendChild(back);
    }

    const header = document.createElement("h2");
    header.innerText = (parent === 'Other') ? "Select Flashcard Topic" : parent;
    header.style.textAlign = "center";
    header.style.marginBottom = "16px";
    container.appendChild(header);

    const all = _fcReadSRS();      // read the saved progress once for the whole screen
    const items = subs.map(function (sub) { return { sub: sub, st: _fcTopicStats(sub.full, sub.cards, all) }; });

    const wrap = _fcEl('div', 'fc-wrap');
    wrap.appendChild(_fcEl('p', 'fc-lead', 'To complete a topic, rate every card in SRS. Standard is for reading and does not mark it completed.'));
    wrap.appendChild(_fcSummary(_fcSum(items.map(function (x) { return x.st; })), items));

    items.forEach(function (x, i) {
        const status = _fcStatus(x.st);
        const row = _fcEl('div', 'fc-row fc-s-' + status.key + (x.st.due ? ' fc-s-due' : ''));
        row.appendChild(_fcEl('div', 'fc-num', (i < 9 ? '0' : '') + (i + 1)));
        const main = _fcEl('div', 'fc-main');
        main.appendChild(_fcEl('div', 'fc-title', x.sub.child));
        const answered = x.st.total - x.st.fresh;
        const reading = _fcReading(x.sub.full), read = reading.read;
        let info = x.st.total + ' cards';
        if (x.st.due) info = x.st.due + ' to review today';
        else if (status.key === 'completed' && x.st.nextDue) info = 'Next review ' + _fcWhen(x.st.nextDue);
        if (reading.note) info += ' · ' + reading.note;
        const meta = _fcEl('div', 'fc-meta');
        meta.appendChild(_fcEl('span', 'fc-badge fc-b-' + status.key, status.label));
        meta.appendChild(_fcEl('span', 'fc-sub', info));
        main.appendChild(meta);
        if (answered > 0 || read > 0) {
            main.appendChild(_fcMeter('SRS progress', answered, x.st.total, 'fc-m-srs'));
            main.appendChild(_fcMeter('Cards read', read, x.st.total, 'fc-m-read'));
        }
        row.appendChild(main);
        row.appendChild(_fcEl('div', 'fc-go', '›'));
        _fcActivate(row, function () { attemptStartFlashcard(x.sub.full); },   // SRS key preserved
            x.sub.child + ', ' + status.label + ', ' + info + ', SRS progress ' + answered + ' of ' + x.st.total + ', cards read ' + read);
        wrap.appendChild(row);
    });
    container.appendChild(wrap);
}

async function attemptStartFlashcard(topic) {
    if ((await blockDemo('flashcard'))) return;
    showFlashcardModeSelection(topic);
}

function showFlashcardModeSelection(topic) {
    const container = document.getElementById("quiz-form");
    const safeCancelTopic = _escOnclickArg(topic);   // Cancel returns to this topic's subtopic list
    const totalCards = currentFlashcardTopics[topic].length;
    
    // Calculate SRS Due Count
    const now = Date.now();
    let dueCount = 0;
    currentFlashcardTopics[topic].forEach((card, index) => {
        const srs = getCardSRS(topic, index);
        if (srs.isNew || srs.dueDate <= now) dueCount++;
    });

    // v1.9: a card that was never answered is "new", not "due"
    const _st = _fcTopicStats(topic, currentFlashcardTopics[topic], _fcReadSRS());
    const _badgeText = _st.due > 0 ? (_st.due + ' due' + (_st.fresh > 0 ? ' · ' + _st.fresh + ' new' : ''))
                     : (_st.fresh > 0 ? _st.fresh + ' new' : 'Caught up');
    const _badgeBg = _st.due > 0 ? '#ffc107' : (_st.fresh > 0 ? '#72efdd' : '#28a745');

    const reading = _fcReading(topic);

    // Render Choice Menu
    container.innerHTML = `
        <div style="text-align: center; animation: fadeIn 0.3s;">
            <h2 style="margin-bottom: 10px; color: white;">🗂️ ${escapeHtml(topic)}</h2>
            <p style="color: #a0a8b4; margin-bottom: 25px;">Choose your study method:</p>

            <div style="display: flex; flex-direction: column; gap: 15px; max-width: 450px; margin: 0 auto;">
                
                <!-- OPTION 1: LINEAR (Review All) -->
                <button onclick="startFlashcards('${_escOnclickArg(topic)}', 'linear')" 
                    style="background: #1e2a3a; border: 2px solid #72efdd; padding: 20px; border-radius: 12px; text-align: left; cursor: pointer; transition: 0.2s; box-shadow: 0 4px 6px rgba(0,0,0,0.3);">
                    <div style="display: flex; align-items: center; gap: 15px;">
                        <span style="font-size: 2em;">📖</span>
                        <div>
                            <div style="font-size: 1.2em; color: white; font-weight: bold;">Standard Review</div>
                            <div style="font-size: 0.9em; color: #a0a8b4; margin-top: 5px;">Review all <strong>${totalCards}</strong> cards in order. Perfect for cramming before a test.${reading.note ? `<br><strong style="color:#72efdd;">Cards read: ${reading.read} of ${reading.total} · ${reading.note}</strong>` : ''}</div>
                        </div>
                    </div>
                </button>

                <!-- OPTION 2: SRS (Smart) -->
                <button onclick="startFlashcards('${_escOnclickArg(topic)}', 'srs')" 
                    style="background: #1e2a3a; border: 2px solid #ffc107; padding: 20px; border-radius: 12px; text-align: left; cursor: pointer; transition: 0.2s; box-shadow: 0 4px 6px rgba(0,0,0,0.3);">
                    <div style="display: flex; align-items: center; gap: 15px;">
                        <span style="font-size: 2em;">🧠</span>
                        <div style="flex: 1;">
                            <div style="display: flex; justify-content: space-between; align-items: center;">
                                <span style="font-size: 1.2em; color: white; font-weight: bold;">Smart SRS Mode</span>
                                <span style="background: ${_badgeBg}; color: #000; padding: 3px 10px; border-radius: 20px; font-size: 0.8em; font-weight: bold;">${_badgeText}</span>
                            </div>
                            <div style="font-size: 0.9em; color: #a0a8b4; margin-top: 5px;">Algorithm-based. Focus only on what you are about to forget.</div>
                        </div>
                    </div>
                </button>

            </div>
            
            <button class="back-button" style="margin-top: 30px; background: transparent; color: #888; border: 1px solid #3e506e; padding: 10px 20px; border-radius: 20px;" onclick="renderFlashcardSubtopics(_topicParent('${safeCancelTopic}'))">Cancel</button>
        </div>
    `;
}

// --- INITIALIZATION LOGIC ---
function startFlashcards(topic, mode, resume) {
    currentFlashcardTopic = topic;
    currentFlashcardMode = mode; // Store mode
    currentCardIndex = 0;
    isCardFront = true;
    
    const allCards = currentFlashcardTopics[topic];

    if (mode === 'srs') {
        // --- SRS PATH: Filter & Sort ---
        srsQueue = [];
        const now = Date.now();
        allCards.forEach((card, originalIndex) => {
            const srs = getCardSRS(topic, originalIndex);
            if (srs.isNew || srs.dueDate <= now) {
                srsQueue.push({
                    ...card,
                    originalIndex: originalIndex,
                    srsData: srs
                });
            }
        });

        // If no cards due
        if (srsQueue.length === 0) {
            const container = document.getElementById("quiz-form");
            container.innerHTML = `
            <div style="text-align: center; animation: fadeIn 0.5s;">
                <h2 style="font-size: 3em; margin-bottom: 10px;">🎉</h2>
                <h2 style="color: #28a745;">You're Caught Up!</h2>
                <p style="color: #a0a8b4; max-width: 400px; margin: 10px auto;">You have no cards due for review right now in SRS mode.</p>
                <div style="margin-top: 20px; display: flex; flex-direction: column; gap: 10px; align-items: center;">
                    <button class="restart-button" onclick="startFlashcards('${_escOnclickArg(topic)}', 'linear')">📖 Switch to Standard Review</button>
                    <button class="back-button" onclick="_fcBackToList()">⬅ Back to Topics</button>
                </div>
            </div>`;
            return;
        }

        srsQueue.sort((a, b) => a.srsData.dueDate - b.srsData.dueDate);
        currentFlashcards = srsQueue;

    } else {
        // --- LINEAR PATH: Load All ---
        currentFlashcards = allCards.map((card, index) => ({
            ...card,
            originalIndex: index
        }));
    }

    if (mode === 'linear' && resume !== false) {
        const saved = _fcReadResume(topic, mode);
        if (saved) {
            const restored = Number.isInteger(saved.originalIndex) ? currentFlashcards.findIndex(c => c.originalIndex === saved.originalIndex) : -1;
            if (restored >= 0) { currentCardIndex = restored; isCardFront = saved.front !== false; }
        }
    } else { _fcClearResume(topic, mode); }
    displayFlashcard();
    logAnalyticsEvent('flashcard_start', `${topic} (${mode} mode)`);
}

// --- DISPLAY ENGINE (HYBRID UI + SMART LAYOUT) ---
// A table or a Punnett square needs a card that starts at the top and scrolls inside the card. The card keeps its normal size.
function _fcIsRich(html) {
    return html.indexOf('kaeri-table-wrap') !== -1 || html.indexOf('kp-wrap') !== -1;
}

function displayFlashcard() {
    const container = document.getElementById("quiz-form");
    
    // Check completion
    if (currentCardIndex >= currentFlashcards.length) {
        return showFlashcardCompletion();
    }

    const cardObj = currentFlashcards[currentCardIndex];
    _fcSaveResume();
    _fcMarkRead();
    updateProgress(currentCardIndex + 1, currentFlashcards.length);
    
    // === SMART LAYOUT ANALYZER (STEM & SCROLL FIX) ===
    function getLayoutClass(text) {
        // 0. Tables and Punnett squares: never centred (a centred tall block loses its top edge), always scrollable
        if (_fcIsRich(parseKaeriMarkdown(text))) return "layout-detailed layout-rich";

        // 1. Detect Block Math ($$ ... $$) - Needs space & horizontal scroll
        const hasBlockMath = /\$\$|\\\[/.test(text);
        
        // 2. Detect SPECIFIC Chemistry & Physics Signals
        const hasScience = /(\\ce\{|\\pu\{|\\vec\{|\\int|\\sum|\\frac\{|\\sqrt\{)/.test(text);
    
        // 3. Detect Lists (Bullet points)
        const hasList = /^- /m.test(text) || /<ul>|<ol>|<li>/.test(parseKaeriMarkdown(text))
                     || /^\s*\|.*\|\s*$/m.test(text);   // pipe table
    
        // 4. Detect Text Length (lowered to 60 for mobile safety)
        const isLong = text.length > 60;
    
        // 5. Detect Newlines (3 or more lines)
        const hasBreaks = (text.match(/\n/g) || []).length > 2;
    
        // IF ANY of these are true, force Top Alignment
        if (hasBlockMath || hasScience || hasList || isLong || hasBreaks) {
            return "layout-detailed";
        }
        
        // Otherwise, center it nicely
        return "layout-center";
    }

    const frontLayout = getLayoutClass(cardObj.front);
    const backLayout = getLayoutClass(cardObj.back);
    const modeLabel = currentFlashcardMode === 'srs' ? "🧠 SRS Study" : "📖 Standard Review";

    // RENDER CARD HTML
    let html = `
        <h3 style="color: #a0a8b4; font-size: 0.9em; letter-spacing: 1px; text-transform: uppercase;">
            ${modeLabel}: ${escapeHtml(currentFlashcardTopic)} <span style="color: white;">(${currentCardIndex + 1} / ${currentFlashcards.length})</span>
        </h3>
        
        <div class="flashcard-wrapper">
            <div class="flashcard ${isCardFront ? '' : 'back-active'}" onclick="flipCard()">
                
                <!-- FRONT FACE -->
                <div class="card-face card-front ${frontLayout}">
                    ${parseKaeriMarkdown(cardObj.front)}
                    <div style="margin-top:20px; font-size:0.75em; color:#8892b0; font-style:italic; opacity:0.8;">(Tap to flip)</div>
                </div>

                <!-- BACK FACE -->
                <div class="card-face card-back ${backLayout}">
                    ${parseKaeriMarkdown(cardObj.back)}
                </div>

            </div>
        </div>
    `;

    // --- CONTROLS SECTION (THE HYBRID PART) ---
    html += `<div class="flashcard-nav-buttons" style="margin-top: 25px;">`;

    if (currentFlashcardMode === 'linear') {
        // === LINEAR CONTROLS (Prev / Flip / Next) ===
        const isLast = currentCardIndex === currentFlashcards.length - 1;
        html += `
            <button onclick="prevFlashcard()" ${currentCardIndex === 0 ? 'disabled' : ''} 
                style="background: #3e506e; border-radius: 8px; font-weight: bold;">⬅️ Prev</button>
            
            <button onclick="flipCard()" 
                style="background: #007bff; flex: 2; border-radius: 8px; font-weight: bold; box-shadow: 0 4px 0 #0056b3;">🔄 Flip Card</button>
            
            <button onclick="nextFlashcard()" 
                style="background: ${isLast ? '#28a745' : '#3e506e'}; border-radius: 8px; font-weight: bold;">
                ${isLast ? 'Finish 🏁' : 'Next ➡️'}
            </button>
        `;
    } else {
        // === SRS CONTROLS (Show / Rate) ===
        if (isCardFront) {
            html += `<button onclick="flipCard()" style="width:100%; background:#007bff; padding: 15px; border-radius: 8px; font-weight: bold; color:white; box-shadow: 0 4px 0 #0056b3;">🔄 Show Answer</button>`;
        } else {
            html += `
                <div style="display:grid; grid-template-columns: 1fr 1fr 1fr 1fr; gap:10px; width:100%;">
                    <button onclick="rateCard(0)" style="background:#dc3545; color: white; font-size:0.8em; padding:12px 2px; border-radius:8px;">❌ Again<br><small style="opacity:0.8">1d</small></button>
                    <button onclick="rateCard(3)" style="background:#ffc107; color: #333; font-size:0.8em; padding:12px 2px; border-radius:8px;">😬 Hard<br><small style="opacity:0.8">2d</small></button>
                    <button onclick="rateCard(4)" style="background:#28a745; color: white; font-size:0.8em; padding:12px 2px; border-radius:8px;">✅ Good<br><small style="opacity:0.8">4d</small></button>
                    <button onclick="rateCard(5)" style="background:#17a2b8; color: white; font-size:0.8em; padding:12px 2px; border-radius:8px;">🚀 Easy<br><small style="opacity:0.8">7d</small></button>
                </div>
            `;
        }
    }
    
    html += `</div>`;
    html += `<button class="back-to-topics-button" style="margin-top: 20px; background: transparent; color: #888;" onclick="_fcBackToList()">⬅️ Back to Topics</button>`;

    container.innerHTML = html;
    
    renderMath(); // KaTeX
    _focusScreen();
    readFlashcard(); // Smart TTS
}

// --- NAVIGATION HELPERS ---
function flipCard() { 
    isCardFront = !isCardFront; 
    displayFlashcard(); 
}

function prevFlashcard() { 
    if (currentFlashcardMode !== 'linear') return; // Safety
    if (currentCardIndex > 0) { 
        currentCardIndex--; 
        isCardFront = true; 
        displayFlashcard(); 
    } 
}

function nextFlashcard() { 
    if (currentFlashcardMode !== 'linear') return; // Safety
    if (currentCardIndex < currentFlashcards.length - 1) { 
        currentCardIndex++; 
        isCardFront = true; 
        displayFlashcard(); 
    } else { 
        showFlashcardCompletion(); 
    } 
}

function rateCard(quality) {
    if (currentFlashcardMode !== 'srs') return; // Safety
    const cardObj = currentFlashcards[currentCardIndex];
    // Calculate new date
    const result = calculateNextReview(currentFlashcardTopic, cardObj.originalIndex, quality);
    
    // Feedback Toast
    const days = Math.round(result.interval);
    const msg = days === 1 ? "Review tomorrow" : `Review in ${days} days`;
    showAppNotification(`📅 ${msg}`, "info", 1500);
    
    currentCardIndex++;
    isCardFront = true;
    displayFlashcard();
}

function showFlashcardCompletion() {
    const container = document.getElementById("quiz-form");
    _fcClearResume(currentFlashcardTopic, currentFlashcardMode);
    const msg = currentFlashcardMode === 'srs' 
        ? "You have reviewed all due cards for today." 
        : (_fcStatus(_fcTopicStats(currentFlashcardTopic, currentFlashcardTopics[currentFlashcardTopic] || [], _fcReadSRS())).key === 'completed'
            ? "You've finished reading." : "You've finished reading. To mark this topic completed, practise it in SRS.");

    const reading = currentFlashcardMode === 'linear';
    const recommendation = _fcNextRecommendation(currentFlashcardTopic, reading);
    const nextReading = reading && recommendation && recommendation.level < 3
        ? `<button type="button" onclick="_fcReadNext('${_escOnclickArg(recommendation.topic)}')" style="display:block;width:100%;max-width:450px;margin:0 auto 12px;background:#72efdd;color:#0d1b2a;padding:12px;border:0;border-radius:10px;font-weight:700;">📖 Continue reading: ${escapeHtml(recommendation.topic)}</button>` : '';
    container.innerHTML = `
        <div style="text-align: center; animation: fadeIn 0.5s;">
            <h2>Session Complete!</h2>
            <p>${msg}</p>
            ${recommendation && recommendation.level === 3 ? `<p><strong>🏆 ${reading ? 'All cards in this deck read' : 'Deck completed'}</strong></p>` : ''}
            ${nextReading}
            ${!reading && recommendation && recommendation.level < 3 ? `<button type="button" onclick="${recommendation.level === 1 ? `attemptStartFlashcard('${_escOnclickArg(recommendation.topic)}')` : `renderFlashcardSubtopics('${_escOnclickArg(recommendation.parent)}')`}" style="display:block;width:100%;max-width:460px;margin:16px auto 8px;padding:12px 14px;background:#1b263b;border:1px solid #72efdd;border-radius:10px;color:#e0e6ed;text-align:left;font-weight:700;cursor:pointer;"><span style="display:block;color:#72efdd;font-size:0.76em;margin-bottom:4px;">${recommendation.label}</span>${escapeHtml(recommendation.destination)} →<span style="display:block;font-size:0.78em;color:#a0a8b4;font-weight:400;margin-top:4px;">You can also choose any topic manually.</span></button>` : ''}
        </div>
    `;
    updateProgress(currentFlashcards.length, currentFlashcards.length);

    // Dynamic buttons based on mode
    const restartBtn = document.createElement("button");
    restartBtn.innerText = "🔁 Review Again";
    restartBtn.className = "restart-button";
    restartBtn.style.marginRight = "10px";
    restartBtn.onclick = () => attemptStartFlashcard(currentFlashcardTopic); // Go back to choice
    container.appendChild(restartBtn);

    const challengeBtn = document.createElement("button");
    challengeBtn.innerHTML = "⚔️ Challenge a Friend";
    challengeBtn.className = "challenge-button";
    challengeBtn.onclick = () => challengeFriend(currentFlashcards.length, 0, "Flashcards");
    container.appendChild(challengeBtn);

    const previewBtn = document.createElement("button");
    previewBtn.innerText = "👁️ Preview & Print";
    previewBtn.style.backgroundColor = "#007bff"; 
    previewBtn.style.color = "white";
    previewBtn.style.marginLeft = "10px";
    previewBtn.onclick = generatePrintPreview;
    container.appendChild(previewBtn);

    const backBtn = document.createElement("button");
    backBtn.innerText = "⬅️ Back to Topics";
    backBtn.className = "back-button";
    backBtn.onclick = _fcBackToList;
    container.appendChild(backBtn);

    // ── CHANGE 2: Switch learning modality panel ──
    const switchDiv = document.createElement("div");
    switchDiv.style.cssText = "margin-top:30px; padding:18px; background:#0d1b2a; border-radius:12px; border:1px solid #3e506e; text-align:center;";
    switchDiv.innerHTML = `
        <p style="color:#a0a8b4; margin:0 0 12px 0; font-size:0.9em;">🔄 <strong style="color:#72efdd;">Switch Learning Mode</strong></p>
        <div style="display:flex; flex-wrap:wrap; gap:8px; justify-content:center;">
            <button onclick="renderQuiz()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">📝 MCQ</button>
            <button onclick="renderShortAnswers()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">✍️ Short Answer</button>
            <button onclick="renderEssaySimulation()" style="background:#2b3a55; color:white; border:1px solid #3e506e; padding:8px 14px; border-radius:8px; cursor:pointer; font-size:0.85em;">📄 Essay Sim</button>
        </div>
    `;
    if (_pruneSwitchPanel(switchDiv)) container.appendChild(switchDiv);

    recordProgressSession('flashcard', currentFlashcards.length, currentFlashcards.length, `${currentFlashcardTopic} Flashcards`);
    logAnalyticsEvent('flashcard_complete', `${currentFlashcardTopic} (${currentFlashcardMode} mode)`);
}

// ============================================================
// === 9. SMART FEATURES & PRINT ===
// ============================================================

function challengeFriend(score, total, modeName) {
    const link = "https://kaerikalmar.github.io/KaeriEdTech";
    let message = "";
    
    if (modeName === "Flashcards") {
        message = `I mastered the ${score} Flashcard Deck on Kaeri EdTech! I Challenge you to beat me! 👇\n${link}`;
    } else {
        const percent = Math.round((score / total) * 100);
        message = `I scored ${percent}% (${score}/${total}) in ${currentCourse} ${currentTerm} (${modeName})! Challenge you to beat my score! 👇\n${link}`;
    }
    window.open(`https://wa.me/?text=${encodeURIComponent(message)}`, '_blank');
}

// ── BRAND CONSTANTS (unchanged) ─────────────────────────────────────────
const COURSE_IDENTITY = {
    'CS110': { accent: '#00bcd4', name: 'Introduction to Computing' },
    'MA110': { accent: '#42a5f5', name: 'Mathematics' },
    'PH110': { accent: '#ab47bc', name: 'Physics' },
    'CH110': { accent: '#ef5350', name: 'Chemistry' },
    'BI110': { accent: '#7cb342', name: 'Biology' },
    'BI111': { accent: '#7cb342', name: 'Biology' },
    'LA111': { accent: '#ffa726', name: 'Communication Skills' },
    'MT221': { accent: '#26a69a', name: 'Mineral Processing' },
};

const SECTION_PALETTE = [
    { bg: '#f1f8e9', acc: '#7cb342' },
    { bg: '#e0f7fa', acc: '#00bcd4' },
    { bg: '#ffebee', acc: '#ef5350' },
    { bg: '#e3f2fd', acc: '#42a5f5' },
    { bg: '#f3e5f5', acc: '#ab47bc' },
    { bg: '#fff3e0', acc: '#ffa726' },
    { bg: '#e0f2f1', acc: '#26a69a' },
    { bg: '#fce4ec', acc: '#ec407a' },
    { bg: '#f9fbe7', acc: '#c0ca33' },
];

const SESSION_LABELS = {
    mcq:         { title: 'Multiple Choice',    icon: '📋' },
    shortAnswer: { title: 'Short Answer',       icon: '✍️'  },
    essay:       { title: 'Essay Simulation',   icon: '📄' },
    flashcard:   { title: 'Flashcard Glossary', icon: '🃏' },
};

function _courseIdentity(course) {
    return COURSE_IDENTITY[course] || { accent: '#111435', name: course };
}
function _termLabel(term) {
    return term ? 'Term ' + term.replace('T', '') : '';
}

function _buildSectionsFromSession() {
    const type = currentQuizType;
    const sections = [];

    if (type === 'mcq' || type === 'shortAnswer') {
        const groups = {}, order = [];
        currentQuizData.forEach((q) => {
            const topic = q.topic || q.section || 'General';
            if (!groups[topic]) { groups[topic] = []; order.push(topic); }
            groups[topic].push(q);
        });
        order.forEach((topic, i) => {
            sections.push({
                num:   i + 1,
                name:  topic,
                pal:   SECTION_PALETTE[i % SECTION_PALETTE.length],
                items: groups[topic],
            });
        });
    } else if (type === 'essay' && currentEssay) {
        sections.push({
            num:   1,
            name:  currentEssay.title,
            pal:   SECTION_PALETTE[0],
            items: currentEssay.steps,
        });
    } else if (type === 'flashcard') {
        // Flashcards are Main topic → Subtopic ("Parent: Child"). The kit prints the whole subtopic
        // deck in authored order (not just the SRS-due queue) and labels both levels.
        const full   = currentFlashcardTopic || '';
        const sep    = full.indexOf(':');
        const parent = sep > -1 ? full.slice(0, sep).trim() : '';
        const child  = sep > -1 ? full.slice(sep + 1).trim() : full;
        const deck   = (currentFlashcardTopics && currentFlashcardTopics[full]) || currentFlashcards || [];
        sections.push({
            num:    1,
            parent: parent,                       // Main topic ('' when the topic has no "Parent:" prefix)
            name:   child,                        // Subtopic
            pal:    SECTION_PALETTE[3],
            items:  deck.map(function (c) { return { front: c.front, back: c.back }; }),   // drop SRS fields
        });
    }
    return sections;
}

// "Main topic › Subtopic" label used on kit cards (plain subtopic when there is no main topic)
function _kitSectionLabel(sec) {
    return sec.parent ? sec.parent + ' › ' + sec.name : sec.name;
}

function _itemCardHTML(item, sectionName, type, idx, pal) {
    const acc = pal.acc;
    let labelText = '', qHTML = '', aHTML = '', eHTML = '';

    function md(t) { return t ? parseKaeriMarkdown(t) : ''; }

    if (type === 'mcq') {
        labelText = 'Q' + (idx + 1);
        qHTML = md(item.q);

        // Full options list — highlight correct choice for revision-kit self-test
        let optionsHTML = '<div style="margin:8px 0 10px 0;">';
        (item.options || []).forEach(function (opt, i) {
            const letter    = String.fromCharCode(65 + i);
            const isCorrect = (i === item.correct);
            if (isCorrect) {
                optionsHTML += '<div style="padding:5px 10px;margin:3px 0;'
                    + 'background:#e8f5e9;border-left:4px solid #28a745;'
                    + 'border-radius:0 4px 4px 0;font-weight:700;color:#1e3a2f;">'
                    + letter + '. ' + md(opt) + ' <span style="color:#28a745;">✓</span>'
                    + '</div>';
            } else {
                optionsHTML += '<div style="padding:5px 10px;margin:3px 0;color:#444;">'
                    + letter + '. ' + md(opt)
                    + '</div>';
            }
        });
        optionsHTML += '</div>';

        qHTML += optionsHTML;
        aHTML = '<strong>Answer:</strong> ' + String.fromCharCode(65 + item.correct);
        eHTML = md(item.explanation || 'No additional explanation.');
    } else if (type === 'shortAnswer') {
        labelText = 'Q' + (idx + 1);
        qHTML = md(item.q);
        aHTML = '<strong>Keywords:</strong> ' + (item.keywords || []).join(', ');
        eHTML = md(item.explanation || 'No additional explanation.');
    } else if (type === 'essay') {
        labelText = 'Step ' + (idx + 1);
        qHTML = md(item.q);

        // Same layout as MCQ: all options, correct one highlighted
        let optionsHTML = '<div style="margin:8px 0 10px 0;">';
        (item.options || []).forEach(function (opt, i) {
            const letter    = String.fromCharCode(65 + i);
            const isCorrect = (i === item.correct);
            if (isCorrect) {
                optionsHTML += '<div style="padding:5px 10px;margin:3px 0;'
                    + 'background:#e8f5e9;border-left:4px solid #28a745;'
                    + 'border-radius:0 4px 4px 0;font-weight:700;color:#1e3a2f;">'
                    + letter + '. ' + md(opt) + ' <span style="color:#28a745;">✓</span>'
                    + '</div>';
            } else {
                optionsHTML += '<div style="padding:5px 10px;margin:3px 0;color:#444;">'
                    + letter + '. ' + md(opt)
                    + '</div>';
            }
        });
        optionsHTML += '</div>';

        qHTML += optionsHTML;
        aHTML = '<strong>Answer:</strong> ' + String.fromCharCode(65 + item.correct);
        eHTML = md(item.explanation || 'No additional explanation.');
    } else if (type === 'flashcard') {
        labelText = 'Card ' + (idx + 1);
        qHTML = md(item.front);
        aHTML = md(item.back);
        eHTML = '';
    }

    return `
    <div style="border:1px solid #ddd;border-left:5px solid ${acc};border-radius:6px;background:#fff;
                padding:13px 15px;box-shadow:0 2px 5px rgba(0,0,0,0.05);
                page-break-inside:avoid;break-inside:avoid;margin-bottom:0;">
        <div style="font-size:10px;font-weight:800;color:${acc};letter-spacing:0.5px;margin-bottom:3px;text-transform:uppercase;">${labelText}</div>
        <div style="font-size:9px;font-weight:600;color:${acc};text-transform:uppercase;letter-spacing:0.3px;margin-bottom:5px;">${sectionName}</div>
        <div style="font-size:13px;font-weight:700;color:#111435;margin-bottom:9px;line-height:1.4;">${qHTML}</div>
        <div style="font-size:12px;font-weight:500;color:#1e3a2f;background:#f0faf4;padding:6px 10px;border-radius:4px;margin-bottom:6px;">${aHTML}</div>
        ${eHTML ? `<div style="background:#f9f9f9;padding:6px 10px;font-size:11px;color:#333;line-height:1.45;border-left:4px solid ${acc};border-radius:0 4px 4px 0;">
            <span style="font-weight:800;color:${acc};text-transform:uppercase;font-size:10px;margin-right:4px;">EXPLANATION</span>${eHTML}</div>` : ''}
    </div>`;
}

// ── IN-APP PREVIEW (unchanged) ─────────────────────────────────────────────
function generatePrintPreview() {
    const sections = _buildSectionsFromSession();
    const date     = new Date().toLocaleDateString('en-GB', { day:'numeric', month:'long', year:'numeric' });
    const sessInfo = SESSION_LABELS[currentQuizType] || { title: currentQuizType, icon: '📄' };
    const identity = _courseIdentity(currentCourse);
    const termLbl  = _termLabel(currentTerm);

    let totalItems = 0;
    sections.forEach(s => { totalItems += s.items.length; });

    let previewHTML = `
    <div style="font-family:Arial,sans-serif;color:#1a1a1a;font-size:10pt;">
        <div style="border-bottom:3px solid #111435;padding-bottom:10px;margin-bottom:18px;">
            <div style="margin-bottom:8px;">${_brandLogoImg(40, 8)}</div>
            <div style="font-size:9px;font-weight:700;color:#888;text-transform:uppercase;letter-spacing:1px;margin-bottom:4px;">
                ${currentCourse} · ${identity.name} · ${termLbl}
            </div>
            <h2 style="font-size:16pt;margin:0 0 4px 0;color:#111435;">${sessInfo.icon} ${sessInfo.title}</h2>
            <div style="font-size:8pt;color:#555;">Generated: ${date} &nbsp;|&nbsp; ${totalItems} items across ${sections.length} section${sections.length !== 1 ? 's' : ''}</div>
            <div style="font-size:7.5pt;color:#888;margin-top:3px;border-top:1px solid #eee;padding-top:3px;">
                Kaeri EdTech Study Systems &nbsp;|&nbsp; 📞 096-100-5406 &nbsp;|&nbsp; 096-431-2504
            </div>
        </div>`;

    sections.forEach(s => {
        previewHTML += `
        <div style="background:${s.pal.bg};color:${s.pal.acc};padding:7px 12px;
                    border-left:5px solid ${s.pal.acc};font-weight:700;font-size:11px;
                    margin-bottom:8px;border-radius:3px;">
            ${s.parent ? `<div style="font-size:9px;font-weight:700;letter-spacing:0.5px;opacity:0.85;margin-bottom:2px;">MAIN TOPIC · ${s.parent.toUpperCase()}</div>` : ''}SECTION ${s.num} · ${s.name.toUpperCase()}
        </div>`;
        s.items.forEach((item, idx) => {
            previewHTML += `<div style="margin-bottom:8px;">${_itemCardHTML(item, _kitSectionLabel(s), currentQuizType, idx, s.pal)}</div>`;
        });
    });

    previewHTML += `
        <div style="margin-top:18px;padding-top:10px;border-top:1px solid #ddd;text-align:center;font-size:7.5pt;color:#888;">
            Study smarter with Kaeri EdTech &mdash; 📞 096-100-5406 &nbsp;|&nbsp; 096-431-2504
        </div>
    </div>`;

    printContentData = {
        sections,
        date,
        course:      currentCourse,
        term:        currentTerm,
        sessionType: currentQuizType,
    };

    const previewContent = document.getElementById('print-preview-content');
    if (previewContent) {
        previewContent.innerHTML = previewHTML;
        if (typeof renderMath === 'function') renderMath('print-preview-content');
    }

    document.getElementById('print-preview-modal').classList.add('show');
    document.body.style.overflow = 'hidden';
}

// ── PROCEED TO PRINT (with access guard, analytics, modal behaviour) ──
function proceedToPrint() {
    // Free users: close preview, notify, open payment modal, log attempt
    if (!hasFullAccess) {
        closePrintPreview();
        showAppNotification("🔒 Unlock Full Access To Print The Revision Kits", "warning", 5000);
        openPaymentModal();
        logAnalyticsEvent('print_attempt_blocked', `${currentCourse} ${currentTerm} - ${currentQuizType}`);
        return;
    }

    // Paid users: proceed
    if (!printContentData) return;
    closePrintPreview();

    const { sections, date, course, term, sessionType } = printContentData;
    const totalItems = sections.reduce((sum, s) => sum + s.items.length, 0);
    
    // Log successful print generation
    logAnalyticsEvent('print_pdf_generated', `${course} ${term} | ${sessionType} | ${totalItems} items`);

    const fullHTML = _buildFullPrintDocument(course, term, sessionType, sections, date);

    const printWin = window.open('', '_blank');
    if (!printWin) {
        showAppNotification('⚠️ Pop-up blocked. Allow pop-ups for this site, then tap Print again.', 'warning', 5000);
        const blob = new Blob([fullHTML], { type: 'text/html' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.target = '_blank';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        return;
    }

    printWin.document.open();
    printWin.document.write(fullHTML);
    printWin.document.close();
}

function closePrintPreview() {
    const modal = document.getElementById('print-preview-modal');
    if (modal) modal.classList.remove('show');
    document.body.style.overflow = 'auto';
}

// Revision-kit helpers (embedded into the print document via toString).
// Maths is set aside while markdown runs, so line breaks, * and | never damage it.
function kaeriKitMd(text) {
    if (!text) return '';
    const mark = String.fromCharCode(1), saved = [];
    const safe = String(text).replace(/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?:\\.|[^$\n])+?\$/g, function (m) {
        return mark + (saved.push(m) - 1) + mark;
    });
    let html = parseKaeriMarkdown(safe).replace(/<\/li><br>/g, '</li>').replace(/(<\/h[23]>|<\/blockquote>)<br>/g, '$1');
    return html.replace(new RegExp(mark + '(\\d+)' + mark, 'g'), function (_, i) {
        return saved[i].split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;');
    });
}

// Lays cards onto A4 pages using their real, final height.
function kaeriKitRun(sections, createCard, headText) {
    const root = document.getElementById('dynamic-content');
    const el = function (cls, html) { const d = document.createElement('div'); d.className = cls; d.innerHTML = html || ''; return d; };
    const newSheet = function () {
        return el('sheet',
            '<div class="pg-header"><span class="brand"><i class="brand-mark hd"></i>KAERI EDTECH</span><span class="meta">' + headText + '</span></div>' +
            '<div class="pg-footer"><span>© ' + new Date().getFullYear() + ' Kaeri EdTech. All rights reserved.</span><span class="pg-num"></span></div>' +
            '<div class="pg-content"></div>');
    };
    const newPage = function () { const s = newSheet(); root.appendChild(s); return s.querySelector('.pg-content'); };
    const fits = function (b) { return b.scrollHeight <= b.clientHeight + 1; };
    const room = function (b, px) { const d = el(''); d.style.height = px + 'px'; b.appendChild(d); const ok = fits(b); d.remove(); return ok; };

    // shrink only the wide formula or table, never the whole page
    function fitWidth(card) {
        card.querySelectorAll('.katex-display, .kaeri-table-wrap').forEach(function (x) {
            for (let z = 95; x.scrollWidth > x.clientWidth + 1 && z >= 60; z -= 5) x.style.fontSize = z + '%';
        });
    }

    // the smallest pieces a long card may be divided into; tables stay whole
    function piecesOf(card) {
        const out = [];
        Array.from(card.children).forEach(function (box) {
            if (!box.matches('.q-text, .ans, .expl')) { out.push({ box: null, nodes: [box] }); return; }
            let nodes = [], real = false;
            Array.from(box.childNodes).forEach(function (n) {
                const c = n.classList;
                const table = !!c && (c.contains('kaeri-table-wrap') || c.contains('kp-wrap'));
                nodes.push(n);
                if (n.textContent.trim() && !/^H[23]$/.test(n.nodeName) && !(c && c.contains('expl-label'))) real = true;
                if (table || (n.nodeName === 'BR' && real)) { out.push({ box: box, nodes: nodes, table: table }); nodes = []; real = false; }
            });
            if (nodes.length) out.push({ box: box, nodes: nodes });
        });
        for (let i = out.length - 1; i > 0; i--) {   // a table stays with the line that introduces it
            if (out[i].table && out[i - 1].box === out[i].box) {
                out[i - 1].nodes = out[i - 1].nodes.concat(out[i].nodes);
                out.splice(i, 1);
            }
        }
        return out;
    }

    function split(card, body) {
        if (!room(body, 220)) body = newPage();
        const pieces = piecesOf(card);
        let part, box, owner;
        function open() { part = card.cloneNode(false); body.appendChild(part); owner = null; }
        function add(a) {
            if (!a.box) { a.nodes.forEach(function (n) { part.appendChild(n); }); owner = null; return; }
            if (owner !== a.box) { box = a.box.cloneNode(false); part.appendChild(box); owner = a.box; }
            a.nodes.forEach(function (n) { box.appendChild(n); });
        }
        open();
        pieces.forEach(function (a) {
            add(a);
            if (fits(body)) return;
            a.nodes.forEach(function (n) { n.remove(); });
            if (a.box && !box.childNodes.length) box.remove();
            if (!part.childNodes.length) part.remove();
            if (body.childNodes.length) body = newPage();
            open(); add(a);
            // one block taller than a whole page is scaled down rather than cut
            for (let z = 0.95; !fits(body) && z >= 0.4; z -= 0.05) part.style.zoom = z;
        });
        return body;
    }

    function place(card, body) {
        body.appendChild(card); fitWidth(card);
        if (fits(body)) return body;
        card.remove();
        const last = body.lastElementChild;
        const banner = last && last.classList.contains('topic-banner') ? last : null;
        if (body.childNodes.length > (banner ? 1 : 0)) {
            const next = newPage();
            if (banner) next.appendChild(banner);
            next.appendChild(card);
            if (fits(next)) return next;
            card.remove();
            body = next;
        }
        return split(card, body);
    }

    function build() {
        let toc = document.getElementById('toc-body');
        const rows = Array.from(toc.children);
        toc.textContent = '';
        rows.forEach(function (r) {
            toc.appendChild(r);
            if (fits(toc)) return;
            const s = newSheet();
            toc.closest('.sheet').after(s);
            toc = s.querySelector('.pg-content');
            toc.appendChild(r);
        });

        let body = newPage();
        sections.forEach(function (sec) {
            const banner = el('topic-banner',
                (sec.parent ? '<div class="banner-parent">' + sec.parent + '</div>' : '') + 'Section ' + sec.num + ': ' + sec.name);
            banner.style.setProperty('--bg', sec.pal.bg);
            banner.style.setProperty('--acc', sec.pal.acc);
            if (!room(body, 260)) body = newPage();
            body.appendChild(banner);
            sec.items.forEach(function (item, i) {
                const card = createCard(item, sec.parent ? sec.parent + ' › ' + sec.name : sec.name, i, sec.pal);
                if (window.renderMathInElement) {
                    window.renderMathInElement(card, { throwOnError: false, delimiters: [
                        { left: '$$', right: '$$', display: true }, { left: '\\[', right: '\\]', display: true },
                        { left: '$', right: '$', display: false }, { left: '\\(', right: '\\)', display: false }] });
                }
                body = place(card, body);
            });
        });
        document.querySelectorAll('.sheet').forEach(function (s, i) {
            const n = s.querySelector('.pg-num');
            if (n) n.textContent = 'Page ' + (i + 1);
        });
    }

    async function start() {
        const fonts = Promise.all(Array.from(document.fonts, function (f) { return f.load().catch(function () {}); }));
        await Promise.race([fonts, new Promise(function (r) { setTimeout(r, 8000); })]);
        try { build(); }
        finally { document.getElementById('kaeri-loading').style.display = 'none'; }
        requestAnimationFrame(function () { requestAnimationFrame(function () { window.print(); }); });
    }
    // 'load' fires after the deferred KaTeX scripts have run
    if (document.readyState === 'complete') start(); else window.addEventListener('load', start);
}

// ── FULL BRANDED A4 PRINT DOCUMENT (GENERIC DESIGN + ALL IMPROVEMENTS) ──
function _buildFullPrintDocument(course, term, sessionType, sections, date) {
    const identity  = _courseIdentity(course);
    const termLabel = _termLabel(term);
    const sessInfo  = SESSION_LABELS[sessionType] || { title: sessionType, icon: '📄' };
    
    // ✅ QR code points to Kaeri EdTech revision platform
// ✅ Updated URL + vertical-line-style QR rendering attempt
const platformUrl = 'https://kaerikalmar.github.io/KaeriEdTech';
const qrUrl = 'https://quickchart.io/qr?text=' + encodeURIComponent(platformUrl) + '&dark=111435&size=300&margin=2';

    let totalItems = 0;
    sections.forEach(s => { totalItems += s.items.length; });

    // Build TOC rows
    let tocRows = '';
    sections.forEach(s => {
        const typePrefix = sessionType === 'flashcard' ? 'Card' : sessionType === 'essay' ? 'Step' : 'Q';
        tocRows += `
        <div style="display:flex;align-items:center;padding:11px 18px;border-radius:4px;
                    font-size:12px;font-weight:500;background:${s.pal.bg};margin-bottom:6px;
                    page-break-inside:avoid;break-inside:avoid;">
            <span style="font-weight:800;color:${s.pal.acc};margin-right:18px;min-width:22px;">${String(s.num).padStart(2, '0')}</span>
            <span style="flex-grow:1;color:#222;">${s.parent ? `<span style="display:block;font-size:9px;font-weight:700;letter-spacing:0.5px;text-transform:uppercase;color:${s.pal.acc};margin-bottom:2px;">${s.parent}</span>` : ''}${s.name}</span>
            <span style="color:#666;margin-right:14px;font-size:10px;">${typePrefix}1 – ${typePrefix}${s.items.length}</span>
            <span style="font-weight:700;color:${s.pal.acc};">${s.items.length} items</span>
        </div>`;
    });

    const sectionsJSON = JSON.stringify(sections).replace(/</g, '\\u003c');   // text can never close the <script> tag
    const currentYear = new Date().getFullYear();

    // Cover: Main topic / Subtopic (flashcard kits)
    const kitParents = sections.map(s => s.parent).filter((p, i, a) => p && a.indexOf(p) === i);
    const coverTopicHTML = kitParents.length ? `
        <div style="margin-top:22px;max-width:78%;border-left:4px solid var(--yellow);padding-left:14px;">
            <div style="font-size:10px;font-weight:800;color:var(--yellow);letter-spacing:1.5px;">MAIN TOPIC</div>
            <div style="font-size:17px;font-weight:700;color:white;margin:2px 0 10px 0;line-height:1.3;">${kitParents.join(' · ')}</div>
            <div style="font-size:10px;font-weight:800;color:var(--yellow);letter-spacing:1.5px;">SUBTOPIC${sections.length !== 1 ? 'S' : ''}</div>
            <div style="font-size:14px;font-weight:500;color:#ddd;margin-top:2px;line-height:1.4;">${sections.map(s => s.name).join(' · ')}</div>
        </div>` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=794">
<title>Kaeri EdTech · ${course} ${termLabel} · ${sessInfo.title}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
<!-- KaTeX CSS + JS -->
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css">
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js"></script>
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/contrib/auto-render.min.js"></script>
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/contrib/mhchem.min.js"></script>
<style>
    :root { --primary:#111435; --yellow:#fccb00; }
    *, *::before, *::after { box-sizing:border-box; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
    body { margin:0; padding:0; background:#e6e6e6; font-family:'Inter',Arial,sans-serif; }
    @page { size:A4; margin:0; }
    .sheet { width:210mm; height:297mm; background:white; margin:20px auto; position:relative; overflow:hidden; page-break-after:always; box-shadow:0 0 15px rgba(0,0,0,0.25); }
    @media print { body { background:none; } .sheet { margin:0; box-shadow:none; } }
    .pg-header { position:absolute; top:13mm; left:14mm; right:14mm; height:14mm; border-bottom:2px solid var(--primary); display:flex; justify-content:space-between; align-items:flex-end; padding-bottom:5px; color:var(--primary); }
    .pg-footer { position:absolute; bottom:13mm; left:14mm; right:14mm; height:10mm; border-top:1px solid #ccc; display:flex; justify-content:space-between; align-items:center; font-size:9px; color:#888; padding-top:4px; }
    .pg-content { position:absolute; top:32mm; bottom:27mm; left:14mm; right:14mm; overflow:hidden; display:flex; flex-direction:column; }
    :root { --brand-logo: url('${_brandLogoURI()}'); }
    .brand-mark { display:inline-block; flex:none; background-image:var(--brand-logo); background-size:contain; background-repeat:no-repeat; background-position:center; }
    .brand-mark.hd { width:9mm; height:9mm; border-radius:2mm; }
    .brand-mark.cv { width:22mm; height:22mm; border-radius:4mm; }
    .brand-mark.bk { width:30mm; height:30mm; border-radius:5mm; }
    .brand { display:inline-flex; align-items:center; gap:7px; font-weight:800; font-size:13px; letter-spacing:0.5px; text-transform:uppercase; color:var(--primary); }
    .meta { font-size:9px; font-weight:600; color:#666; text-transform:uppercase; }
    .pg-num { font-weight:700; color:var(--primary); }
    .sheet.cover { background:var(--primary); color:white; display:flex; flex-direction:column; justify-content:center; padding:18mm; }
    .cover-graphics { position:absolute; inset:0; overflow:hidden; pointer-events:none; }
    .diag { position:absolute; top:-50%; right:-20%; width:150%; height:150%; background:linear-gradient(135deg,transparent 45%,rgba(252,203,0,0.13) 45%,rgba(252,203,0,0.13) 55%,transparent 55%); transform:rotate(25deg); }
    .circ { position:absolute; bottom:-150px; left:-150px; width:400px; height:400px; border-radius:50%; background:rgba(26,32,85,0.75); }
    .cover-inner { position:relative; z-index:2; height:100%; display:flex; flex-direction:column; justify-content:center; }
    .stats-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin:36px 0; max-width:72%; }
    .stat-num { font-size:40px; font-weight:800; color:var(--yellow); display:block; line-height:1; }
    .stat-lbl { font-size:10px; text-transform:uppercase; color:#ddd; letter-spacing:1px; }
    .cover-rule { border-top:1px solid var(--yellow); padding-top:18px; margin-top:auto; }
    .sec-title { font-size:13px; font-weight:800; color:var(--primary); border-bottom:3px solid var(--yellow); padding-bottom:8px; margin-bottom:14px; }
    #kaeri-loading { position:fixed; inset:0; background:rgba(17,20,53,0.92); display:flex; flex-direction:column; align-items:center; justify-content:center; z-index:9999; color:white; font-family:'Inter',Arial,sans-serif; gap:18px; }
    .kaeri-spinner { width:48px; height:48px; border:4px solid rgba(252,203,0,0.2); border-top-color:#fccb00; border-radius:50%; animation:spin 0.8s linear infinite; }
    @keyframes spin { to { transform:rotate(360deg); } }
    #kaeri-loading p { font-size:14px; color:#fccb00; font-weight:600; margin:0; }
    .how-to-box { background:#e8eaf6; border-left:5px solid #1a237e; padding:12px 16px; border-radius:0 8px 8px 0; margin:15px 0; }
    .how-to-step { display:flex; gap:10px; margin-bottom:7px; }
    .step-num { width:20px; height:20px; border-radius:50%; background:#1a237e; color:white; font-size:10px; font-weight:800; display:flex; align-items:center; justify-content:center; flex-shrink:0; }
    .toc-item { display:flex; align-items:center; padding:10px 16px; border-radius:5px; font-size:12px; font-weight:500; margin-bottom:5px; background:#f4f4fa; }
    .toc-num { font-weight:800; margin-right:16px; width:22px; }
    .q-card { border:1px solid #c0c0e0; padding:12px 14px; border-radius:7px; background:white; margin-bottom:10px; box-shadow:0 2px 5px rgba(0,0,0,0.05); }
    .q-head { font-size:10.5px; font-weight:800; margin-bottom:4px; }
    .q-text { font-size:14px; font-weight:700; color:var(--primary); margin-bottom:8px; line-height:1.4; }
    .ans { font-size:12px; font-weight:500; background:#f0faf4; padding:7px 11px; border-radius:6px; margin-bottom:7px; border-left:4px solid var(--acc); }
    .expl { background:#f4f4fa; padding:6px 10px; font-size:11px; border-left:3px solid var(--acc); border-radius:0 5px 5px 0; }
    .topic-banner { background:var(--bg); color:var(--acc); padding:8px 13px; border-left:6px solid var(--acc); font-weight:700; margin-bottom:12px; }
    .kaeri-table-wrap { break-inside:avoid; page-break-inside:avoid; margin:8px 0 10px; border:1px solid #c0c0e0; border-radius:6px; overflow:visible; }
    .kaeri-table { border-collapse:collapse; width:100%; font-size:inherit; line-height:1.4; }
    .kaeri-table th { background:var(--bg,#e8eaf6); color:var(--acc,#1a237e); font-weight:800; font-size:0.92em; padding:5px 8px; border-bottom:2px solid var(--acc,#1a237e); vertical-align:bottom; }
    .kaeri-table td { padding:5px 8px; border-bottom:1px solid #e1e1f0; vertical-align:top; font-weight:500; color:#333; }
    .kaeri-table tbody tr:nth-child(even) td { background:#f7f7fc; }
    .kaeri-table tbody tr:last-child td { border-bottom:none; }
    .kaeri-table tr { break-inside:avoid; page-break-inside:avoid; }
    .kp-wrap { break-inside:avoid; page-break-inside:avoid; margin:8px 0 10px; }
    .kp-cross { font-weight:700; margin:0 0 4px; }
    .kaeri-punnett-grid { width:auto; margin:0 auto; }
    .kaeri-punnett-grid th, .kaeri-punnett-grid td { text-align:center; min-width:34px; font-weight:700; }
    .kaeri-punnett-grid td.kp-cell { background:#fff !important; color:#000 !important; border:1px solid #888; }
    .kaeri-punnett-grid tbody th { background:var(--bg,#e8eaf6); border-right:2px solid var(--acc,#1a237e); }
    .kp-a1, .kp-a2 { color:#000 !important; }
    .kp-legend { display:none; }
    .kp-ratio { font-weight:700; margin-top:6px; }
    .kp-note, .kp-error { font-size:0.8em; color:#555; margin-top:4px; }
    .kp-sr { display:none; }
    .katex-display { overflow-x: auto; overflow-y: hidden; padding-bottom: 5px; }
    /* ── readability ── */
    html { -webkit-text-size-adjust:100%; text-size-adjust:100%; }
    .pg-content { display:block; }
    .q-card { margin:0 0 12px; border-color:#b9b9cc; box-shadow:none; color:#1a1a1a; line-height:1.55; }
    .q-head { font-size:11px; color:color-mix(in srgb, var(--acc) 50%, #000) !important; }
    .q-text { font-size:15px; font-weight:600; line-height:1.5; }
    .ans { font-size:14px; line-height:1.55; }
    .expl { font-size:13.5px; line-height:1.6; background:#fff; color:#1a1a1a; padding:4px 0 2px 12px; }
    .expl-label { display:block; font-weight:800; font-size:11.5px; color:color-mix(in srgb, var(--acc) 50%, #000) !important; }
    .expl h2, .expl h3, .q-text h2, .q-text h3, .ans h2, .ans h3 { color:#111435 !important; font-size:1.05em; margin:8px 0 2px !important; }
    .expl blockquote, .ans blockquote { color:#333 !important; font-style:normal !important; margin:6px 0 !important; border-left-color:var(--acc) !important; }
    .topic-banner { color:#111435; font-size:14px; }
    .banner-parent { font-size:11px; }
    .kaeri-table { font-size:13px; }
    .kaeri-table th { color:#111435; }
    .kaeri-table td { color:#1a1a1a; overflow-wrap:break-word; }
</style>
</head>
<body>

<div id="kaeri-loading">
    <div class="kaeri-spinner"></div>
    <p>Building your revision kit…</p>
    <small>Print dialog will open automatically</small>
</div>

<!-- FRONT COVER -->
<div class="sheet cover">
    <div class="cover-graphics"><div class="diag"></div><div class="circ"></div></div>
    <div class="cover-inner">
        <div style="color:var(--yellow);font-weight:700;font-size:11px;letter-spacing:2px;margin-bottom:18px;">
            ${course} · ${identity.name.toUpperCase()}
        </div>
        <h1 style="font-size:46px;font-weight:800;line-height:1.1;margin:0 0 16px 0;">
            ${termLabel}<br>${sessInfo.icon} ${sessInfo.title}
        </h1>
        <p style="font-size:16px;font-weight:300;color:#ddd;line-height:1.5;margin:0;">
            Complete Study Kit &mdash; ${totalItems} Items
        </p>
        ${coverTopicHTML}
        <div class="stats-grid">
            <div><span class="stat-num">${totalItems}</span><span class="stat-lbl">ITEMS</span></div>
            <div><span class="stat-num">${sections.length}</span><span class="stat-lbl">SECTIONS</span></div>
            <div><span class="stat-num" style="font-size:22px;">${course}</span><span class="stat-lbl">COURSE</span></div>
            <div><span class="stat-num">A4</span><span class="stat-lbl">FORMAT</span></div>
        </div>
        <div class="cover-rule">
            <div style="margin-bottom:10px;"><i class="brand-mark cv"></i></div>
            <h3 style="color:var(--yellow);margin:0;">KAERI EDTECH</h3>
            <p style="font-size:10px;opacity:0.75;margin-top:4px;">${identity.name} · ${termLabel} · ${date}</p>
        </div>
    </div>
</div>

<!-- TABLE OF CONTENTS -->
<div class="sheet">
    <div class="pg-header"><span class="brand"><i class="brand-mark hd"></i>KAERI EDTECH</span><span class="meta">${course} · ${termLabel}</span></div>
    <div class="pg-footer"><span>© ${currentYear} Kaeri EdTech</span><span class="pg-num">Page 2</span></div>
    <div class="pg-content" id="toc-body">
        <div class="sec-title">Table of Contents &mdash; ${sections.length} Section${sections.length !== 1 ? 's' : ''}</div>
        ${tocRows}
        <div class="how-to-box">
            <div class="how-to-step"><div class="step-num">1</div><div><strong>Study the Question.</strong> Read each as a learning objective.</div></div>
            <div class="how-to-step"><div class="step-num">2</div><div><strong>Memorize the Answer.</strong> These are the direct facts for the exam.</div></div>
            <div class="how-to-step"><div class="step-num">3</div><div><strong>Internalize the Explanation.</strong> This is the standalone teaching.</div></div>
        </div>
    </div>
</div>

<div id="dynamic-content"></div>

<!-- BACK COVER (with QR code pointing to REVISION PLATFORM) -->
<div class="sheet cover" style="justify-content:flex-start;">
    <div class="cover-graphics"><div class="diag" style="background:linear-gradient(135deg,transparent 45%,rgba(252,203,0,0.08) 45%,rgba(252,203,0,0.08) 55%,transparent 55%);"></div></div>
    <div class="cover-inner" style="justify-content:space-between;">
        <div>
            <div style="margin-bottom:14px;"><i class="brand-mark bk"></i></div>
            <h1 style="color:white;font-size:44px;margin-bottom:8px;">KAERI EDTECH</h1>
            <p style="color:#ddd;font-weight:300;font-size:16px;">Empowering Learners Through Smart Educational Technology</p>
        </div>
        <div style="background:rgba(255,255,255,0.05);border-left:5px solid var(--yellow);padding:22px;border-radius:8px;">
            <div style="display:flex;align-items:center;gap:28px;flex-wrap:wrap;">
                <div style="flex:1;">
                    <div style="font-size:10px;font-weight:800;color:var(--yellow);letter-spacing:1px;margin-bottom:8px;">CALL / WHATSAPP</div>
                    <div style="font-size:22px;font-weight:800;color:white;margin-bottom:3px;">096-100-5406</div>
                    <div style="font-size:22px;font-weight:800;color:white;margin-bottom:18px;">096-431-2504</div>
                    <div style="font-size:10px;font-weight:800;color:var(--yellow);letter-spacing:1px;margin-bottom:4px;">ACCESS OUR REVISION PLATFORM</div>
                    <div style="font-size:11px;color:#aaa;">Scan to access the official Kaeri EdTech revision site for ${course} resources, past papers, and more.</div>
                </div>
                <img src="${qrUrl}" width="110" height="110" style="border:2px solid white;border-radius:8px;">
            </div>
        </div>
        <div style="font-size:10px;color:#aaa;line-height:1.7;border-top:1px solid #333;padding-top:16px;">
            <strong>Document:</strong> ${course} · ${identity.name} · ${termLabel} · ${sessInfo.title}<br>
            <strong>Generated:</strong> ${date} &nbsp;&nbsp;
            <strong>© ${currentYear} Kaeri EdTech. All rights reserved.</strong>
        </div>
    </div>
</div>

<script>
(function() {
    'use strict';
    const sectionsData = ${sectionsJSON};
    const sessionType = '${sessionType}';
    const courseName = '${course}';
    const termLabel = '${termLabel}';
    const sessTitle = '${sessInfo.title}';

    // Markdown parser — the exact functions from the main engine (tables included), embedded verbatim
    ${[kaeriConvertTables, _kaeriInline, parseKaeriMarkdown, kaeriKitMd, kaeriKitRun].map(function (f) { return f.toString(); }).join(String.fromCharCode(10))}

    function createCard(item, secName, idx, pal) {
        const card = document.createElement('div');
        card.className = 'q-card';
        card.style.setProperty('--acc', pal.acc);
        card.style.setProperty('--bg', pal.bg);

        let qText = '', ansHtml = '', explHtml = '';
        if (sessionType === 'mcq') {
            qText = kaeriKitMd(item.q || '');
            var opts = item.options || [];
            var optsHtml = '<div style="margin:8px 0 10px 0;">';
            for (var i = 0; i < opts.length; i++) {
                var letter = String.fromCharCode(65 + i);
                var isCorrect = (i === item.correct);
                if (isCorrect) {
                    optsHtml += '<div style="padding:5px 10px;margin:3px 0;background:#e8f5e9;border-left:4px solid #28a745;border-radius:0 4px 4px 0;font-weight:700;color:#1e3a2f;">'
                        + letter + '. ' + kaeriKitMd(opts[i])
                        + ' <span style="color:#28a745;">✓</span></div>';
                } else {
                    optsHtml += '<div style="padding:5px 10px;margin:3px 0;color:#444;">'
                        + letter + '. ' + kaeriKitMd(opts[i]) + '</div>';
                }
            }
            optsHtml += '</div>';
            qText += optsHtml;
            ansHtml = '<strong>Answer:</strong> ' + String.fromCharCode(65 + item.correct);
            explHtml = kaeriKitMd(item.explanation || 'No additional explanation.');
        } else if (sessionType === 'shortAnswer') {
            qText = kaeriKitMd(item.q || '');
            ansHtml = '<strong>Keywords:</strong> ' + (item.keywords || []).join(', ');
            explHtml = kaeriKitMd(item.explanation || 'No additional explanation.');
        } else if (sessionType === 'essay') {
            qText = kaeriKitMd(item.q || '');
            var eOpts = item.options || [];
            var eOptsHtml = '<div style="margin:8px 0 10px 0;">';
            for (var j = 0; j < eOpts.length; j++) {
                var eLetter = String.fromCharCode(65 + j);
                var eIsCorrect = (j === item.correct);
                if (eIsCorrect) {
                    eOptsHtml += '<div style="padding:5px 10px;margin:3px 0;background:#e8f5e9;border-left:4px solid #28a745;border-radius:0 4px 4px 0;font-weight:700;color:#1e3a2f;">'
                        + eLetter + '. ' + kaeriKitMd(eOpts[j])
                        + ' <span style="color:#28a745;">✓</span></div>';
                } else {
                    eOptsHtml += '<div style="padding:5px 10px;margin:3px 0;color:#444;">'
                        + eLetter + '. ' + kaeriKitMd(eOpts[j]) + '</div>';
                }
            }
            eOptsHtml += '</div>';
            qText += eOptsHtml;
            ansHtml = '<strong>Answer:</strong> ' + String.fromCharCode(65 + item.correct);
            explHtml = kaeriKitMd(item.explanation || 'No additional explanation.');
        } else { // flashcard
            qText = kaeriKitMd(item.front || '');
            ansHtml = kaeriKitMd(item.back || '');
            explHtml = '';
        }

        card.innerHTML = \`
            <div class="q-head" style="color:\${pal.acc}">\${secName} · Item \${idx+1}</div>
            <div class="q-text">\${qText}</div>
            <div class="ans" style="border-left-color:\${pal.acc}">\${ansHtml}</div>
            \${explHtml ? '<div class="expl" style="border-left-color:\${pal.acc}"><span class="expl-label" style="color:\${pal.acc}">📖 Explanation</span> ' + explHtml + '</div>' : ''}
        \`;
        return card;
    }

    kaeriKitRun(sectionsData, createCard, courseName + ' · ' + termLabel + ' · ' + sessTitle);
})();
</script>
</body>
</html>`;
}

    // ============================================================
// === 10. UTILITIES ===
// === v1.1 PATCH: + _escAttr (JS-string escape) + shuffleQuestionOptions (orderMatters) ===
// === v1.6 PATCH: + naturalSort for correct numeric unit/sub-topic ordering ===
// ============================================================

function filterDataByCourseAndTerm(data, course, term) {
    if (!Array.isArray(data)) return [];
    return data.filter(item => item.course === course && item.term === term);
}

function filterFlashcardsByCourseAndTerm(all, course, term) {
    const filtered = {};
    for (const topic in all) {
        if (all.hasOwnProperty(topic)) {
            const cards = all[topic].filter(card => card.course === course && card.term === term);
            if (cards.length > 0) filtered[topic] = cards;
        }
    }
    return filtered;
}

function shuffle(array) {
    let currentIndex = array.length, randomIndex;
    while (currentIndex !== 0) {
        randomIndex = Math.floor(Math.random() * currentIndex);
        currentIndex--;
        [array[currentIndex], array[randomIndex]] = [array[randomIndex], array[currentIndex]];
    }
    return array;
}

// Escape for JS-string context (inline onclick attributes).
// Distinct from escapeHtml() which is for HTML-entity context.
function _escAttr(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// Natural sort helper: Fixes the "Unit 10" appearing before "Unit 6" issue.
// Compares strings numerically so 2 comes before 10.
function naturalSort(a, b) {
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

// Shuffle a question's answer options, honouring the question's authorial intent.
//   orderMatters === 'sequential'               → keep options in author order
//   orderMatters === 'all-of-the-above'         → shuffle distractors, keep last option last
//   orderMatters === 'both-a-and-b'             → same as above
//   (default)                                    → shuffle all, remap `correct`
function shuffleQuestionOptions(q) {
    if (!Array.isArray(q.options) || q.options.length < 2) return Object.assign({}, q);
    if (q.orderMatters === 'sequential') return Object.assign({}, q);

    if (q.orderMatters === 'all-of-the-above' || q.orderMatters === 'both-a-and-b') {
        const distractors = q.options.slice(0, -1);
        const last        = q.options[q.options.length - 1];
        shuffle(distractors);
        const newOptions  = distractors.concat([last]);
        return Object.assign({}, q, {
            options: newOptions,
            correct: newOptions.indexOf(q.options[q.correct])
        });
    }

    const order = q.options.map(function (_, i) { return i; });
    shuffle(order);
    return Object.assign({}, q, {
        options: order.map(function (i) { return q.options[i]; }),
        correct: order.indexOf(q.correct)
    });
}
// ============================================================
// === 11. TEXT-TO-SPEECH (SMART HUMAN ENGINE) ===
// === v1.5: fixed math reading order, chunked speech (no 15s cut-off),
// ===       voice + speed settings, pause/resume, replay, support checks ===
// ============================================================

const ttsSupported = (typeof window !== 'undefined')
    && ('speechSynthesis' in window)
    && (typeof SpeechSynthesisUtterance !== 'undefined');

// Word commands use (?![A-Za-z]) so "\int" is never caught by "\in", "\to" by "\top", etc.
const ttsMap = [
    // Greek letters / symbols
    { r: /\\infty(?![A-Za-z])/g, s: " infinity " },
    { r: /\\alpha(?![A-Za-z])/g, s: "alpha" }, { r: /\\beta(?![A-Za-z])/g, s: "beta" }, { r: /\\gamma(?![A-Za-z])/g, s: "gamma" },
    { r: /\\theta(?![A-Za-z])/g, s: "theta" }, { r: /\\lambda(?![A-Za-z])/g, s: "lambda" }, { r: /\\pi(?![A-Za-z])/g, s: "pi" },
    { r: /\\Delta(?![A-Za-z])/g, s: "Delta" }, { r: /\\delta(?![A-Za-z])/g, s: "delta" }, { r: /\\mu(?![A-Za-z])/g, s: "mew" },
    { r: /\\sigma(?![A-Za-z])/g, s: "sigma" }, { r: /\\omega(?![A-Za-z])/g, s: "omega" }, { r: /\\Omega(?![A-Za-z])/g, s: "Omega" },
    // Logic / sets  (\int MUST come before \in)
    { r: /\\therefore(?![A-Za-z])/g, s: "therefore" }, { r: /\\exists(?![A-Za-z])/g, s: "there exists" },
    { r: /\\forall(?![A-Za-z])/g, s: "for all" },
    { r: /\\int(?![A-Za-z])/g, s: "the integral of" },
    { r: /\\in(?![A-Za-z])/g, s: "is an element of" },
    { r: /\\cup(?![A-Za-z])/g, s: "union" }, { r: /\\cap(?![A-Za-z])/g, s: "intersection" },
    // Functions / calculus
    { r: /\\sin(?![A-Za-z])/g, s: "sine" }, { r: /\\cos(?![A-Za-z])/g, s: "cosine" }, { r: /\\tan(?![A-Za-z])/g, s: "tangent" },
    { r: /\\ln(?![A-Za-z])/g, s: "natural log" }, { r: /\\log(?![A-Za-z])/g, s: "log" },
    { r: /\\sum(?![A-Za-z])/g, s: "the sum of" },
    { r: /dy\/dx/g, s: "d y d x" }, { r: /\\lim(?![A-Za-z])/g, s: "the limit" },
    { r: /\\rightarrow(?![A-Za-z])/g, s: "approaches" }, { r: /\\to(?![A-Za-z])/g, s: "approaches" },
    { r: /\\Rightarrow(?![A-Za-z])/g, s: "implies" }, { r: /\\leftrightarrow(?![A-Za-z])/g, s: "if and only if" },
    // Fractions / powers / roots
    { r: /\\frac\{1\}\{2\}/g, s: "one half" },
    { r: /\\frac\{(.+?)\}\{(.+?)\}/g, s: "$1 over $2" },
    { r: /\^2(?![0-9])/g, s: " squared" }, { r: /\^3(?![0-9])/g, s: " cubed" },
    { r: /\^\{(.+?)\}/g, s: " to the power of $1" },
    { r: /\\sqrt\{(.+?)\}/g, s: "the square root of $1" },
    { r: /\\vec\{(.+?)\}/g, s: "vector $1" },
    // Comparisons / operators
    { r: /\\approx(?![A-Za-z])/g, s: "is approximately" }, { r: /\\neq(?![A-Za-z])/g, s: "is not equal to" },
    { r: /\\leq?(?![A-Za-z])/g, s: "less than or equal to" }, { r: /\\geq?(?![A-Za-z])/g, s: "greater than or equal to" },
    { r: /\\times(?![A-Za-z])/g, s: "times" }, { r: /\\div(?![A-Za-z])/g, s: "divided by" }, { r: /\\cdot(?![A-Za-z])/g, s: "dot" },
    { r: /\\pm(?![A-Za-z])/g, s: "plus or minus" }, { r: /\\circ(?![A-Za-z])/g, s: " degrees" },
    // Chemistry / text wrappers
    { r: /\\ce\{(.+?)\}/g, s: "$1" }, { r: /->/g, s: " yields " },
    { r: /\\text\{(.+?)\}/g, s: "$1" }, { r: /\\mathrm\{(.+?)\}/g, s: "$1" },
    // Markdown clean-up
    { r: /\*\*/g, s: "" }, { r: /__/g, s: "" }, { r: /^#+\s*/gm, s: "" }, { r: /^>\s?/gm, s: "" },
    // Subscripts (after "__" is removed)
    { r: /_\{(.+?)\}/g, s: " sub $1" }, { r: /_([A-Za-z0-9])/g, s: " sub $1" },
    // Plain-text maths symbols
    { r: /\s>\s/g, s: " is greater than " }, { r: /\s<\s/g, s: " is less than " },
    { r: /≤/g, s: " less than or equal to " }, { r: /≥/g, s: " greater than or equal to " },
    { r: /≠/g, s: " is not equal to " }, { r: /≈/g, s: " is approximately " },
    { r: /×/g, s: " times " }, { r: /÷/g, s: " divided by " }, { r: /→/g, s: " yields " },
    { r: /±/g, s: " plus or minus " }, { r: /√/g, s: " square root of " }, { r: /∞/g, s: " infinity " },
    { r: /°C/g, s: " degrees Celsius" }, { r: /°/g, s: " degrees" }, { r: /%/g, s: " percent" },
    // Whatever LaTeX is left
    { r: /\$\$/g, s: "" }, { r: /\$/g, s: "" }, { r: /\\/g, s: "" }
];

function humanizeLaTeX(text) {
    let cleanText = kaeriConvertTables(String(text == null ? '' : text), null, true)   // tables → spoken rows

        // Paragraph/line breaks become real newlines first, so markdown headings ("## Title") are still
        // recognised by the clean-up rules in ttsMap. They turn into spoken pauses further below.
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|h[1-6])\s*>/gi, '\n')
        .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')          // Other HTML tags
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
    ttsMap.forEach(map => { cleanText = cleanText.replace(map.r, map.s); });
    return cleanText
        // Each break (single or repeated) becomes ONE full stop, unless the line already ends in punctuation.
        // A paragraph break (blank line / double <br>, e.g. after a heading) also adds a hidden \u00b6 marker
        // that _speakNext turns into a longer pause. The marker is stripped before anything is spoken.
        .replace(/([.!?\u2026:;,])?[ \t]*\n\s*/g, function (m, p) {
            if ((m.match(/\n/g) || []).length >= 2) return (p && /[.!?\u2026]/.test(p) ? p : '.') + '\u00b6 ';
            return p ? p + ' ' : '. ';
        })
        // Never leave doubled sentence punctuation behind (". .", "?.", etc.)
        .replace(/([.!?\u2026])(?:\s*[.!?\u2026])+/g, '$1')
        .replace(/\s+/g, ' ').trim();
}

// ---------- Reader state ----------
let ttsRate = (function () {
    const v = parseFloat(localStorage.getItem('kaeri_tts_rate'));
    return (isFinite(v) && v >= 0.5 && v <= 2) ? v : 1;
})();
let ttsVoiceURI = localStorage.getItem('kaeri_tts_voice') || '';
let ttsVoices = [];
let ttsSession = 0;          // bumped on every stop so stale callbacks do nothing
// Silence between spoken pieces, in ms at 1x speed. It shrinks as the reading speed goes up, and the voice's own
// start-up delay (measured below) is taken off it, so the gap you hear is about this long on any phone or voice.
const TTS_PAUSE = { sentence: 260, clause: 120, none: 30, math: 420, para: 520, label: 140 };
let ttsStartLatency = 0;     // ms between speak() and the first sound, averaged over recent pieces
let ttsQueue = [];           // chunks still to speak
let ttsCurrentChunk = '';
let ttsSpeaking = false;
let ttsPaused = false;
let ttsLastText = '';
let ttsOnFinish = null;      // one-shot callback: fires when the queue empties naturally (used by the document reader)
let utterance = null;

function _loadVoices() {
    if (!ttsSupported) return;
    try { ttsVoices = window.speechSynthesis.getVoices() || []; } catch (e) { ttsVoices = []; }
}
if (ttsSupported) {
    _loadVoices();
    try {
        window.speechSynthesis.addEventListener('voiceschanged', function () {
            _loadVoices();
            _fillTtsVoiceList();
        });
    } catch (e) {}
} else {
    document.documentElement.classList.add('no-tts');
}

/** Saved voice, else the best English voice on the device (Zambian > South African > British > US > any English). */
function ttsPickVoice() {
    if (!ttsVoices.length) return null;
    if (ttsVoiceURI) {
        const saved = ttsVoices.find(v => v.voiceURI === ttsVoiceURI);
        if (saved) return saved;
    }
    const norm = v => String(v.lang || '').replace('_', '-').toLowerCase();
    const order = ['en-zm', 'en-za', 'en-gb', 'en-us'];
    for (let i = 0; i < order.length; i++) {
        const hit = ttsVoices.find(v => norm(v) === order[i]);
        if (hit) return hit;
    }
    return ttsVoices.find(v => /^en/.test(norm(v))) || null;
}

/** Break text into short, natural chunks. Chrome silently stops utterances that run past ~15 seconds. */
function splitForSpeech(text) {
    const MAX = 200;
    const pieces = String(text).match(/[^.!?…]+[.!?…]*\s*/g) || [String(text)];
    const chunks = [];
    let cur = '';
    const push = s => { s = s.trim(); if (s) chunks.push(s); };
    pieces.forEach(p => {
        if (p.length > MAX) {
            push(cur); cur = '';
            let rest = p;
            while (rest.length > MAX) {
                let cut = rest.lastIndexOf(',', MAX);
                if (cut < 60) cut = rest.lastIndexOf(' ', MAX);
                if (cut < 20) cut = MAX;
                push(rest.slice(0, cut + 1));
                rest = rest.slice(cut + 1);
            }
            cur = rest;
        } else if ((cur + p).length > MAX) {
            push(cur); cur = p;
        } else {
            cur += p;
        }
    });
    push(cur);
    return chunks;
}

function _speakNext(session) {
    if (session !== ttsSession) return;
    if (!ttsQueue.length) {
        ttsSpeaking = false; ttsCurrentChunk = ''; utterance = null;
        const _fin = ttsOnFinish; ttsOnFinish = null;
        _syncStripTts();
        if (typeof _fin === 'function') { try { _fin(); } catch (e) {} }
        return;
    }

    // Queue chunks can hold several sentences. Speak one sentence at a time so the pause
    // after each full stop / question mark actually happens; the rest go back to the queue front.
    let chunk = ttsQueue.shift();
    const parts = chunk.match(/.+?(?:[.!?\u2026]+\u00b6?(?=\s|$)|$)/g);
    if (parts && parts.length > 1) {
        const sentences = parts.map(function (x) { return x.trim(); }).filter(Boolean);
        if (sentences.length > 1) {
            chunk = sentences.shift();
            ttsQueue = sentences.concat(ttsQueue);
        }
    }
    // \u00b6 = paragraph/heading boundary marker from humanizeLaTeX: remember it, never speak it
    const paraBreak = chunk.indexOf('\u00b6') !== -1;
    chunk = chunk.replace(/\u00b6/g, '').trim();
    if (!chunk) { _speakNext(session); return; }
    ttsCurrentChunk = chunk;

    const u = new SpeechSynthesisUtterance(chunk);
    const v = ttsPickVoice();
    if (v) { u.voice = v; u.lang = v.lang; } else { u.lang = 'en-GB'; }

    // --- AUTO-ADJUSTING RHYTHM & TONE ---
    let rateMultiplier = 1.0;
    let pitchMultiplier = 1.0;

    // 1. Math-heavy? Only real operators / spoken-math words count, never plain numbers, hyphens or "and/or".
    const isMath = /\d\s*[=+*^\u00d7\u00f7]\s*[\d(A-Za-z]|[A-Za-z)]\s*=\s*[\d(A-Za-z-]|\d\s+-\s+\d|\d\/\d|\b(squared|cubed|square root|to the power of|the integral of|the sum of)\b|\bsub [A-Za-z0-9]\b|\\(frac|sqrt|times|div)/.test(chunk);
    if (isMath) {
        rateMultiplier = 0.8;    // 20% slower
        pitchMultiplier = 0.95;  // slightly deeper
    }

    // 2. Question (ends in ?)
    if (/\?\s*$/.test(chunk)) {
        rateMultiplier *= 0.95;
        pitchMultiplier = 1.05;
    }

    // 3. ALL-CAPS emphasis
    if (/\b[A-Z]{4,}\b/.test(chunk)) {
        pitchMultiplier = 1.1;
        rateMultiplier *= 0.9;
    }

    u.rate = Math.min(10, Math.max(0.1, ttsRate * rateMultiplier));
    u.pitch = pitchMultiplier;

    // --- NATURAL PAUSING (one advance per utterance, even if both onend and onerror fire) ---
    let advanced = false;
    function advance(pauseTime) {
        if (advanced) return;
        advanced = true;
        ttsCurrentChunk = '';   // finished: pausing during the gap must not replay this chunk
        if (!ttsQueue.length) { _speakNext(session); return; }   // nothing left: finish straight away
        // faster reading = shorter pauses; and the voice's start-up delay already counts as part of the pause
        const wait = Math.max(0, Math.round(pauseTime / Math.max(0.75, ttsRate) - ttsStartLatency));
        setTimeout(function () { _speakNext(session); }, wait);
    }

    u.onend = function () {
        if (session !== ttsSession) return;
        const lastChar = chunk.trim().slice(-1);
        let pauseTime = TTS_PAUSE.none;
        if (isMath) {
            pauseTime = TTS_PAUSE.math;      // let the maths sink in
        } else if (/[.!?\u2026]/.test(lastChar)) {
            pauseTime = TTS_PAUSE.sentence;  // full-stop breathing room
        } else if (/[,;:]/.test(lastChar)) {
            pauseTime = TTS_PAUSE.clause;    // quick breath
        }
        if (/^Page \d+\.?$/.test(chunk)) pauseTime = TTS_PAUSE.label;   // the "Page 9." announcement: straight into the text
        else if (paraBreak) pauseTime = Math.max(pauseTime, TTS_PAUSE.para);   // heading -> body, paragraph -> paragraph
        advance(pauseTime);
    };
    u.onerror = function (e) {
        if (e && (e.error === 'canceled' || e.error === 'interrupted')) return;
        if (session !== ttsSession) return;
        advance(100);
    };

    utterance = u;
    ttsSpeaking = true;
    _syncStripTts();
    // How long does this voice take to start talking? (online voices can take most of a second)
    const _t0 = Date.now();
    u.onstart = function () {
        const lat = Math.min(900, Date.now() - _t0);
        ttsStartLatency = ttsStartLatency ? (0.6 * ttsStartLatency + 0.4 * lat) : lat;
    };
    try { window.speechSynthesis.speak(u); } catch (e) { ttsSpeaking = false; _syncStripTts(); }
}

function stopReading() {
    ttsSession++;
    ttsQueue = [];
    ttsCurrentChunk = '';
    ttsSpeaking = false;
    ttsPaused = false;
    utterance = null;
    ttsOnFinish = null;
    if (ttsSupported) { try { window.speechSynthesis.cancel(); } catch (e) {} }
    _syncStripTts();
    if (typeof _docReaderOnStop === 'function') _docReaderOnStop();
}

/** Speak text. opts.force = speak even if the reader is switched off (explicit Replay / Test taps). */
function readText(text, opts) {
    opts = opts || {};
    if (!ttsSupported) return;
    if (!ttsEnabled && !opts.force) return;
    const clean = humanizeLaTeX(text);
    if (!clean) return;
    stopReading();
    ttsLastText = clean;
    ttsQueue = splitForSpeech(clean);
    const session = ttsSession;
    // Small gap after cancel(): some Android builds drop speech started in the same tick.
    setTimeout(function () { _speakNext(session); }, 60);
}

/** Pause/resume that works on every browser (Android's native pause() is unreliable): stop, remember, continue later. */
function toggleReadPause() {
    if (!ttsSupported) return;
    if (ttsPaused) {
        ttsPaused = false;
        const resume = ttsQueue.slice();
        ttsSession++;
        ttsQueue = resume;
        const session = ttsSession;
        _syncStripTts();
        _speakNext(session);
        return;
    }
    if (ttsSpeaking) {
        const remaining = [ttsCurrentChunk].concat(ttsQueue).filter(Boolean);
        ttsSession++;
        try { window.speechSynthesis.cancel(); } catch (e) {}
        ttsQueue = remaining;
        ttsSpeaking = false;
        ttsPaused = true;
        _syncStripTts();
        return;
    }
    replayReading();
}

function updateTtsButtonText() {
    const ttsButton = document.getElementById('tts-toggle-button');
    if (ttsButton) ttsButton.textContent = ttsEnabled ? '🔊 Turn Reader Off' : '🔇 Turn Reader On';
}

function toggleTTS() {
    if (!ttsSupported) {
        showAppNotification("🔇 This browser can't read aloud. Try Chrome or Safari.", "warning", 3500);
        return;
    }
    ttsEnabled = !ttsEnabled;
    localStorage.setItem("ttsEnabled", ttsEnabled);
    stopReading();
    updateTtsButtonText();
    showAppNotification(ttsEnabled ? "🔊 Reader is now ON." : "🔇 Reader is now OFF.");
    logAnalyticsEvent('tts_toggle', ttsEnabled ? 'ON' : 'OFF');
    // Speaking right after the tap also unlocks audio on iPhones.
    if (ttsEnabled) readText('Reader is on.', { force: true });
}

/** The text for whatever is on screen right now (question, essay step or flashcard). '' if nothing. */
function buildCurrentReadText() {
    let textToRead = "";
    if ((currentQuizType === 'mcq' || currentQuizType === 'shortAnswer') && currentQuizData && currentQuizData[currentQuestionIndex]) {
        const qData = currentQuizData[currentQuestionIndex];
        textToRead += "Question " + (currentQuestionIndex + 1) + ". " + humanizeLaTeX(qData.q) + ". ";
        if (qData.options) {
            textToRead += "Here are the options. ";
            qData.options.forEach((opt, i) => {
                // "Option A: text." keeps the letter attached to its answer and ends every option on a full stop (500ms gap)
                textToRead += "Option " + String.fromCharCode(65 + i) + ": " + humanizeLaTeX(opt) + ". ";
            });
        }
    } else if (currentQuizType === 'essay' && currentEssay && currentEssay.steps && currentEssay.steps[currentStepIndex]) {
        const step = currentEssay.steps[currentStepIndex];
        textToRead += "Step " + (currentStepIndex + 1) + ". " + humanizeLaTeX(step.q) + ". ";
        (step.options || []).forEach((opt, i) => {
            textToRead += "Option " + String.fromCharCode(65 + i) + ": " + humanizeLaTeX(opt) + ". ";
        });
    } else if (currentQuizType === 'flashcard' && currentFlashcards && currentFlashcards[currentCardIndex]) {
        const card = currentFlashcards[currentCardIndex];
        textToRead = isCardFront ? "Front: " + humanizeLaTeX(card.front) : "Back: " + humanizeLaTeX(card.back);
    }
    return textToRead;
}

function readCurrentQuestion() {
    if (!ttsEnabled) return;
    const t = buildCurrentReadText();
    if (t) readText(t);
}

function readFlashcard() {
    if (!ttsEnabled) return;
    const card = currentFlashcards[currentCardIndex];
    if (!card) return;
    readText(isCardFront ? "Front: " + humanizeLaTeX(card.front) : "Back: " + humanizeLaTeX(card.back));
}

/** 🔁 Replay: re-reads the current question/card, even when the reader is switched off. */
function replayReading() {
    if (!ttsSupported) {
        showAppNotification("🔇 This browser can't read aloud. Try Chrome or Safari.", "warning", 3500);
        return;
    }
    const t = buildCurrentReadText() || ttsLastText;
    if (!t) { showAppNotification('Nothing to read yet. Open a question first.', 'info', 2200); return; }
    readText(t, { force: true });
}

// ---------- Reader settings (voice + speed) ----------
function _fillTtsVoiceList() {
    const sel = document.getElementById('tts-voice');
    if (!sel) return;
    sel.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = ''; auto.textContent = 'Automatic (best English voice)';
    sel.appendChild(auto);
    const norm = v => String(v.lang || '').replace('_', '-');
    const english = ttsVoices.filter(v => /^en/i.test(norm(v)));
    (english.length ? english : ttsVoices).forEach(v => {
        const o = document.createElement('option');
        o.value = v.voiceURI;
        o.textContent = v.name + ' (' + norm(v) + ')';
        sel.appendChild(o);
    });
    sel.value = ttsVoiceURI && Array.prototype.some.call(sel.options, o => o.value === ttsVoiceURI) ? ttsVoiceURI : '';
}

function _syncTtsSettings() {
    const r = document.getElementById('tts-rate');
    if (r) r.value = ttsRate;
    const l = document.getElementById('tts-rate-label');
    if (l) l.textContent = ttsRate.toFixed(1).replace(/\.0$/, '') + '×';
    const on = document.getElementById('tts-on');
    if (on) on.checked = !!ttsEnabled;
}

function openTtsSettings() {
    if (!ttsSupported) {
        showAppNotification("🔇 This browser can't read aloud. Try Chrome or Safari.", "warning", 3500);
        return;
    }
    _loadVoices();
    _fillTtsVoiceList();
    _syncTtsSettings();
    openOverlay(document.getElementById('tts-modal'));
}

function closeTtsSettings() {
    closeOverlay(document.getElementById('tts-modal'));
    stopReading();
}

function setTtsRate(v) {
    const n = parseFloat(v);
    if (!isFinite(n)) return;
    ttsRate = Math.min(2, Math.max(0.5, n));
    localStorage.setItem('kaeri_tts_rate', String(ttsRate));
    _syncTtsSettings();
}

function setTtsVoice(uri) {
    ttsVoiceURI = uri || '';
    localStorage.setItem('kaeri_tts_voice', ttsVoiceURI);
}

function testTtsVoice() {
    readText('Hello! This is how the reader will sound while you study.', { force: true });
}

// Never keep talking after the student leaves the tab or page.
document.addEventListener('visibilitychange', function () { if (document.hidden) stopReading(); });
window.addEventListener('pagehide', function () { stopReading(); });


// ============================================================
// === 12. GLOBAL EVENT HANDLERS & STUDENT BOARD ===
// === v1.1 PATCH: + beforeunload guard; keyboard "next" prefers shell bar ===
// === v1.2 PATCH: + call hideUnavailableTerms() at boot ===
// ============================================================

function renderStudentBoard() {
    const board = document.getElementById('student-board');
    const annContainer = document.getElementById('board-announcements');
    const motContainer = document.getElementById('board-motivation');
    
    if (!board || !annContainer || !motContainer) return;

    const today = new Date();
    let validAnnouncements = (typeof announcements !== 'undefined' ? announcements : []).filter(item => {
        return item.active && (!item.expiry || new Date(item.expiry) >= today);
    });
    let validMotivation = typeof motivation !== 'undefined' ? motivation : [];

    const hasNews = validAnnouncements.length > 0;
    const hasQuote = validMotivation.length > 0;

    if (!hasNews && !hasQuote) {
        board.style.display = 'none';
        return;
    }

    board.style.display = 'grid';
    board.classList.remove('layout-full-width');

    if (hasNews) {
        const item = validAnnouncements[0];
        annContainer.style.display = 'flex';
        annContainer.className = `board-section type-${item.type || 'info'}`;
        
        let icon = '📢';
        if (item.type === 'warning') icon = '⚠️';
        if (item.type === 'critical') icon = '🔴';
        if (item.type === 'success') icon = '🎉';

        annContainer.innerHTML = `
            <div class="board-announcement-title">
                <span>${icon}</span> ${item.title}
            </div>
            <div class="board-announcement-body">${parseKaeriMarkdown(item.body)}</div>
        `;
    } else {
        annContainer.style.display = 'none';
    }

    if (hasQuote) {
        const randomQuote = validMotivation[Math.floor(Math.random() * validMotivation.length)];
        motContainer.style.display = 'flex';
        motContainer.className = 'board-section board-motivation-box';
        motContainer.innerHTML = `
            <div class="quote-wrapper">
                <span class="quote-icon">💡</span>
                <span class="quote-content">"${randomQuote}"</span>
            </div>
        `;
    } else {
        motContainer.style.display = 'none';
    }

    if ((hasNews && !hasQuote) || (!hasNews && hasQuote)) {
        board.classList.add('layout-full-width');
    }
}

// ── KEYBOARD SHORTCUTS ──────────────────────────────────────
//  Global        U ............ unlock (free users)      Esc ........ close modal, else back one screen
//  MCQ / Essay   1-4 / A-D .... pick option              ↑ ↓ ← → .... move selection
//                Enter ........ submit, then Next        Space / N .. Next
//  Short answer  Enter ........ submit (Shift+Enter = new line)
//  Pickers       1-9 .......... open the Nth button in a topic list
//                A / N ........ All / None  (MCQ pickers only)
//                Enter ........ Continue / Start  (MCQ pickers only)
//                Backspace / B  Back one level  (Flashcard pickers)
//  Flashcards    Mode screen: 1 = Standard, 2 = SRS
//                Session: Space / Enter = flip, ← → (standard), 1-4 rate (SRS, answer shown)
function _isTypingTarget(t) {
    if (!t || !t.tagName) return false;
    const tag = t.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable) return true;
    if (tag === 'INPUT') {
        const type = (t.getAttribute('type') || 'text').toLowerCase();
        return !['radio', 'checkbox', 'button', 'submit', 'reset'].includes(type);
    }
    return false;
}

// Click the active "Next" button (shell action bar first, then the result area)
function _clickNextButton() {
    const shellBtns = document.querySelectorAll(".shell-actions button");
    const nextBtn = shellBtns.length
        ? shellBtns[shellBtns.length - 1]
        : document.querySelector("#result button");
    if (nextBtn) nextBtn.click();
}

// Is any modal / overlay currently open? (Escape should close it, not navigate)
function _anyModalOpen() {
    const pay   = document.getElementById('payment-modal');
    const print = document.getElementById('print-preview-modal');
    const doc   = document.getElementById('smart-doc-viewer');
    return !!(
        (pay   && pay.classList.contains('show'))   ||
        (print && print.classList.contains('show')) ||
        (doc   && doc.style.display && doc.style.display !== 'none') ||
        document.querySelector('.r-modal.show')     ||
        (typeof overlayStack !== 'undefined' && overlayStack.length > 0)
    );
}

// Escape = one step back on the current screen (exitQuiz still confirms mid-quiz)
function _handleEscapeBack(e) {
    if (!currentQuizType) return;
    const qf = document.getElementById('quiz-form');
    if (!qf || !qf.childNodes.length) return;          // nothing on screen → nothing to leave

    switch (currentQuizType) {
        case 'mcq': case 'shortAnswer': case 'essay':
        case 'mcqEntry': case 'mcqMenu': case 'essayMenu': case 'dashboard': case 'documents': case 'videos': case 'offline':
            e.preventDefault(); exitQuiz(); return;
        case 'mcqDemoUnit':
            e.preventDefault(); exitQuiz(); return;
        case 'mcqDemoSub':
            e.preventDefault();
            if (Object.keys(buildMcqTopicIndex(currentMcqData)).length > 1) renderDemoUnitPicker();
            else exitQuiz();
            return;
        case 'mcqSubMenu': case 'mcqSetup':
            e.preventDefault(); mcqSubBack(); return;
        case 'flashcard': {
            e.preventDefault();
            if (qf.querySelector('.flashcard') || qf.querySelector('.back-to-topics-button')) { exitQuiz(); return; }
            const back = qf.querySelector('.back-button');   // mode screen (Cancel) or "All topics"
            if (back) back.click(); else exitQuiz();         // top-level picker → leave
            return;
        }
    }
}

document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;   // never hijack browser shortcuts

    const typing = _isTypingTarget(e.target);

    if (e.key === "Escape") {
        const maxed = document.querySelector('.kv-wrap.kv-max');
        if (maxed) { const fb = maxed.querySelector('[data-k="fs"]'); if (fb) fb.click(); return; }
        const modalWasOpen = _anyModalOpen();
        closePaymentModal();
        closePrintPreview();
        closeDocViewer();
        if (!modalWasOpen) _handleEscapeBack(e);
        return;
    }

    // Short answer: Enter submits even from inside the textarea; once answered, Enter moves on
    if (currentQuizType === "shortAnswer" && e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (e.repeat) return;
        if (isSubmissionLocked) {
            if (!document.getElementById('final-anchor')) _clickNextButton();
        } else {
            checkShortAnswer();
        }
        return;
    }

    // Enter submits the modal inputs that have a submit button next to them
    if (e.key === "Enter" && !e.shiftKey && e.target && e.target.id) {
        const submitters = {
            'access-code-input': verifyCodeFromModal,
            'checkEmail':        checkHistory,
            'referral-email':    submitAmbassadorReferral
        };
        const fn = submitters[e.target.id];
        if (fn) { e.preventDefault(); if (!e.repeat) fn(); return; }
    }

    // Everything below must not fire while the student is typing in a field
    if (typing) return;

    if ((e.key === 'u' || e.key === 'U') && currentCourse && !hasFullAccess) {
        e.preventDefault();
        openPaymentModal();
        return;
    }

    if (!currentQuizType) return;

    // --- SHORT ANSWER (after submit): Space / N → Next, like MCQ ---
    if (currentQuizType === "shortAnswer") {
        if (isSubmissionLocked && (e.key === " " || e.key === "n" || e.key === "N")
            && !document.getElementById('final-anchor')) {
            e.preventDefault();
            if (!e.repeat) _clickNextButton();
        }
        return;
    }

    // --- MCQ / ESSAY ---
    if (currentQuizType === "mcq" || currentQuizType === "essay") {
        const options = document.querySelectorAll('input[type="radio"]:not(:disabled)');   // locked after submit
        const selected = document.querySelector('input[type="radio"]:not(:disabled):checked');
        let index = Array.from(options).indexOf(selected);

        const goNext = _clickNextButton;

        switch (e.key) {
            case "ArrowDown": case "ArrowRight":
                if (options.length) { e.preventDefault(); index = (index + 1) % options.length; options[index].checked = true; } break;
            case "ArrowUp": case "ArrowLeft":
                if (options.length) { e.preventDefault(); index = (index - 1 + options.length) % options.length; options[index].checked = true; } break;
            case "1": case "a": case "A": if (options[0]) options[0].checked = true; break;
            case "2": case "b": case "B": if (options[1]) options[1].checked = true; break;
            case "3": case "c": case "C": if (options[2]) options[2].checked = true; break;
            case "4": case "d": case "D": if (options[3]) options[3].checked = true; break;
            case "Enter":
                e.preventDefault();
                if (options.length) {                       // question still open → submit
                    if (currentQuizType === "mcq") checkMcqAnswer();
                    if (currentQuizType === "essay") checkEssayStep();
                } else {                                    // already answered → Next
                    goNext();
                }
                break;
            case " ": case "n": case "N":
                e.preventDefault();
                goNext();
                break;
        }
        return;
    }

    // --- FLASHCARDS (session, mode screen, pickers) ---
    if (currentQuizType === "flashcard") {
        const inSession = !!document.querySelector('#quiz-form .flashcard');
        if (inSession) {
            if (e.key === " " || e.key === "Enter") {
                e.preventDefault();                                   // stop scrolling / button double-fire
                if (isCardFront) flipCard();
                else if (currentFlashcardMode === 'linear') flipCard(); // flip back in linear
            }
            if (currentFlashcardMode === 'linear') {
                if (e.key === "ArrowLeft") prevFlashcard();
                if (e.key === "ArrowRight") nextFlashcard();
            } else if (!isCardFront) {
                if (e.key === "1") rateCard(0);
                if (e.key === "2") rateCard(3);
                if (e.key === "3") rateCard(4);
                if (e.key === "4") rateCard(5);
            }
            return;
        }
        // Pickers and mode screen: Backspace / B → one level back (Cancel / All topics)
        if (e.key === "Backspace" || e.key === "b" || e.key === "B") {
            const backBtn = document.querySelector('#quiz-form .back-button');
            if (backBtn) { e.preventDefault(); if (!e.repeat) backBtn.click(); }
            return;
        }
        // Mode-selection screen: 1 = Standard, 2 = SRS
        const modeBtns = document.querySelectorAll('#quiz-form button[onclick^="startFlashcards("]');
        if (modeBtns.length) {
            if (e.repeat) return;
            if (e.key === "1" && modeBtns[0]) modeBtns[0].click();
            if (e.key === "2" && modeBtns[1]) modeBtns[1].click();
            return;
        }
    }

    // --- MCQ DEMO / PAID SCREENS ---------------------------------
    // 1-9 pick/toggle the Nth row · A = all · N = none · Enter = continue/start
    if (currentQuizType === "mcqDemoUnit" || currentQuizType === "mcqDemoSub"
        || currentQuizType === "mcqMenu"  || currentQuizType === "mcqSubMenu"
        || currentQuizType === "mcqSetup") {
        if (e.repeat) return;
        const rowSel = {
            mcqDemoUnit: '.demo-mcq-unit-row',
            mcqDemoSub:  '.demo-mcq-sub-row',
            mcqMenu:     '.mcq-unit-row',
            mcqSubMenu:  '.mcq-sub-row'
        }[currentQuizType];

        if (rowSel && /^[1-9]$/.test(e.key)) {
            const row = document.querySelectorAll(rowSel)[parseInt(e.key, 10) - 1];
            if (row) {
                e.preventDefault();
                const cb = row.querySelector('input[type=checkbox]');
                if (cb) cb.click(); else row.click();
            }
            return;
        }
        const k = e.key.toLowerCase();
        if (currentQuizType === "mcqDemoSub") {
            if (k === 'a') { e.preventDefault(); demoSelectAllSubs(true);  return; }
            if (k === 'n') { e.preventDefault(); demoSelectAllSubs(false); return; }
            if (e.key === "Enter") {
                const btn = document.getElementById('demo-mcq-start');
                if (btn && !btn.disabled) { e.preventDefault(); startDemoSubTopicMcq(); }
                return;
            }
        } else if (currentQuizType === "mcqMenu") {
            if (k === 'a') { e.preventDefault(); mcqMenuSelectAllUnits(true);  return; }
            if (k === 'n') { e.preventDefault(); mcqMenuSelectAllUnits(false); return; }
            if (e.key === "Enter") { e.preventDefault(); mcqMenuContinue(); return; }
        } else if (currentQuizType === "mcqSubMenu") {
            const unit = mcqSetupState.orderedUnits[mcqSetupState.subScreenIndex];
            if (k === 'a') { e.preventDefault(); mcqSubSelectAll(unit, true);  return; }
            if (k === 'n') { e.preventDefault(); mcqSubSelectAll(unit, false); return; }
            if (e.key === "Enter") { e.preventDefault(); mcqSubContinue(); return; }
        } else if (currentQuizType === "mcqSetup") {
            if (e.key === "Enter") { e.preventDefault(); startSelectedMcq(); return; }
        }
        return;
    }

    // --- TOPIC / ESSAY PICKERS: 1-9 opens the Nth entry ---
    if (/^[1-9]$/.test(e.key) && !e.repeat) {   // held key must not chain Parent → Subtopic → start
        const pickerBtns = document.querySelectorAll('#quiz-form .flashcard-topic-buttons > button');
        const btn = pickerBtns[parseInt(e.key, 10) - 1];
        if (btn) btn.click();
    }
});

// Guard against accidental refresh while a quiz is in progress.
// Scoped to MCQ / SA / Essay (flashcards don't hold unsaved progress).
window.addEventListener('beforeunload', function (e) {
    let active = false;
    if (currentQuizType === 'mcq' || currentQuizType === 'shortAnswer') {
        active = currentQuizData.length > 0
              && currentQuestionIndex < currentQuizData.length;
    } else if (currentQuizType === 'essay') {
        // Essay advances via currentStepIndex; the final score screen carries #final-anchor.
        active = !!currentEssay && !document.getElementById('final-anchor');
    }
    if (active) {
        e.preventDefault();
        e.returnValue = '';
    }
});

document.addEventListener('DOMContentLoaded', function() {
    // Disable term buttons whose dataset file isn't yet in the manifest.
    hideUnavailableTerms();

    const closeBtn = document.querySelector('.close-print-preview');
    if(closeBtn) closeBtn.addEventListener('click', closePrintPreview);
    
    const modal = document.getElementById('print-preview-modal');
    if(modal) modal.addEventListener('click', function(e) {
        if (e.target === this) closePrintPreview();
    });
    
    const paymentModal = document.getElementById('payment-modal');
    if(paymentModal) paymentModal.addEventListener('click', function(e) {
        if (e.target === this) closePaymentModal();
    });
    
    setTimeout(renderStudentBoard, 100);

    // ============================================================
    // --- NEW: PAYMENT FORM EVENT BINDINGS & GLOBAL EXPORTS ---
    // ============================================================

    // 1. Bind Submit button
    const payBtn = document.getElementById('paySubmitBtn');
    if (payBtn) payBtn.addEventListener('click', handleSubmit);

    // 2. Bind File input change
    const fileInput = document.getElementById('fileInput');
    if (fileInput) fileInput.addEventListener('change', function() { handleFile(this); });

    // 3. Bind Course & Term dropdowns
    const courseSelect = document.getElementById('courseSelect');
    const termSelect = document.getElementById('termSelect');
    if (courseSelect) courseSelect.addEventListener('change', updateTerms);
    if (termSelect) termSelect.addEventListener('change', updatePrice);

    // 4. Expose new functions globally so inline onclick attributes work
    window.switchPayTab = switchPayTab;
    window.checkHistory = checkHistory;
    window.copyCode = copyCode;
    window.handleSubmit = handleSubmit;
    window.handleFile = handleFile;
    window.loadCourses = loadCourses;
    window.showAlert = showAlert;
    window.openPaymentModal = openPaymentModal;
    window.closePaymentModal = closePaymentModal;
    window.lipilaCourseChanged = lipilaCourseChanged;
    window.lipilaTermChanged = lipilaTermChanged;

    // 5. CRITICAL: Expose the existing verifyCodeFromModal() so the "Activate Code" button works
    window.verifyCodeFromModal = verifyCodeFromModal;
});

// ============================================================
// === 13. ADDITIONAL CSS FOR PROFESSIONAL VIEWER & SKELETON ===
// ============================================================
(function addStyles() {
    const style = document.createElement('style');
    style.innerHTML = `
        .viewer-loader {
            position: absolute;
            top: 50px; /* below header */
            left: 0;
            width: 100%;
            height: calc(100% - 100px); /* accounting for header + footer */
            background: #1a1a2e;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            z-index: 10;
        }

        .viewer-skeleton-box {
            width: 80%;
            height: 60%;
            background: linear-gradient(90deg, #2b3a55 25%, #3e506e 50%, #2b3a55 75%);
            background-size: 200% 100%;
            animation: shimmer 1.5s infinite;
            border-radius: 8px;
        }

        @keyframes shimmer {
            0% { background-position: 200% 0; }
            100% { background-position: -200% 0; }
        }

        .skeleton {
            height: 180px;
            background: linear-gradient(90deg, #2b3a55 25%, #3e506e 50%, #2b3a55 75%);
            background-size: 200% 100%;
            animation: shimmer 1.5s infinite;
            border-radius: 10px;
        }

        /* ── Print modal preview item styles ── */
        .print-item {
            margin-bottom: 14px;
            padding: 12px 14px;
            border: 1px solid #dde3ea;
            border-left: 5px solid #1a73e8;
            border-radius: 5px;
            background: #ffffff;
            page-break-inside: avoid;
        }
        .print-item.essay  { border-left-color: #e67e00; }
        .print-item.sa     { border-left-color: #b5830f; }
        .print-item.flash  { border-left-color: #6f42c1; }
        .item-label {
            font-size: 0.72em; font-weight: 700;
            text-transform: uppercase; letter-spacing: 0.8px;
            color: #1a73e8; margin-bottom: 5px;
        }
        .print-item.essay .item-label { color: #e67e00; }
        .print-item.sa    .item-label { color: #b5830f; }
        .print-item.flash .item-label { color: #6f42c1; }
        .item-q   { font-size: 0.95em; color: #1a1a1a; line-height: 1.5; margin-bottom: 6px; }
        .item-ans { font-size: 0.9em; color: #145a32; background: #eafaf1; padding: 5px 8px; border-radius: 3px; margin-bottom: 5px; font-weight: 600; }
        .item-exp { font-size: 0.87em; color: #444; background: #f7f8fa; padding: 5px 8px; border-radius: 3px; line-height: 1.45; }

        /* ── Fallback: hide app UI if user presses Ctrl+P directly ── */
        @media print {
            body > *:not(#printable-summary) { display: none !important; }
            #printable-summary { display: block !important; }
        }
    `;
    document.head.appendChild(style);
})();

// ============================================================
// === REORGANISATION LAYER (navigation, quiz strip, referral) ===
// === v1.1 PATCH: + URL routing + deep-link restore + backToMenu wrapper ===
// ============================================================

// ---------- URL routing (course + term in query string) ----------
// Sets up deep-linking: ?course=CS110&term=T1 restores the course on load,
// and the browser back button works without needing a UI back handler.
let _suppressNextNavigate = false;

function buildURL(route) {
    const p = new URLSearchParams();
    if (route.course) p.set('course', route.course);
    if (route.term)   p.set('term', route.term);
    const qs = p.toString();
    return qs ? location.pathname + '?' + qs : location.pathname;
}

function parseURL() {
    const p = new URLSearchParams(location.search);
    return {
        course: p.get('course'),
        term:   p.get('term')
    };
}

function navigate(route, opts) {
    opts = opts || {};
    if (_suppressNextNavigate) { _suppressNextNavigate = false; return; }
    const next = Object.assign({}, route);
    try {
        if (opts.replace) history.replaceState(next, '', buildURL(next));
        else             history.pushState(next, '', buildURL(next));
    } catch (e) {}
}

function applyRoute(route) {
    const qf = document.getElementById('quiz-form');
    if (currentCourse && currentTerm && document.body.classList.contains('view-course') && qf && qf.innerHTML.trim()) {
        try { history.pushState({ course: currentCourse, term: currentTerm }, '', buildURL({ course: currentCourse, term: currentTerm })); } catch (e) {}
        const exit = document.getElementById('exit-modal');
        if (document.querySelector('#delete-modal.show')) closeDeleteModal(false);
        else if (typeof overlayStack !== 'undefined' && overlayStack.length > 0) closeOverlay(overlayStack[overlayStack.length - 1].el);
        else if (_docViewerOpen()) closeDocViewer();
        else if (exit && exit.classList.contains('show')) closeExitModal();
        else exitQuiz();
        return;
    }
    // Topmost overlay absorbs Escape/Back first.
    if (typeof overlayStack !== 'undefined' && overlayStack.length > 0) {
        closeOverlay(overlayStack[overlayStack.length - 1].el);
        return;
    }

    if (!route.course || !route.term) {
        if (getViewedScope().course || currentCourse) { _suppressNextNavigate = true; backToMenu(); }
        return;
    }

    const key = (route.course + '_' + route.term).toUpperCase();
    const viewed = getViewedScope();
    const viewedKey = (viewed.course && viewed.term) ? viewed.course + '_' + viewed.term : '';
    if (key !== viewedKey) {
        _suppressNextNavigate = true;
        loadCourse(route.course, route.term);
    }
}

window.addEventListener('popstate', function (e) {
    const route = e.state || parseURL();
    applyRoute(route);
});

// Wrap backToMenu so every exit clears the MCQ wizard state.
// (loadCourse already suppresses an extra history push via _suppressNextNavigate.)
(function () {
    const orig = window.backToMenu;
    if (typeof orig !== 'function') return;
    window.backToMenu = function () {
        try { resetMcqWizardState(); } catch (e) {}
        const out = orig.apply(this, arguments);
        try { navigate({}); } catch (e) {}
        return out;
    };
})();

// ---------- Welcome <-> Courses ----------
function _reducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function collapseAllTerms() {
    document.querySelectorAll('.term-buttons').forEach(s => {
        s.style.display = 'none';
        if (s.previousElementSibling) s.previousElementSibling.classList.remove('active');
    });
}

function _swapViews(outEl, inEl, instant) {
    if (!outEl || !inEl) return;
    outEl.style.transition = '';
    inEl.style.transition = '';
    if (instant || _reducedMotion()) {
        outEl.style.display = 'none';
        inEl.style.display = 'block';
        outEl.style.opacity = '';
        inEl.style.opacity = '';
    } else {
        outEl.style.transition = 'opacity 0.25s ease';
        outEl.style.opacity = '0';
        setTimeout(() => {
            outEl.style.display = 'none';
            outEl.style.opacity = '';
            inEl.style.opacity = '0';
            inEl.style.display = inEl.dataset.display || 'block';
            inEl.style.transition = 'opacity 0.35s ease';
            requestAnimationFrame(() => { inEl.style.opacity = '1'; });
        }, 250);
    }
    window.scrollTo(0, 0);
}

function showCourses(instant) {
    _swapViews(document.getElementById('welcome-view'), document.getElementById('courses-view'), instant);
}

function hideCourses() {
    collapseAllTerms();
    _swapViews(document.getElementById('courses-view'), document.getElementById('welcome-view'), false);
}

// ---------- Quiz strip ----------
let _stripState = { current: 0, total: 0 };

// Focus mode: whenever a mode screen is open (anything inside #quiz-form / #result),
// the course shell is hidden by CSS (body.in-mode) and the top strip is the navigation.
function _syncFocusMode() {
    const qf = document.getElementById('quiz-form');
    const rs = document.getElementById('result');
    const inCourse = !!document.body.getAttribute('data-course');
    const open = inCourse && ((qf && qf.childNodes.length > 0) || (rs && rs.childNodes.length > 0));
    const was = document.body.classList.contains('in-mode');
    document.body.classList.toggle('in-mode', !!open);
    document.body.classList.toggle('final-screen', !!open && !!document.getElementById('final-anchor'));
    if (!!open !== was) window.scrollTo(0, 0);
    // Setup / list / dashboard screens (no running quiz): strip shows the course + term
    if (open && !document.body.classList.contains('quiz-running')) {
        const c = document.getElementById('qs-count');
        const f = document.getElementById('qs-fill');
        const t = String(currentTerm || '').replace('T', '');
        if (c) c.textContent = `${currentCourse || ''} · Term ${t}`;
        if (f) f.style.width = '0%';
        _syncStripTts();
    }
}
(function () {
    const mo = new MutationObserver(_syncFocusMode);
    ['quiz-form', 'result'].forEach(id => {
        const el = document.getElementById(id);
        if (el) mo.observe(el, { childList: true });
    });
})();

function _syncStripTts() {
    const b = document.getElementById('qs-tts');
    if (b) b.textContent = ttsEnabled ? '🔊' : '🔇';
    const p = document.getElementById('qs-pause');
    if (p) p.textContent = ttsPaused ? '▶️' : '⏸';
    document.body.classList.toggle('tts-active', !!(ttsSpeaking || ttsPaused));
    const on = document.getElementById('tts-on');
    if (on) on.checked = !!ttsEnabled;
}

function _syncQuizStrip(current, total, percent) {
    _stripState = { current, total };
    const running = total > 0 && !!document.body.getAttribute('data-course');
    document.body.classList.toggle('quiz-running', running);
    if (!running) { _syncFocusMode(); return; }
    _syncFocusMode();
    const prefix = { mcq: 'Q', shortAnswer: 'S', essay: 'E', flashcard: 'C' }[currentQuizType] || 'Q';
    const c = document.getElementById('qs-count');
    const f = document.getElementById('qs-fill');
    if (c) c.textContent = `${prefix} ${current} / ${total}`;
    if (f) f.style.width = `${percent}%`;
    _syncStripTts();
}

function _leaveQuiz() {
    stopReading();
    document.getElementById('quiz-form').innerHTML = '';
    document.getElementById('result').innerHTML = '';
    updateProgress(0, 0);
    window.scrollTo(0, 0);
}

function exitQuiz() {
    const inProgress = _stripState.total > 0 && _stripState.current < _stripState.total && currentQuizType !== 'dashboard';
    if (inProgress) {
        const m = document.getElementById('exit-modal');
        if (m) { m.classList.add('show'); return; }
    }
    _goUp();
}
function closeExitModal() {
    const m = document.getElementById('exit-modal');
    if (m) m.classList.remove('show');
}
function confirmExitQuiz() {
    closeExitModal();
    _goUp();
}

// Keep the strip's TTS icon in sync with the existing reader toggle
(function () {
    const orig = window.updateTtsButtonText;
    if (typeof orig === 'function') {
        window.updateTtsButtonText = function () { orig.apply(this, arguments); _syncStripTts(); };
    }
})();

// Setup screens always start from "no quiz running" (hides the strip), then run the original
['renderQuiz', 'renderShortAnswers', 'renderEssaySimulation', 'renderFlashcardTopics', 'renderFlashcardSubtopics'].forEach(name => {
    const orig = window[name];
    if (typeof orig !== 'function') return;
    window[name] = function () { updateProgress(0, 0); const out = orig.apply(this, arguments); _focusScreen(); return out; };
});

// Soft ambassador pitch on completion screens
function _addSoftPitch() {
    const r = document.getElementById('result');
    const host = (r && r.children.length) ? r : document.getElementById('quiz-form');
    if (!host || host.querySelector('.soft-pitch')) return;
    const d = document.createElement('div');
    d.className = 'soft-pitch';
    d.innerHTML = `Enjoying the quiz? <a href="${AMBASSADOR_PORTAL_URL}" target="_blank" rel="noopener">🚀 Become an Ambassador →</a>`;
    host.appendChild(d);
}
['showFinalMcqScore', 'showFinalShortAnswerScore', 'showFinalEssayScore', 'showFlashcardCompletion'].forEach(name => {
    const orig = window[name];
    if (typeof orig !== 'function') return;
    window[name] = function () { const out = orig.apply(this, arguments); setTimeout(_addSoftPitch, 0); return out; };
});

// ---------- Progress dashboard: empty state ----------
(function () {
    const orig = window.renderProgressDashboard;
    if (typeof orig !== 'function') return;
    window.renderProgressDashboard = function () {
        const out = orig.apply(this, arguments);
        try {
            const d = _loadProgress();
            if (currentTermKey && (!d.sessions || d.sessions.length === 0)) {
                document.getElementById('quiz-form').innerHTML = `
                    <div class="empty-progress">
                        <div style="font-size:2.6rem;">📊</div>
                        <h3 style="margin:8px 0;">No Progress Yet</h3>
                        <p style="color:#a0a8b4; margin:0;">Finish a quiz or review some flashcards and your stats will show up here.</p>
                        <div class="ep-actions">
                            ${_modeAvailability().renderQuiz ? '<button type="button" onclick="renderQuiz()" style="background:#007bff;color:#fff;border:none;padding:12px 18px;border-radius:8px;">Start MCQ Quiz</button>' : ''}
                            ${_modeAvailability().renderFlashcardTopics ? '<button type="button" onclick="renderFlashcardTopics()" style="background:#6f42c1;color:#fff;border:none;padding:12px 18px;border-radius:8px;">Study Flashcards</button>' : ''}
                        </div>
                        <button type="button" onclick="exitQuiz()" class="back-button">⬅️ Back to Course</button>
                    </div>`;
            }
        } catch (e) { /* keep the original dashboard */ }
        return out;
    };
})();

// ============================================================
// === FOCUS SCROLLER (auto-scroll into focus) ===
// ============================================================
function _stripOffset() {
    const st = document.getElementById('quiz-strip');
    const h = st && st.offsetHeight ? st.offsetHeight : 44;
    return h + 8;
}
function _scrollBehavior() { return _reducedMotion() ? 'auto' : 'smooth'; }

// Put the top of `el` just under the top strip
function _scrollToTop(el) {
    if (!el) return;
    const y = el.getBoundingClientRect().top + window.pageYOffset - _stripOffset();
    window.scrollTo({ top: Math.max(0, y), behavior: _scrollBehavior() });
}

// Scroll the minimum needed so `el` (feedback + Next button) is on screen
function _ensureVisible(el) {
    if (!el || !el.childNodes.length) return;
    const top = _stripOffset(), vh = window.innerHeight, pad = 16;
    const r = el.getBoundingClientRect();
    let dy = 0;
    if (r.height > vh - top - pad) dy = r.top - top;            // taller than screen: start at its top
    else if (r.bottom > vh - pad) dy = r.bottom - (vh - pad);   // bring the Next/Finish button into view
    else if (r.top < top) dy = r.top - top;
    if (Math.abs(dy) > 2) window.scrollBy({ top: dy, behavior: _scrollBehavior() });
}

// New screen (setup, question, card, list): align it under the strip
function _focusScreen() {
    _syncFocusMode();
    const qf = document.getElementById('quiz-form');
    if (!qf || !qf.childNodes.length) return;
    mountScreen(qf);
    const delta = qf.getBoundingClientRect().top - _stripOffset();
    if (Math.abs(delta) > 6) _scrollToTop(qf);
}

// After answering: bring the verdict, explanation and Next button into focus
(function () {
    const rs = document.getElementById('result');
    if (!rs) return;
    new MutationObserver(() => {
        if (!rs.childNodes.length || document.getElementById('final-anchor')) return;
        requestAnimationFrame(() => _ensureVisible(rs));
        setTimeout(() => { if (rs.childNodes.length) _ensureVisible(rs); }, 350); // after KaTeX/images settle
    }).observe(rs, { childList: true });
})();

// Final screen: show only the score card, fixed, and scroll the score into focus
function _enterFinalScreen() {
    const qf = document.getElementById('quiz-form');
    const rs = document.getElementById('result');
    if (!qf) return;
    if (rs) rs.innerHTML = '';
    if (!document.getElementById('final-anchor')) {
        const a = document.createElement('span');
        a.id = 'final-anchor';
        a.setAttribute('aria-hidden', 'true');
        qf.insertBefore(a, qf.firstChild);
    }
    _syncFocusMode();
    const c = document.getElementById('qs-count');
    const f = document.getElementById('qs-fill');
    if (c) c.textContent = '🏁 Results';
    if (f) f.style.width = '100%';
    _scrollToTop(qf);
    setTimeout(() => { if (document.getElementById('final-anchor')) _scrollToTop(qf); }, 300);
}
['showFinalMcqScore', 'showFinalShortAnswerScore', 'showFinalEssayScore', 'showFlashcardCompletion'].forEach(name => {
    const orig = window[name];
    if (typeof orig !== 'function') return;
    window[name] = function () { const out = orig.apply(this, arguments); _enterFinalScreen(); return out; };
});

// Other screens that replace the content in place: align them too
['showFlashcardModeSelection', 'renderProgressDashboard'].forEach(name => {
    const orig = window[name];
    if (typeof orig !== 'function') return;
    window[name] = function () { const out = orig.apply(this, arguments); _focusScreen(); return out; };
});

// ---------- Reset modal ----------
function closeResetModal() {
    const m = document.getElementById('reset-modal');
    if (m) m.classList.remove('show');
}
function confirmResetProgress() {
    closeResetModal();
    try { localStorage.removeItem(_progressKey()); } catch (e) {}
    showAppNotification('\u{1F5D1}\uFE0F Progress reset.', 'info', 2000);
    setTimeout(renderProgressDashboard, 300);
}

// ---------- Draggable WhatsApp (position saved; double-click or long-press resets) ----------
function initDraggableWhatsApp() {
    const el = document.getElementById('draggable-wa');
    if (!el) return;
    const KEY = 'wa_position_v1';
    let dragging = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0, pressTimer = null, longPressed = false;

    const clamp = (x, y) => ({
        x: Math.min(Math.max(8, x), window.innerWidth - el.offsetWidth - 8),
        y: Math.min(Math.max(8, y), window.innerHeight - el.offsetHeight - 8)
    });
    const place = (x, y) => {
        const p = clamp(x, y);
        el.style.left = p.x + 'px'; el.style.top = p.y + 'px';
        el.style.right = 'auto'; el.style.bottom = 'auto';
    };
    const reset = () => {
        el.style.left = el.style.top = el.style.right = el.style.bottom = '';
        try { localStorage.removeItem(KEY); } catch (e) {}
    };

    try {
        const s = JSON.parse(localStorage.getItem(KEY) || 'null');
        if (s && isFinite(s.x) && isFinite(s.y)) place(s.x, s.y);
    } catch (e) {}
    window.addEventListener('resize', () => { if (el.style.left) place(parseFloat(el.style.left), parseFloat(el.style.top)); });

    el.addEventListener('pointerdown', e => {
        dragging = true; moved = false; longPressed = false;
        sx = e.clientX; sy = e.clientY;
        const r = el.getBoundingClientRect(); ox = r.left; oy = r.top;
        try { el.setPointerCapture(e.pointerId); } catch (_) {}
        pressTimer = setTimeout(() => {
            if (!moved) { longPressed = true; reset(); showAppNotification('WhatsApp button reset to default position.', 'info', 2000); }
        }, 700);
    });
    el.addEventListener('pointermove', e => {
        if (!dragging) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (!moved && Math.hypot(dx, dy) < 8) return;
        moved = true; clearTimeout(pressTimer);
        place(ox + dx, oy + dy);
    });
    el.addEventListener('pointerup', () => {
        if (!dragging) return;
        dragging = false; clearTimeout(pressTimer);
        if (moved) {
            const r = el.getBoundingClientRect();
            try { localStorage.setItem(KEY, JSON.stringify({ x: r.left, y: r.top })); } catch (e) {}
        }
    });
    el.addEventListener('pointercancel', () => { dragging = false; clearTimeout(pressTimer); });
    el.addEventListener('click', e => { if (moved || longPressed) { e.preventDefault(); moved = false; longPressed = false; } });
    el.addEventListener('dblclick', e => { e.preventDefault(); reset(); });
}

// ---------- Ambassador referral capture (?ref=) ----------
let _pendingRef = null;
const _REF_FLAG = 'kaeri_amb_tracked';

function _validRef(r) { return typeof r === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(r); }

function checkForReferral() {
    if (!AMBASSADOR_API_URL) return;
    const ref = new URLSearchParams(window.location.search).get('ref');
    if (!_validRef(ref)) return;
    try { if (localStorage.getItem(_REF_FLAG) === ref) return; } catch (e) {}
    _pendingRef = ref;
    const m = document.getElementById('referral-modal');
    if (m) m.classList.add('show');
}

function _closeReferral(markDone) {
    const m = document.getElementById('referral-modal');
    if (m) m.classList.remove('show');
    if (markDone && _pendingRef) { try { localStorage.setItem(_REF_FLAG, _pendingRef); } catch (e) {} }
}

function skipAmbassadorTracking() { _closeReferral(true); }

function submitAmbassadorReferral() {
    const input = document.getElementById('referral-email');
    const err = document.getElementById('referral-error');
    const btn = document.getElementById('referral-submit');
    const email = (input.value || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err.textContent = 'Please enter a valid email address.'; return; }
    err.textContent = '';
    btn.disabled = true; btn.textContent = 'Sending...';

    let fp = localStorage.getItem('device_fp');
    if (!fp) { fp = navigator.userAgent + '_' + Math.random().toString(36).substring(7); localStorage.setItem('device_fp', fp); }

    fetch(AMBASSADOR_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'logReferral', ref: _pendingRef, visitorEmail: email, ip: '', deviceFingerprint: fp })
    })
    .then(res => res.text())
    .then(t => {
        let data = null;
        try { data = JSON.parse(t); } catch (e) { throw new Error('bad-response'); }
        if (data && data.success === false) throw new Error(data.message || 'failed');
        _closeReferral(true);
        showAppNotification('✅ Thanks! Your friend has been credited.', 'success', 3000);
    })
    .catch(() => {
        err.textContent = 'Could not send right now. Check your connection and try again.';
    })
    .finally(() => { btn.disabled = false; btn.textContent = 'Continue'; });
}

// ---------- Boot ----------
document.addEventListener('DOMContentLoaded', function () {
    // Live prices/durations from PAY-AMB (non-blocking if offline)
    try {
        loadSystemConfig().catch(function (err) {
            console.warn('[config] live prices unavailable:', err && err.message);
            refreshPriceUI();
        });
        startConfigSync();
    } catch (e) {}
    try { _cleanupRetiredMcqSrs(); } catch (e) {}
    initDraggableWhatsApp();
    document.querySelectorAll('[data-amb-link]').forEach(a => { a.href = AMBASSADOR_PORTAL_URL; });
    checkForReferral();

    // Deep link: ?view=courses (unknown values fall back to Welcome)
    const view = new URLSearchParams(window.location.search).get('view');
    if (view === 'courses') showCourses(true);

    // Deep link: ?course=X&term=Y restores the course directly
    const initialRoute = parseURL();
    if (initialRoute.course && initialRoute.term) {
        setTimeout(function () {
            const key = initialRoute.course + '_' + initialRoute.term;
            _suppressNextNavigate = true; // URL already reflects the route
            loadCourse(initialRoute.course, initialRoute.term);
        }, 200);
    }

    // Escape / backdrop close for the custom modals
    function _closeCustomModal(m) {
        if (m.id === 'reset-modal') closeResetModal();
        else if (m.id === 'exit-modal') closeExitModal();
        else if (m.id === 'referral-modal') skipAmbassadorTracking();
        else if (m.id === 'tts-modal') closeTtsSettings();
        else if (m.id === 'pool-reset-modal') closePoolResetModal();
        else if (m.id === 'delete-modal') closeDeleteModal(false);
    }
    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        document.querySelectorAll('.r-modal.show').forEach(_closeCustomModal);
    });
    document.querySelectorAll('.r-modal').forEach(m => m.addEventListener('click', e => {
        if (e.target === m) _closeCustomModal(m);
    }));

    // body.modal-open: lock scroll + hide floating WhatsApp whenever ANY modal is open
    function syncModalOpen() {
        const doc = document.getElementById('smart-doc-viewer');
        const open = ['payment-modal', 'print-preview-modal'].some(id => {
            const el = document.getElementById(id); return el && el.classList.contains('show');
        }) || !!document.querySelector('.r-modal.show')
          || !!(doc && doc.style.display && doc.style.display !== 'none');
        document.body.classList.toggle('modal-open', open);
    }
    const mo = new MutationObserver(syncModalOpen);
    ['payment-modal', 'print-preview-modal'].forEach(id => {
        const el = document.getElementById(id);
        if (el) mo.observe(el, { attributes: true, attributeFilter: ['class'] });
    });
    document.querySelectorAll('.r-modal').forEach(el => mo.observe(el, { attributes: true, attributeFilter: ['class'] }));

    // Initial sync — catches the rare case where the browser restores
    // a page from back-forward cache with a modal already open.
    syncModalOpen();

    // the document viewer is injected on demand
    const _inject = window.injectDocViewerHTML;
    if (typeof _inject === 'function') {
        window.injectDocViewerHTML = function () {
            const out = _inject.apply(this, arguments);
            const dv = document.getElementById('smart-doc-viewer');
            if (dv) mo.observe(dv, { attributes: true, attributeFilter: ['style'] });
            return out;
        };
    }
});

// ---------- Brand logo: one source (--brand-logo in index.html) ----------
function _brandLogoURI() {
    try {
        const v = getComputedStyle(document.documentElement).getPropertyValue('--brand-logo') || '';
        const m = v.match(/url\(\s*['"]?(data:[^'")]+)['"]?\s*\)/);
        return m ? m[1] : '';
    } catch (e) { return ''; }
}
function _brandLogoImg(px, radius) {
    const u = _brandLogoURI();
    return u ? `<img src="${u}" alt="Kaeri EdTech" style="width:${px}px;height:${px}px;border-radius:${radius}px;object-fit:contain;display:block;">` : '';
}
(function () {
    function applyFavicon() {
        const u = _brandLogoURI();
        if (!u) return;
        let l = document.querySelector('link[rel="icon"]');
        if (!l) {
            l = document.createElement('link');
            l.rel = 'icon';
            document.head.appendChild(l);
        }
        if (l.href !== u) l.href = u;
    }
    applyFavicon();
    // Retry on window load in case the stylesheet resolved after this
    // script parsed. Cheap insurance, runs once.
    window.addEventListener('load', applyFavicon);
})(); ;

// ---- Open the app with ?diag=1 on the end of the address to see which Gatekeeper version is answering.
(function () {
    if (!/[?&]diag=1(&|$)/.test(location.search)) return;
    function show(text) {
        const d = document.createElement('div');
        d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.92);color:#fff;padding:20px;overflow:auto;font:14px/1.5 monospace;white-space:pre-wrap;';
        const b = document.createElement('button');
        b.textContent = 'Close';
        b.style.cssText = 'display:block;margin:0 0 14px;padding:10px 18px;font-size:16px;';
        b.onclick = function () { d.remove(); };
        d.appendChild(b);
        d.appendChild(document.createTextNode(text));
        document.body.appendChild(d);
    }
    function run() {
        fetch(DOCS_SCRIPT_URL + '?page=status', { redirect: 'follow' })
            .then(function (r) { return r.json(); })
            .then(function (j) {
                const isNew = !!(j && j.build && j.free_preview);
                show((isNew
                    ? 'GATEKEEPER IS UP TO DATE.\nIf docs_visible is false and free users still see the list, send this screen to support.\n\n'
                    : 'GATEKEEPER IS OLD (or this app points at a different deployment).\nRedeploy: Deploy > Manage deployments > pencil > Version: New version > Deploy.\n\n')
                    + JSON.stringify(j, null, 2) + '\n\nApp is calling:\n' + DOCS_SCRIPT_URL);
            })
            .catch(function (e) { show('Could not reach the Gatekeeper: ' + e.message + '\n\nApp is calling:\n' + DOCS_SCRIPT_URL); });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
})();


// ============================================================================
// === v1.8 PATCH: PWA LAYER (page side) ======================================
// Registers the worker when the page loads, offers installation, and tells the student when a
// new version is ready or the device is offline. It never reloads the page by itself, so nobody
// is interrupted in the middle of a quiz or an exam.
// Public hook for a future menu button: window.KaeriPWA.promptInstall()
// ============================================================================
if (!_IS_SW) (function () {
    'use strict';

    const DAY = 86400000;
    const KEY_INSTALL = 'kaeri_pwa_install_snooze';
    const KEY_IOS = 'kaeri_pwa_ios_snooze';
    const state = { update: false, net: '', install: false, ios: false, help: '' };
    let bar = null, reg = null, deferredPrompt = null, netTimer = 0, lastCheck = Date.now();

    function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
    function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
    function snoozed(k) { return Date.now() < (parseInt(lsGet(k), 10) || 0); }
    function snooze(k, days) { lsSet(k, String(Date.now() + days * DAY)); }
    function isStandalone() { return !!((window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true); }
    function inSession() { return !!(document.body && document.body.classList.contains('in-mode')); }
    function isIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }

    // ---- notice bar (one at a time: update > offline > install > iOS hint) ----
    function injectCss() {
        if (document.getElementById('kaeri-pwa-css')) return;
        const s = document.createElement('style');
        s.id = 'kaeri-pwa-css';
        s.textContent = [
            '#kaeri-pwa-bar{position:fixed;left:50%;bottom:calc(14px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:9000;box-sizing:border-box;width:min(560px,calc(100% - 24px));display:none;align-items:center;gap:10px;padding:12px 14px;background:#1b263b;color:#e0e6ed;border:1px solid #3e506e;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.45);font:500 14px/1.35 Roboto,system-ui,sans-serif}',
            '#kaeri-pwa-bar.on{display:flex}',
            '#kaeri-pwa-bar .kp-msg{flex:1;min-width:0}',
            '#kaeri-pwa-bar .kp-btn{flex:none;border:0;border-radius:8px;padding:9px 14px;font:inherit;font-weight:700;cursor:pointer;background:#64ffda;color:#0d1b2a}',
            '#kaeri-pwa-bar .kp-btn.quiet{background:transparent;color:#a0a8b4;font-weight:500}',
            '#kaeri-pwa-bar .kp-btn:focus-visible{outline:2px solid #fff;outline-offset:2px}',
            '@media (max-width:420px){#kaeri-pwa-bar{flex-wrap:wrap}#kaeri-pwa-bar .kp-msg{flex-basis:100%}}',
            'html.pwa-standalone #pwa-install-btn{display:none!important}'
        ].join('\n');
        document.head.appendChild(s);
    }

    function render() {
        if (!bar) return;
        let view = null;
        const busy = inSession();
        if (state.help) {
            view = { msg: state.help, actions: [{ label: 'Got it', primary: true, run: function () { state.help = ''; render(); } }] };
        } else if (state.update) {
            view = {
                msg: busy ? 'A new version of Kaeri EdTech is ready. Finish what you are doing, then reload.' : 'A new version of Kaeri EdTech is ready.',
                actions: [
                    { label: 'Later', run: function () { state.update = false; render(); } },
                    { label: 'Reload', primary: true, run: applyUpdate }
                ]
            };
        } else if (state.net && !busy) {
            view = { msg: state.net, actions: [] };
        } else if (state.install && !busy) {
            view = {
                msg: 'Install Kaeri EdTech on this device to open it like an app.',
                actions: [
                    { label: 'Not now', run: function () { snooze(KEY_INSTALL, 14); state.install = false; render(); } },
                    { label: 'Install', primary: true, run: promptInstall }
                ]
            };
        } else if (state.ios && !busy) {
            view = {
                msg: 'To install Kaeri: tap Share, then Add to Home Screen.',
                actions: [{ label: 'Got it', primary: true, run: function () { snooze(KEY_IOS, 30); state.ios = false; render(); } }]
            };
        }
        bar.textContent = '';
        if (!view) { bar.classList.remove('on'); return; }
        const m = document.createElement('div');
        m.className = 'kp-msg';
        m.textContent = view.msg;
        bar.appendChild(m);
        view.actions.forEach(function (a) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'kp-btn' + (a.primary ? '' : ' quiet');
            b.textContent = a.label;
            b.addEventListener('click', a.run);
            bar.appendChild(b);
        });
        bar.classList.add('on');
    }

    // ---- updates ----
    async function applyUpdate() {
        if (inSession() && !(await kaeriConfirm('Reload now?', 'You are in the middle of a session. Progress in this session may be lost.', 'Reload'))) return;
        location.reload();
    }
    function checkUpdate() {
        if (!reg || navigator.onLine === false) return;
        lastCheck = Date.now();
        reg.update().catch(function () {});
    }
    // Ask the worker that controls this page which release it belongs to; a different one means a newer release is ready.
    function askVersion() {
        const c = navigator.serviceWorker.controller;
        if (!c) return;
        try {
            const ch = new MessageChannel();
            ch.port1.onmessage = function (e) {
                const v = e.data && e.data.version;
                if (v && v !== KAERI_APP_VERSION) { state.update = true; render(); }
            };
            c.postMessage({ type: 'KAERI_GET_VERSION' }, [ch.port2]);
        } catch (e) {}
    }
    function warmCaches() {
        const c = navigator.serviceWorker.controller;
        if (!c || !window.performance || !performance.getEntriesByType) return;
        try {
            const origin = location.origin;
            const urls = performance.getEntriesByType('resource').map(function (r) { return r.name; }).filter(function (n) {
                return n.indexOf(origin + '/') === 0 || /^https:\/\/(cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//.test(n);
            });
            c.postMessage({ type: 'KAERI_WARM', urls: urls.slice(0, 120) });
        } catch (e) {}
    }

    // ---- install ----
    async function promptInstall() {
        if (!deferredPrompt) return;
        const p = deferredPrompt;
        deferredPrompt = null;
        state.install = false;
        render();
        try {
            p.prompt();
            const c = await p.userChoice;
            if (c && c.outcome !== 'accepted') snooze(KEY_INSTALL, 14);
        } catch (e) {}
    }
    // The "Download the app" button on the home screen. Installs in one tap where the browser allows it;
    // otherwise shows the few taps this phone needs.
    function installClick() {
        if (isStandalone()) return;
        if (deferredPrompt) { promptInstall(); return; }
        const ua = navigator.userAgent;
        let msg;
        if (/FBAN|FBAV|Instagram|Line\/|; wv\)/i.test(ua) || (isIOS() && !/Safari/i.test(ua))) {
            msg = 'Open Kaeri EdTech in Chrome (or Safari on iPhone) first, then tap Download the app again.';
        } else if (isIOS()) {
            msg = 'Tap the Share button, then Add to Home Screen.';
        } else if (!/android/i.test(ua) && /firefox/i.test(ua)) {
            msg = 'Firefox on a computer cannot install apps. Open Kaeri EdTech in Chrome or Edge to install it.';
        } else if (!/android/i.test(ua) && /safari/i.test(ua) && !/chrome|chromium|edg|opr/i.test(ua)) {
            msg = 'In Safari, open the File menu and choose Add to Dock.';
        } else if (!/android/i.test(ua)) {
            msg = 'Click the install icon at the right end of the address bar, or open the browser menu and choose Install Kaeri EdTech.';
        } else {
            msg = 'Open your browser menu (the three dots) and tap Install app or Add to Home screen.';
        }
        state.help = msg;
        render();
    }
    function showInstallButton(show) {
        const b = document.getElementById('pwa-install-btn');
        if (b) b.style.display = show ? '' : 'none';
    }
    window.addEventListener('beforeinstallprompt', function (e) {
        e.preventDefault();
        deferredPrompt = e;
        if (isStandalone() || snoozed(KEY_INSTALL)) return;
        setTimeout(function () { if (deferredPrompt) { state.install = true; render(); } }, 20000);
    });
    window.addEventListener('appinstalled', function () {
        deferredPrompt = null; state.install = false; state.ios = false; state.help = ''; showInstallButton(false); render();
    });

    // ---- connection ----
    function onNet(online) {
        showAppNotification(online ? 'Back online.' : 'You are offline. Content you have already opened can still work; sign-in, payments and new downloads need internet.',
            online ? 'success' : 'warning', online ? 2500 : 7000);
        if (online) checkUpdate();
    }

    async function register() {
        try {
            reg = await navigator.serviceWorker.register(_vidSwUrl(), { updateViaCache: 'none' });
        } catch (e) { console.warn('[PWA] service worker registration failed:', e); return; }
        navigator.serviceWorker.addEventListener('message', function (ev) {
            const d = ev.data || {};
            if (d.type === 'KAERI_SW_ACTIVE' && d.version && d.version !== KAERI_APP_VERSION) { state.update = true; render(); }
        });
        checkUpdate();
        askVersion();
        const kick = function () { setTimeout(warmCaches, 3000); };
        if (navigator.serviceWorker.controller) kick();
        else navigator.serviceWorker.addEventListener('controllerchange', kick, { once: true });
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'visible' && Date.now() - lastCheck > 15 * 60 * 1000) { checkUpdate(); askVersion(); }
        });
    }

    function start() {
        injectCss();
        bar = document.createElement('div');
        bar.id = 'kaeri-pwa-bar';
        bar.setAttribute('role', 'status');
        bar.setAttribute('aria-live', 'polite');
        document.body.appendChild(bar);
        document.documentElement.classList.toggle('pwa-standalone', isStandalone());
        showInstallButton(!isStandalone());
        if (window.MutationObserver) new MutationObserver(render).observe(document.body, { attributes: true, attributeFilter: ['class'] });
        window.addEventListener('offline', function () { onNet(false); });
        window.addEventListener('online', function () { onNet(true); });
        if (navigator.onLine === false) onNet(false);
        if (isIOS() && !isStandalone() && !snoozed(KEY_IOS)) setTimeout(function () { state.ios = true; render(); }, 25000);

        const m = document.querySelector('meta[name="kaeri-app-version"]');
        if (m && m.content !== KAERI_APP_VERSION) console.warn('[PWA] index.html is release ' + m.content + ' but script.js is release ' + KAERI_APP_VERSION + '. Change both together.');

        if (('serviceWorker' in navigator) && window.isSecureContext) register();
    }

    window.KaeriPWA = {
        version: KAERI_APP_VERSION,
        isStandalone: isStandalone,
        canInstall: function () { return !!deferredPrompt; },
        promptInstall: promptInstall,
        installClick: installClick,
        checkForUpdate: checkUpdate
    };
    const go = function () { try { start(); } catch (e) { console.warn('[PWA] could not start:', e); } };
    if (document.readyState === 'complete') go(); else window.addEventListener('load', go);
})();

// === NAVIGATION: every Back / Exit goes up exactly one screen ===
let _fcScreen = '', _fcFrom = 'list';
(function () {
    const tag = function (name, before) {
        const orig = window[name];
        if (typeof orig !== 'function') return;
        window[name] = function () { before.apply(null, arguments); return orig.apply(this, arguments); };
    };
    tag('renderFlashcardTopics', function () { _fcScreen = 'decks'; });
    tag('renderFlashcardSubtopics', function () { _fcScreen = 'list'; });
    tag('showFlashcardModeSelection', function () { _fcScreen = 'mode'; });
    tag('startFlashcards', function () { if (_fcScreen !== 'session') _fcFrom = _fcScreen; _fcScreen = 'session'; });
})();

async function _fcReadNext(topic) { if (!(await blockDemo('flashcard'))) startFlashcards(topic, 'linear'); }
function _fcBackToList() { renderFlashcardSubtopics(_topicParent(currentFlashcardTopic)); }

function _goUp() {
    const qf = document.getElementById('quiz-form');
    const running = _stripState.total > 0;
    stopReading();
    document.getElementById('result').innerHTML = '';
    updateProgress(0, 0);
    window.scrollTo(0, 0);
    if (currentQuizType === 'flashcard') {
        if (_fcScreen === 'session') return _fcFrom === 'mode' ? showFlashcardModeSelection(currentFlashcardTopic) : _fcBackToList();
        if (_fcScreen === 'mode') return _fcBackToList();
        if (_fcScreen === 'list' && Object.keys(_groupFlashcardTopics(currentFlashcardTopics)).length > 1) return renderFlashcardTopics();
    } else if (currentQuizType === 'mcq' || currentQuizType === 'mcqMenu' || currentQuizType === 'mcqDemoUnit') {
        return renderMcqEntry();
    } else if (/^mcq(SubMenu|Setup|DemoSub)$/.test(currentQuizType)) {
        const step = qf.querySelector('[onclick="mcqSubBack()"], [onclick="renderDemoUnitPicker()"]');
        return step ? step.click() : renderMcqEntry();
    } else if (currentQuizType === 'essay' && running) {
        return renderEssaySimulation();
    }
    _fcScreen = '';
    _leaveQuiz();          // top of a study mode: back to the term's mode buttons
}

// ───── FREE DOCUMENT DEMO ─────
async function _demoApi(action, data) {
    const r = await fetch(APPS_SCRIPT_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(Object.assign({ action: action }, data)) });
    return r.json();
}
function _demoSignIn(fp) {
    return new Promise(resolve => {
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;padding:20px';
        const inp = 'width:100%;box-sizing:border-box;padding:12px;margin:0 0 14px;border-radius:8px;font:inherit';
        const btn = 'display:block;width:100%;margin:0;padding:12px;border:0;border-radius:8px;font:inherit;font-weight:bold;color:#fff';
        box.innerHTML = `<div role="dialog" aria-modal="true" style="position:relative;width:100%;max-width:340px;background:#161b22;color:#fff;padding:44px 22px 22px;border-radius:14px;text-align:center">
            <button type="button" data-x aria-label="Close" style="position:absolute;top:8px;right:8px;width:40px;height:40px;min-height:0;margin:0;padding:0;border:0;border-radius:50%;background:transparent;box-shadow:none;color:#c3cad6;font-size:28px;line-height:40px;cursor:pointer">&times;</button>
            <h3>Try Kaeri free</h3>
            <div data-step1>
                <p>We email you a code once. Your email and this device are saved to track your free openings.</p>
                <input data-e type="email" placeholder="Your email" autocomplete="email" style="${inp}">
                <button type="button" data-c style="${btn}">Send code</button>
            </div>
            <div data-step2 style="display:none">
                <p data-to></p>
                <input data-n inputmode="numeric" placeholder="6-digit code" autocomplete="one-time-code" style="${inp}">
            </div>
            <div data-g style="display:flex;justify-content:center;flex-direction:column;align-items:center;margin-top:14px"></div>
            <p data-m role="status" style="min-height:1.4em"></p>
            <button type="button" data-s disabled style="${btn};display:none">Submit</button>
        </div>`;
        document.body.appendChild(box);
        const q = s => box.querySelector(s), email = q('[data-e]'), num = q('[data-n]'), send = q('[data-c]'), submit = q('[data-s]'), msg = q('[data-m]');
        const done = v => { box.remove(); resolve(v); };
        // green when it can be tapped, grey when it cannot
        const paint = (b, on) => {
            b.disabled = !on;
            b.style.setProperty('background', on ? '#28a745' : '#6c757d', 'important');
            b.style.cursor = on ? 'pointer' : 'not-allowed';
        };
        paint(send, true); paint(submit, false);
        _demoGoogle(q('[data-g]'), fp, msg, done);
        const call = async (action, extra) => {
            try { return await _demoApi(action, Object.assign({ email: email.value.trim(), code: num.value.trim(), device_fp: fp }, extra)); }
            catch (e) { return { success: false, message: 'Connection error. Try again.' }; }
        };
        q('[data-x]').onclick = () => done(null);
        email.oninput = () => { msg.textContent = ''; };
        send.onclick = async () => {
            paint(send, false); send.textContent = 'Sending…'; msg.textContent = '';
            const res = await call('demo_code');
            paint(send, true); send.textContent = 'Send code';
            if (!res.success) { msg.textContent = res.message + (q('[data-g]').childElementCount ? ' You can continue with Google instead.' : ''); return; }
            q('[data-step1]').style.display = 'none';
            q('[data-step2]').style.display = '';
            submit.style.display = 'block';
            q('[data-to]').textContent = 'Enter the code sent to ' + email.value.trim() + '. Check your spam folder too.';
            num.focus();
        };
        num.oninput = async () => {
            const typed = num.value.replace(/\D/g, '').slice(0, 6);   // a pasted code may carry spaces
            num.value = typed;
            paint(submit, false); msg.textContent = '';
            if (typed.length !== 6) return;
            msg.textContent = 'Verifying…';
            const res = await call('demo_register', { check: true });
            if (num.value !== typed) return;
            msg.textContent = res.success ? '✓ Email verified' : res.message;
            paint(submit, !!res.success);
        };
        submit.onclick = async () => {
            paint(submit, false); submit.textContent = 'Please wait…';
            const res = await call('demo_register');
            if (!res.success) { msg.textContent = res.message; submit.textContent = 'Submit'; paint(submit, true); return; }
            localStorage.setItem('kaeri_demo', JSON.stringify(res.data)); done(res.data);
        };
    });
}
// Shows the Google button when GoogleClientId is set in AppConfig.
async function _demoGoogle(slot, fp, msg, done) {
    try {
        const id = (await _demoApi('demo_config', {})).data.google;
        if (!id) return;
        if (!window.google?.accounts?.id) await new Promise((ok, no) => {
            const s = document.createElement('script');
            s.src = 'https://accounts.google.com/gsi/client'; s.onload = ok; s.onerror = no;
            document.head.append(s);
        });
        if (!slot.isConnected) return;
        google.accounts.id.initialize({ client_id: id, callback: async r => {
            msg.textContent = 'Signing in…';
            try {
                const res = await _demoApi('demo_google', { credential: r.credential, device_fp: fp });
                if (!res.success) { msg.textContent = res.message; return; }
                localStorage.setItem('kaeri_demo', JSON.stringify(res.data)); done(res.data);
            } catch (e) { msg.textContent = 'Connection error. Try again.'; }
        } });
        const or = document.createElement('p'), btn = document.createElement('div');
        or.textContent = 'or';
        slot.append(or, btn);
        google.accounts.id.renderButton(btn, { theme: 'outline', size: 'large', text: 'continue_with', width: 260 });
    } catch (e) {}   // the email code still works
}

// Free demo video: held in memory only (no service worker, no saved copy).
async function _demoPlayVideo(fileId, title) {
    const session = await _demoGate(fileId, 'video');
    if (!session) return;
    showDocViewerLoading(title);
    _vidCurrentId = fileId;
    const text = document.getElementById('doc-loader-text');
    if (text) text.textContent = 'Downloading video. Keep this window open.';
    _docAbort = new AbortController();
    try {
        const result = await _downloadVideoChunks(fileId, session, _docAbort.signal);
        if (_vidCurrentId !== fileId) return;
        if (result && result.success) return _playVideoBlob(result.blob, title, true);
        closeDocViewer();
        showAppNotification((result && result.message) || 'Could not load the video.', 'error');
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        closeDocViewer();
        showAppNotification('⚠️ Connection error. Could not load the video.', 'error');
    }
}
// Asked once, on the screen after a term is chosen. A saved sign-in is never asked again.
let _demoAsking = false;
async function _demoWelcome() {
    if (hasFullAccess || _demoAsking || !navigator.onLine || localStorage.getItem('kaeri_demo')) return;
    _demoAsking = true;
    try {
        const cfg = (await _demoApi('demo_config', {})).data;
        if (cfg && (cfg.on || cfg.video || cfg.learn)) { await _demoSignIn(deviceFP || localStorage.getItem('device_fp') || ''); _demoRefresh(); }
    } catch (e) {}   // never blocks the term screen
    _demoAsking = false;
}
async function _demoGate(fileId, kind) {
    try {
        const cfg = (await _demoApi('demo_config', {})).data;
        if (!cfg || !(kind === 'video' ? cfg.video : cfg.on)) { showAppNotification((kind === 'video' ? '⚠️ Videos' : '⚠️ Documents') + ' are only accessible in Full Access mode.', 'warning', 2500); openPaymentModal(); return null; }
        const fp = deviceFP || localStorage.getItem('device_fp') || '';
        let me = JSON.parse(localStorage.getItem('kaeri_demo') || 'null') || await _demoSignIn(fp);
        if (!me) return null;
        const req = () => ({ email: me.email, token: me.token, device_fp: fp, file_id: fileId, kind: kind });
        let res = await _demoApi('demo_open', Object.assign(req(), { peek: true }));
        if (res.data && res.data.code === 'SIGN_IN') {
            me = await _demoSignIn(fp);
            if (!me) return null;
            res = await _demoApi('demo_open', Object.assign(req(), { peek: true }));
        }
        if (res.success && !res.data.free) {
            if (!(await kaeriConfirm('Use a free opening?', 'Opening this uses 1 of your ' + res.data.left + ' free openings.', 'Open'))) return null;
            res = await _demoApi('demo_open', req());
        }
        if (!res.success) { showAppNotification(res.message, 'warning'); if (res.data && res.data.code === 'EXHAUSTED') _demoLimitReached(kind, res.data); return null; }
        showAppNotification('Free demo: ' + res.data.left + ' openings left.', 'info', 2500);
        return { code: res.data.ticket, email: me.email, device_fp: fp, demo: true };
    } catch (e) { showAppNotification('Connect to the internet to use the free demo.', 'warning'); return null; }
}
