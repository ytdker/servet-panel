// Builds the standalone panel (static PWA) from the unchanged artifact page:
//   node panel/build.js [--api https://api.github.com] [--out dist]
// dist/index.html = doctype + head (charset, viewport, CSP, manifest, theme) + ghdb.js inline + the artifact page as the body.
// dist/sw.js caches the page shell for offline start (data stays in ghdb.js's localStorage cache); dist/manifest.webmanifest and
// dist/icon-192.png / icon-512.png make it installable ("Ana ekrana ekle"). The only network target in the CSP is the API.
'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const API = arg('--api', 'https://api.github.com').replace(/\/$/, ''), OUT = path.resolve(arg('--out', path.join(__dirname, '..', 'dist')));
if (!/^https:\/\/[\w.-]+$|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(API)) { console.error('bad --api ' + API); process.exit(1); }

// UI text that described the Claude setup. Each string must be found exactly once, so a changed page fails the build loudly.
const METIN = [
  ["k:'Claude · bulut'", "k:'GitHub · bulut'"],
  ['data-tip="Claude bulutta veriyi çeker, tarih kontrolü yapar, eski ya da tutarsız veriyi yazmaz."><b>Claude</b>', 'data-tip="GitHub Actions bulutta veriyi çeker, tarih kontrolü yapar, eski ya da tutarsız veriyi yazmaz."><b>GitHub</b>'],
  ["'Bu görev Claude görev listesinde bulunamadı.'", "'Bu görev GitHub Actions listesinde bulunamadı.'"],
  ["'Son çalışma hata verdi; ayrıntısı Claude görev geçmişinde.'", "'Son çalışma hata verdi; ayrıntısı GitHub > Actions sayfasında.'"],
  ["ad:'Masaüstü yedek',ne:'Bilgisayardaki sapan klasörüne haftalık yedek.',plan:'Cuma 22:13 · laptop açıksa'", "ad:'Haftalık yedek',ne:'Git geçmişi + haftalık arşiv; laptop git pull ile kopyalar.',plan:'Cuma 22:13'"],
  ["adim:['Panel sayfası, bütün veritabanı ve görev metinleri','yedek\\\\sapan_yedek_<tarih>.zip olarak masaüstüne','Laptop kapalıysa atlar; bulut yedeği her Cuma akşam işinde ayrıca alınır','Son yedek tarihi ayarlar/yedek’ten; 8 günü geçerse sarı']",
   "adim:['Her değişiklik zaten git geçmişinde (servet-veri deposu)','Cuma: yedek-<tarih> etiketi ve 90 gün indirilebilir arşiv','Laptop açılınca Görev Zamanlayıcı git pull ile kopyalar','Son yedek tarihi ayarlar/yedek’ten; 8 günü geçerse sarı']"]
];
let page = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
for (const [a, b] of METIN) { const n = page.split(a).length - 1; if (n !== 1) throw new Error(`build: expected 1 match, found ${n}: ${a.slice(0, 60)}`); page = page.replace(a, () => b); }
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
<meta name="theme-color" content="#0E2240">
<meta name="apple-mobile-web-app-capable" content="yes">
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

// tiny PNG encoder: navy square, brass ring (the panel's brand colors)
function png(n) {
  const crcT = Array.from({ length: 256 }, (_, k) => { let c = k; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const raw = Buffer.alloc((n * 4 + 1) * n), r0 = n * 0.30, r1 = n * 0.22;
  for (let y = 0; y < n; y++) { raw[y * (n * 4 + 1)] = 0; for (let x = 0; x < n; x++) {
    const d = Math.hypot(x - n / 2 + 0.5, y - n / 2 + 0.5), ring = d <= r0 && d >= r1, o = y * (n * 4 + 1) + 1 + x * 4;
    const [R, G, B] = ring ? [0xC9, 0xA2, 0x53] : [0x0E, 0x22, 0x40]; raw[o] = R; raw[o + 1] = G; raw[o + 2] = B; raw[o + 3] = 255; } }
  const ih = Buffer.alloc(13); ih.writeUInt32BE(n, 0); ih.writeUInt32BE(n, 4); ih[8] = 8; ih[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const manifest = { name: 'Servet Paneli', short_name: 'Servet', lang: 'tr', start_url: './', scope: './', display: 'standalone', background_color: '#0E2240', theme_color: '#0E2240',
  icons: [{ src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' }, { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] };
const ver = crypto.createHash('sha256').update(html).digest('hex').slice(0, 10);
const sw = `// Page shell cache (version ${ver}). Network first for the page, cache when offline. API calls are not touched.
const C='servet-${ver}',SHELL=['./','index.html','manifest.webmanifest','icon-192.png','icon-512.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET'||u.origin!==location.origin)return;
  e.respondWith(fetch(e.request).then(r=>{if(r.ok){const k=r.clone();caches.open(C).then(c=>c.put(e.request,k))}return r}).catch(()=>caches.match(e.request).then(r=>r||caches.match('index.html'))))});
`;
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'index.html'), html);
fs.writeFileSync(path.join(OUT, 'sw.js'), sw);
fs.writeFileSync(path.join(OUT, 'manifest.webmanifest'), JSON.stringify(manifest, null, 1));
fs.writeFileSync(path.join(OUT, 'icon-192.png'), png(192));
fs.writeFileSync(path.join(OUT, 'icon-512.png'), png(512));
fs.writeFileSync(path.join(OUT, '.nojekyll'), '');
console.log(JSON.stringify({ out: OUT, api: API, bytes: Buffer.byteLength(html), sw: ver }));
