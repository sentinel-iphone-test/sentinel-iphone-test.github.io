// M6 service worker (build-stamped). Immutable generations keyed by the build identity.
// Install stages a complete copy of the build into a NEW generation cache: every asset's status and SHA-256 are verified,
// the manifest copy is stored locally, and only then is the completion marker written. A complete cache is never deleted
// or overwritten during staging. Activation uses only local state (no network). The newest complete generation serves,
// and the previous complete generation is kept as last-known-good. Only caches with this scope's prefix are touched.
const BUILD_ID = 'f021ba34c3e052f800ed690275ba0b07f8fabafee7cfa5e4b71de8292a21f6e2';
const SCOPE = self.registration.scope; // normalized: origin + app directory, ends with '/'
const PREFIX = `sentinel-app|${SCOPE}|gen:`;
const MARKER = '__m6_complete__';
const MANIFEST_COPY = '__m6_manifest__';
const KEEP = 2; // newest complete generation plus one last-known-good generation
let staged = null; // generation name staged by this worker instance (a hint; activation falls back to local state)

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

async function fetchManifest() {
  const res = await fetch(new URL('asset-manifest.json', SCOPE), { cache: 'no-store' });
  if (!res.ok) throw new Error(`asset manifest HTTP ${res.status}`);
  const m = await res.json();
  if (!m || m.schema !== 'm6-assets/2') throw new Error('asset manifest schema is not supported');
  if (m.assetsDigest !== BUILD_ID) throw new Error('asset manifest does not match this worker build');
  if (typeof m.generation !== 'string' || !/^[0-9a-f]{32}$/.test(m.generation)) throw new Error('asset manifest generation is invalid');
  if (!Array.isArray(m.files) || m.files.length === 0 || m.files.length > 500) throw new Error('asset manifest file list is out of bounds');
  for (const f of m.files) {
    if (!f || typeof f.path !== 'string' || f.path.includes('..') || f.path.startsWith('/') || f.path.length > 200) throw new Error('asset manifest entry is not a relative path');
    if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error('asset manifest digest is invalid');
  }
  return m;
}

function genName(gen) {
  return `${PREFIX}${gen}`;
}

async function isComplete(cache) {
  return (await cache.match(new URL(MARKER, SCOPE))) !== undefined;
}

// Stage a new generation. Never touches a complete cache; a partial cache of the same name (no marker) is rebuilt.
async function stage(m) {
  const name = genName(m.generation);
  const cache = await caches.open(name);
  if (await isComplete(cache)) return name; // identical build already complete: nothing to do
  for (const req of await cache.keys()) await cache.delete(req);
  try {
    for (const f of m.files) {
      const url = new URL(f.path, SCOPE);
      const res = await fetch(url, { cache: 'no-store' });
      if (res.status !== 200) throw new Error(`asset ${f.path} status ${res.status}`);
      const body = await res.arrayBuffer();
      if (hex(await crypto.subtle.digest('SHA-256', body)) !== f.sha256) throw new Error(`asset ${f.path} does not match the manifest`);
      await cache.put(url, new Response(body, { headers: { 'content-type': res.headers.get('content-type') || 'application/octet-stream' } }));
    }
    await cache.put(new URL(MANIFEST_COPY, SCOPE), new Response(JSON.stringify(m), { headers: { 'content-type': 'application/json' } }));
    // Verify the stored bytes before declaring the generation complete.
    for (const f of m.files) {
      const hit = await cache.match(new URL(f.path, SCOPE));
      if (!hit || hex(await crypto.subtle.digest('SHA-256', await hit.arrayBuffer())) !== f.sha256) throw new Error(`stored asset ${f.path} does not verify`);
    }
    await cache.put(new URL(MARKER, SCOPE), new Response(JSON.stringify({ complete: true, generation: m.generation, completedAt: Date.now() }), { headers: { 'content-type': 'application/json' } }));
  } catch (err) {
    if (!(await isComplete(cache))) await caches.delete(name); // only the partial generation is removed
    throw err;
  }
  return name;
}

async function completeGenerations() {
  const out = [];
  for (const name of (await caches.keys()).filter((k) => k.startsWith(PREFIX))) {
    const cache = await caches.open(name);
    const marker = await cache.match(new URL(MARKER, SCOPE));
    if (!marker) continue;
    const info = await marker.json().catch(() => null);
    out.push({ name, completedAt: info && Number.isFinite(info.completedAt) ? info.completedAt : 0 });
  }
  return out.sort((a, b) => b.completedAt - a.completedAt).map((x) => x.name);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const m = await fetchManifest();
      staged = await stage(m);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const complete = await completeGenerations(); // local state only: no network
      if (complete.length === 0) return;
      const newest = staged && complete.includes(staged) ? staged : complete[0];
      const ordered = [newest, ...complete.filter((n) => n !== newest)];
      for (const name of ordered.slice(KEEP)) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

async function serveFrom(names, req) {
  for (const name of names) {
    const cache = await caches.open(name);
    const hit = await cache.match(req.url);
    if (hit) return hit;
  }
  return null;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || !req.url.startsWith(SCOPE)) return;
  event.respondWith(
    (async () => {
      const gens = await completeGenerations();
      const hit = await serveFrom(gens.slice(0, KEEP), req);
      if (hit) return hit;
      try {
        return await fetch(req);
      } catch (err) {
        if (req.mode === 'navigate') {
          const shell = await serveFrom(gens.slice(0, KEEP), new Request(new URL('index.html', SCOPE)));
          if (shell) return shell;
        }
        throw err;
      }
    })(),
  );
});
