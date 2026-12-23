// Builds the standalone panel (static PWA) from panel/index.html (the page source; no text is patched at build time):
//   node panel/build.js [--api https://api.github.com] [--out dist]
// dist/index.html = doctype + head (charset, viewport, CSP, manifest, theme) + ghdb.js inline + the artifact page as the body.
// dist/sw.js caches the page shell for offline start (data stays in ghdb.js's localStorage cache); dist/manifest.webmanifest and
// dist/icon-192.png / icon-512.png make it installable ("Ana ekrana ekle"). The only network target in the CSP is the API.
'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const API = arg('--api', 'https://api.github.com').replace(/\/$/, ''), OUT = path.resolve(arg('--out', path.join(__dirname, '..', 'dist')));
if (!/^https:\/\/[\w.-]+$|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(API)) { console.error('bad --api ' + API); process.exit(1); }

const page = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const adapter = fs.readFileSync(path.join(__dirname, 'ghdb.js'), 'utf8');
if (/<\/script/i.test(adapter)) throw new Error('ghdb.js must not contain a closing script tag');
const csp = [
  "default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com", 'connect-src ' + API, "img-src 'self' data: blob:", "worker-src 'self'", "manifest-src 'self'",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'"
].join('; ');
const html = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0B1935">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<link rel="manifest" href="manifest.webmanifest">
<link rel="icon" href="icon-192.png">
<link rel="apple-touch-icon" href="icon-192.png">
<script>window.__GH_API=${JSON.stringify(API)};</script>
<script>
${adapter}
</script>
</head>
<body>
${page}
</body>
</html>
`;

// tiny PNG encoder: the panel's mark (brass Y, light dot) on lit navy; the mark stays inside the maskable safe zone
function png(n) {
  const crcT = Array.from({ length: 256 }, (_, k) => { let c = k; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  // same shapes as the .mark svg in index.html (24-unit box); distance to a round-capped stroke, one pixel of antialiasing
  const S = n * 0.62 / 24, O = n * 0.19, SEG = [[5, 3.5, 12, 12.5], [19, 3.5, 12, 12.5], [12, 12.5, 12, 21]];
  const dist = (x, y, [a, b, c, d]) => { const t = Math.max(0, Math.min(1, ((x - a) * (c - a) + (y - b) * (d - b)) / ((c - a) ** 2 + (d - b) ** 2))); return Math.hypot(x - a - t * (c - a), y - b - t * (d - b)); };
  const cover = d => Math.max(0, Math.min(1, 0.5 - d * S)), mix = (p, q, k) => p.map((v, i) => v + (q[i] - v) * k);
  const raw = Buffer.alloc((n * 4 + 1) * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const u = (x + 0.5 - O) / S, v = (y + 0.5 - O) / S, o = y * (n * 4 + 1) + 1 + x * 4;
    const gy = y / n, lit = Math.max(0, 1 - Math.hypot(x / n - 0.5, gy - 0.4) / 0.75);   // light behind the mark, brass from bright to deep
    let c = mix(mix([0x07, 0x10, 0x24], [0x1C, 0x40, 0x7E], lit), mix([0xF8, 0xDF, 0xA0], [0xB9, 0x86, 0x2E], Math.max(0, Math.min(1, (gy - 0.24) / 0.5))), cover(Math.min(...SEG.map(s => dist(u, v, s))) - 1.2));
    c = mix(c, [0xFF, 0xFF, 0xFF], cover(Math.hypot(u - 12, v - 6.2) - 1.9));
    raw[o] = Math.round(c[0]); raw[o + 1] = Math.round(c[1]); raw[o + 2] = Math.round(c[2]); raw[o + 3] = 255; }
  const ih = Buffer.alloc(13); ih.writeUInt32BE(n, 0); ih.writeUInt32BE(n, 4); ih[8] = 8; ih[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const manifest = { name: 'Servet Paneli', short_name: 'Servet', lang: 'tr', start_url: './', scope: './', display: 'standalone', background_color: '#0B1935', theme_color: '#0B1935',
  shortcuts: [{ name: 'Yeni işlem', url: './#yeni', icons: [{ src: 'icon-192.png', sizes: '192x192' }] }, { name: 'Sapan', url: './#sapan', icons: [{ src: 'icon-192.png', sizes: '192x192' }] }],
  icons: [{ src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' }, { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] };
const ver = crypto.createHash('sha256').update(html).digest('hex').slice(0, 10);
const sw = `// Page shell cache (version ${ver}). Network first for the page, cache when offline. API calls are not touched.
const C='servet-${ver}',SHELL=['./','index.html','manifest.webmanifest','icon-192.png','icon-512.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(SHELL.map(u=>new Request(u,{cache:'reload'})))).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k.startsWith('servet-')&&k!==C&&k!=='servet-font').map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
// fonts: cache first, so the page keeps its look offline (no data in these requests)
const F='servet-font';
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method==='GET'&&/^fonts\\.(googleapis|gstatic)\\.com$/.test(u.hostname)){
  e.respondWith(caches.open(F).then(c=>c.match(e.request).then(m=>m||fetch(e.request).then(r=>{if(r.ok||r.type==='opaque')c.put(e.request,r.clone());return r}))));return}
  if(e.request.method!=='GET'||u.origin!==location.origin)return;
  // the page itself is revalidated with the server (GitHub Pages lets browsers keep it 10 minutes); after 4 s without an answer the saved one opens
  const nav=e.request.mode==='navigate',net=(nav?fetch('./',{cache:'no-cache'}):fetch(e.request)).then(r=>{if(r.ok){const k=r.clone();e.waitUntil(caches.open(C).then(c=>c.put(nav?'./':e.request,k)))}return r});
  const saved=()=>caches.open(C).then(c=>c.match(nav?'./':e.request)).then(r=>r||(nav?caches.match('index.html'):undefined));
  e.respondWith(new Promise((ok,no)=>{const t=nav?setTimeout(()=>saved().then(r=>r&&ok(r)),4000):0;net.then(r=>{clearTimeout(t);ok(r)},x=>{clearTimeout(t);saved().then(r=>r?ok(r):no(x))})}))});
`;
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'index.html'), html);
fs.writeFileSync(path.join(OUT, 'sw.js'), sw);
fs.writeFileSync(path.join(OUT, 'manifest.webmanifest'), JSON.stringify(manifest, null, 1));
fs.writeFileSync(path.join(OUT, 'icon-192.png'), png(192));
fs.writeFileSync(path.join(OUT, 'icon-512.png'), png(512));
fs.writeFileSync(path.join(OUT, '.nojekyll'), '');
console.log(JSON.stringify({ out: OUT, api: API, bytes: Buffer.byteLength(html), sw: ver }));
