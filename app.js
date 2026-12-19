// Shelf Arrows AR — finds electronic shelf tag screens in the camera feed
// and draws sliding chevron arrows along the shelf, anchored to each tag.
'use strict';
window.addEventListener('error', (e) => {
  const m = document.getElementById('loadmsg');
  if (m && document.getElementById('start').style.display !== 'none') m.textContent = 'Error: ' + (e.message || 'a file failed to load') + ' — try reloading.';
});

const PROC_W = 720;            // width the tag detector runs at (small e-ink tags need the detail)
const REC_W = 480;             // width the product recogniser runs at
const SMOOTH = 0.6;            // 0..1, lower = steadier but laggier arrows
const KEEP_FRAMES = 8;         // keep a tag this many frames after losing it
const ARROW_SPEED = 0.6;       // tag-widths per second

const view = document.getElementById('view');
const vctx = view.getContext('2d');
const cam = document.getElementById('cam');
const proc = document.getElementById('proc');
const pctx = proc.getContext('2d', { willReadFrequently: true });
const statusEl = document.getElementById('status');

const Q = new URLSearchParams(location.search);
const USE_PHOTOS = Q.get('photos') === '1';   // product-photo matching: off unless ?photos=1 (tags do the work now)
let cv = null, running = false, debug = false;
let dir = 1;
try { if (localStorage.getItem('arrowDir') === '-1') dir = -1; } catch (e) {}
let tags = [];                 // {c:[[x,y]x4], miss, age}
let frameData = null;          // last processing frame, kept for the recognizer
let lastT = performance.now(), fps = 0;

// ---------- OpenCV loading (works with both builds of opencv.js) ----------
window.cvLoaded = function () {
  const ready = (m) => {
    cv = m;
    document.getElementById('loadmsg').textContent = 'Ready.';
    document.getElementById('go').disabled = false;
  };
  const g = window.cv;
  if (g instanceof Promise) g.then(ready);
  else if (g && g.Mat) ready(g);
  else g.onRuntimeInitialized = () => ready(window.cv);
};

// ---------- UI ----------
function setDir(d) {
  dir = d;
  try { localStorage.setItem('arrowDir', String(d)); } catch (e) {}
  document.getElementById('left').classList.toggle('on', d === -1);
  document.getElementById('right').classList.toggle('on', d === 1);
}
document.getElementById('left').onclick = () => setDir(-1);
document.getElementById('right').onclick = () => setDir(1);
document.getElementById('dbg').onclick = (e) => {
  debug = !debug; e.target.classList.toggle('on', debug);
  statusEl.style.display = debug ? 'block' : 'none';
};
setDir(dir);
const findBtn = document.getElementById('find');
if (findBtn) findBtn.onclick = () => {
  if (FIND.target) { setTarget(null); return; }
  if (!FIND.map) return;
  document.getElementById('picker').style.display = 'flex';
};
const pc = document.getElementById('pickclose');
if (pc) pc.onclick = () => { document.getElementById('picker').style.display = 'none'; };

document.getElementById('go').onclick = async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: +(Q.get('w') || 1920) }, height: { ideal: +(Q.get('h') || 1080) } }
    });
    cam.srcObject = stream;
    await cam.play();
  } catch (err) {
    document.getElementById('loadmsg').textContent = 'Camera error: ' + err.message +
      ' (the page must be opened over https, and camera access allowed)';
    return;
  }
  try { if (navigator.wakeLock) await navigator.wakeLock.request('screen'); } catch (e) {}
  document.getElementById('start').style.display = 'none';
  document.getElementById('bar').style.display = 'flex';
  running = true;
  requestAnimationFrame(loop);
};

// Test mode: run on a video from the phone (or computer) instead of the live camera.
// The video loops; everything else (tags, prices, Find) works the same.
document.getElementById('vidfile').onchange = async (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  if (!cv) { document.getElementById('loadmsg').textContent = 'Wait for "Ready." then pick the video again.'; e.target.value = ''; return; }
  cam.srcObject = null;
  cam.src = URL.createObjectURL(f);
  cam.loop = true; cam.muted = true; cam.playsInline = true;
  try { await cam.play(); } catch (err) {
    document.getElementById('loadmsg').textContent = 'Could not play that video: ' + err.message; return;
  }
  document.getElementById('start').style.display = 'none';
  document.getElementById('bar').style.display = 'flex';
  running = true;
  requestAnimationFrame(loop);
};

// ---------- find an item (aisle map + product recognition) ----------
// The map (data/aisle10.json) says where each product sits: row 1 = top shelf,
// x = 0 (left end) .. 1 (right end) facing the shelf. The page recognises the
// products on screen from their photos; comparing what you see with where the
// target is tells us which way to point.
const FIND = {
  map: null, rec: null, loading: false, ready: false, refsLoaded: 0,
  target: null,               // item from the map
  lastSent: 0, ms: 0,
  seen: null,                 // {item, t} last recognised product (where you are)
  found: null,                // {quad, t} target on screen (processing coords)
  msgEl: document.getElementById('findmsg'),
};
const HERE_X = 0.05;          // closer than this (in aisle widths) counts as "here"

async function loadFind() {
  try {
    FIND.map = await (await fetch('data/aisle10.json', { cache: 'no-cache' })).json();
  } catch (e) { console.warn('no aisle map', e); return; }
  buildPicker();
}

// Recognition runs on the page itself (one copy of OpenCV; two copies can run
// an iPhone out of memory). The product photos load the first time you search.
async function loadRefs() {
  if (FIND.rec || FIND.loading || !cv || !FIND.map) return;
  FIND.loading = true;
  FIND.rec = createRecognizer(cv);
  const c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true });
  for (const it of FIND.map.items) {
    const img = new Image(); img.src = it.ref;
    try { await img.decode(); } catch (e) { continue; }
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    x.drawImage(img, 0, 0);
    try { FIND.rec.addReference(it.id, x.getImageData(0, 0, c.width, c.height)); FIND.refsLoaded++; } catch (e) { console.warn(it.id, e); }
  }
  FIND.ready = true; FIND.loading = false;
}

function buildPicker() {
  const list = document.getElementById('picklist');
  list.innerHTML = '';
  const rows = {};
  for (const it of FIND.map.items) (rows[it.row] = rows[it.row] || []).push(it);
  for (const r of Object.keys(rows).sort()) {
    const h = document.createElement('h3');
    h.textContent = FIND.map.rows[r] || ('Shelf ' + r);
    list.appendChild(h);
    for (const it of rows[r]) {
      const b = document.createElement('button');
      b.className = 'item';
      b.innerHTML = `<img src="${it.ref}" alt=""><span>${it.name}</span><em>${it.price || ''}</em>`;
      b.onclick = () => setTarget(it);
      list.appendChild(b);
    }
  }
  document.getElementById('aislename').textContent = `${FIND.map.store} · Aisle ${FIND.map.aisle}`;
}

function setTarget(it) {
  FIND.target = it; FIND.found = null;
  document.getElementById('picker').style.display = 'none';
  document.getElementById('find').classList.toggle('on', !!it);
  document.getElementById('left').style.display = it ? 'none' : '';
  document.getElementById('right').style.display = it ? 'none' : '';
  FIND.msgEl.style.display = it ? 'block' : 'none';
  if (it) { say(`Looking for <b>${it.name}</b><br>Point at the price tags on the shelf`); if (USE_PHOTOS) loadRefs(); }
}
function say(html) { if (FIND.msgEl.innerHTML !== html) FIND.msgEl.innerHTML = html; }

// look for products every few hundred ms while searching
function recognise(gray, now) {
  if (!FIND.ready || !FIND.target || now - FIND.lastSent < 350) return;
  FIND.lastSent = now;
  const t0 = performance.now();
  let hits = [];
  const small = new cv.Mat(), f = gray.cols / REC_W;
  try {
    cv.resize(gray, small, new cv.Size(REC_W, Math.round(gray.rows / f)), 0, 0, cv.INTER_AREA);
    hits = FIND.rec.find(small);
    for (const h of hits) h.quad = h.quad.map(([x, y]) => [x * f, y * f]);
  } catch (e) { console.warn(e); }
  small.delete();
  onHits({ hits, ms: performance.now() - t0 });
}

function onHits(m) {
  FIND.ms = FIND.ms * 0.8 + m.ms * 0.2;
  const now = performance.now();
  const byId = (id) => FIND.map.items.find(i => i.id === id);
  const t = FIND.target;
  if (!t) return;
  const tHit = m.hits.find(h => h.id === t.id);
  if (tHit) FIND.found = { quad: tHit.quad, t: now };
  const best = m.hits[0];
  if (best) FIND.seen = { item: byId(best.id), t: now };
}

// which way to go, from the last product we recognised
// the map tag that belongs to an item: same shelf, nearest along it
function targetTag(it) {
  if (!LOC.loc || !LOC.loc.rows[it.row]) return null;
  let best = null;
  for (const m of LOC.loc.rows[it.row]) if (!best || Math.abs(m.x - it.x) < Math.abs(best.x - it.x)) best = m;
  return best;
}
function shelfName(r) { return (FIND.map && FIND.map.rows[r]) || ('shelf ' + r); }

function guidance(now) {
  const t = FIND.target;
  // 1) from the price tags in view
  const known = knownTags();
  if (known.length) {
    const tt = targetTag(t);
    const hit = tt && known.find(k => k.exact && k.id.key === tt.key);
    if (hit) {
      LOC.last = { row: hit.row, x: hit.x, name: hit.id.name, price: hit.id.price || hit.tag.price, t: now };
      say(`<b>${t.name}</b> is right here ✓` + (t.price ? `<br>${t.price}` : '') + `<small>its price tag is marked</small>`);
      return { here: true, hereTrack: hit.tag };
    }
    // the known tag nearest the middle of the screen is "where you are"
    const mid = [PROC_W / 2, proc.height / 2];
    const withX = known.filter(k => k.x !== null), pool = withX.length ? withX : known;
    const k = pool.reduce((a, b) => dist(centroid(b.tag.c), mid) < dist(centroid(a.tag.c), mid) ? b : a);
    LOC.last = k.exact ? { row: k.row, x: k.x, name: k.id.name, price: k.id.price || k.tag.price, t: now }
                       : { row: k.row, x: k.x, name: null, price: k.tag.price, t: now };
  }
  if (LOC.last && now - LOC.last.t < 3000) {
    const s = LOC.last, tt = targetTag(t);
    const dr = t.row - s.row;
    if (s.x === null) {                                     // we know the shelf, not yet where along it
      const shelves = dr === 0 ? 'It\'s on this shelf' : `Go ${Math.abs(dr)} ${Math.abs(dr) > 1 ? 'shelves' : 'shelf'} ${dr > 0 ? 'down ⬇' : 'up ⬆'}`;
      say(`<b>${t.name}</b><br>${shelves}<br>Slowly move along it so I can see more price tags<small>You're at: ${shelfName(s.row)}</small>`);
      return { dir: 0, dr };
    }
    const dx = (tt ? tt.x : t.x) - s.x;     // compare tag with tag: same ruler
    const side = Math.abs(dx) < HERE_X ? '' : (dx > 0 ? 'right ➜' : '⬅ left');
    const far = Math.abs(dx) < HERE_X ? '' : Math.abs(dx) < 0.15 ? 'a little ' : Math.abs(dx) < 0.4 ? '' : 'further ';
    const shelves = dr === 0 ? 'on this shelf' : `${Math.abs(dr)} ${Math.abs(dr) > 1 ? 'shelves' : 'shelf'} ${dr > 0 ? 'down ⬇' : 'up ⬆'}`;
    let line;
    if (!side && dr === 0) line = 'Very close — look at the tags around here';
    else if (!side) line = `Straight ${dr > 0 ? 'below ⬇' : 'above ⬆'} you, ${shelves}`;
    else line = `Go ${far}${side}, ${shelves}`;
    const at = `${s.price.includes('/') ? s.price : '$' + s.price} tag` + (s.name ? ` (${s.name})` : '') + `, ${shelfName(s.row)}`;
    say(`<b>${t.name}</b><br>${line}<small>You're at: ${at}</small>`);
    return { dir: Math.abs(dx) < HERE_X ? 0 : Math.sign(dx), dr };
  }
  const seenPrices = [...new Set(tags.filter(x => x.price && x.miss <= 2).map(x => x.price))];
  if (seenPrices.length) {
    const p = seenPrices.map(x => x.includes('/') ? x : '$' + x).join(', ');
    say(`<b>${t.name}</b><br>I see ${p}, but that's on more than one shelf.<br>Move along slowly so I can see the tags next to it`);
    return null;
  }
  if (!USE_PHOTOS) { say(`Looking for <b>${t.name}</b><br>Point at the price tags on the shelf`); return null; }
  // 2) fall back to recognising product photos
  if (FIND.found && now - FIND.found.t < 1200) {
    say(`<b>${t.name}</b> is right here ✓` + (t.price ? `<br>${t.price}` : ''));
    return { here: true };
  }
  const s = FIND.seen && now - FIND.seen.t < 2500 ? FIND.seen.item : null;
  if (!s) { say(`Looking for <b>${t.name}</b><br>Point at the products on the shelf`); return null; }
  const dx = t.x - s.x, dr = t.row - s.row;
  const side = Math.abs(dx) < HERE_X ? '' : (dx > 0 ? 'right ➜' : '⬅ left');
  const far = Math.abs(dx) < HERE_X ? '' : Math.abs(dx) < 0.15 ? 'a little ' : Math.abs(dx) < 0.4 ? '' : 'further ';
  const shelves = dr === 0 ? 'on this shelf' : `${Math.abs(dr)} ${Math.abs(dr) > 1 ? 'shelves' : 'shelf'} ${dr > 0 ? 'down ⬇' : 'up ⬆'}`;
  let line;
  if (!side && dr === 0) line = 'Very close — look around here';
  else if (!side) line = `Straight ${dr > 0 ? 'below ⬇' : 'above ⬆'} you, ${shelves}`;
  else line = `Go ${far}${side}, ${shelves}`;
  say(`<b>${t.name}</b><br>${line}<small>You're at: ${s.name}</small>`);
  return { dir: Math.abs(dx) < HERE_X ? 0 : Math.sign(dx), dr };
}

function drawFound(ctx, q, now) {
  const pulse = 0.5 + 0.5 * Math.sin(now / 180);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.strokeStyle = `rgba(255,214,0,${0.6 + 0.4 * pulse})`;
  ctx.lineWidth = 6 + 4 * pulse;
  ctx.shadowColor = '#ffd600'; ctx.shadowBlur = 18;
  ctx.beginPath(); q.forEach((p, i) => i ? ctx.lineTo(...p) : ctx.moveTo(...p)); ctx.closePath(); ctx.stroke();
  ctx.restore();
}
function drawTagHere(ctx, q, now) {
  const bounce = 8 * Math.sin(now / 150);
  const top = Math.min(...q.map(p => p[1])), cx = q.reduce((a, p) => a + p[0], 0) / 4;
  const w = Math.max(...q.map(p => p[0])) - Math.min(...q.map(p => p[0]));
  ctx.save();
  ctx.strokeStyle = '#ffd600'; ctx.lineWidth = 6; ctx.shadowColor = '#ffd600'; ctx.shadowBlur = 14;
  ctx.beginPath(); q.forEach((p, i) => i ? ctx.lineTo(...p) : ctx.moveTo(...p)); ctx.closePath(); ctx.stroke();
  const s = Math.max(18, w * 0.35), y = top - 12 - s + bounce;
  ctx.fillStyle = '#ffd600'; ctx.beginPath();
  ctx.moveTo(cx - s / 2, y); ctx.lineTo(cx + s / 2, y); ctx.lineTo(cx, y + s * 0.8); ctx.closePath(); ctx.fill();
  ctx.restore();
}
function drawUpDown(ctx, dr, W, H, now) {
  if (!dr) return;
  const s = Math.min(W, H) * 0.09, cx = W / 2, phase = (now / 600) % 1;
  ctx.save();
  for (let k = 0; k < 3; k++) {
    const a = Math.max(0, 1 - Math.abs(((phase + k / 3) % 1) - 0.5) * 2);
    const y = dr > 0 ? H * 0.70 + k * s * 0.7 : H * 0.30 - k * s * 0.7;
    ctx.globalAlpha = 0.35 + 0.65 * a;
    ctx.fillStyle = '#22e36b'; ctx.strokeStyle = 'rgba(0,40,10,.9)'; ctx.lineWidth = 3;
    ctx.beginPath();
    const d = dr > 0 ? 1 : -1;
    ctx.moveTo(cx - s, y); ctx.lineTo(cx, y + d * s * 0.6); ctx.lineTo(cx + s, y);
    ctx.lineTo(cx + s, y - d * s * 0.3); ctx.lineTo(cx, y + d * s * 0.3); ctx.lineTo(cx - s, y - d * s * 0.3);
    ctx.closePath(); ctx.fill(); ctx.stroke();
  }
  ctx.restore();
}

// ---------- geometry helpers ----------
// Homography mapping 4 src points -> 4 dst points (solves the 8x8 system).
function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  for (let c = 0; c < 8; c++) {           // Gaussian elimination with pivoting
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    if (Math.abs(A[c][c]) < 1e-12) return null;
    for (let r = c + 1; r < 8; r++) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const h = new Array(8);
  for (let r = 7; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < 8; k++) s -= A[r][k] * h[k];
    h[r] = s / A[r][r];
  }
  return [...h, 1];
}
function project(H, u, v) {
  const w = H[6] * u + H[7] * v + H[8];
  return [(H[0] * u + H[1] * v + H[2]) / w, (H[3] * u + H[4] * v + H[5]) / w];
}
const UNIT = [[0, 0], [1, 0], [1, 1], [0, 1]];

// A tidy rectangle for drawing: arrows reach well outside the tag, so drawing them through the
// tag's own 4 corners blows up any small corner error into a long slanted "beam".
// Keep the tag's centre, size and a small tilt (shelves are level), drop the perspective.
function cleanRect(q) {
  const d = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const w = (d(q[0], q[1]) + d(q[3], q[2])) / 2, h = (d(q[0], q[3]) + d(q[1], q[2])) / 2;
  if (w < 4 || h < 2) return null;
  const sides = [d(q[0], q[1]), d(q[3], q[2]), d(q[0], q[3]), d(q[1], q[2])];
  if (Math.max(sides[0], sides[1]) > 1.6 * Math.min(sides[0], sides[1]) ||
      Math.max(sides[2], sides[3]) > 1.8 * Math.min(sides[2], sides[3])) return null;   // badly skewed: skip this frame
  const a1 = Math.atan2(q[1][1] - q[0][1], q[1][0] - q[0][0]), a2 = Math.atan2(q[2][1] - q[3][1], q[2][0] - q[3][0]);
  const ang = Math.max(-0.26, Math.min(0.26, (a1 + a2) / 2));          // at most ~15° of tilt
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  const ux = [Math.cos(ang) * w / 2, Math.sin(ang) * w / 2], uy = [-Math.sin(ang) * h / 2, Math.cos(ang) * h / 2];
  return [[cx - ux[0] - uy[0], cy - ux[1] - uy[1]], [cx + ux[0] - uy[0], cy + ux[1] - uy[1]],
          [cx + ux[0] + uy[0], cy + ux[1] + uy[1]], [cx - ux[0] + uy[0], cy - ux[1] + uy[1]]];
}

function orderCorners(p) {             // TL, TR, BR, BL
  const s = p.map(q => q[0] + q[1]), d = p.map(q => q[1] - q[0]);
  const at = (arr, fn) => p[arr.indexOf(fn(...arr))];
  return [at(s, Math.min), at(d, Math.min), at(s, Math.max), at(d, Math.max)];
}
const centroid = c => [(c[0][0] + c[1][0] + c[2][0] + c[3][0]) / 4, (c[0][1] + c[1][1] + c[2][1] + c[3][1]) / 4];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// ---------- tag screen detection (tagdetect.js) ----------
// The four candidate passes are split over two frames to keep the camera smooth.
let tagDet = null, passFlip = 0;
const PASS_SETS = [['edges', 'bright31'], ['edgesLow', 'bright61']];
function detect(rgba, gray) {
  if (!tagDet) tagDet = createTagDetector(cv);
  passFlip ^= 1;
  return tagDet.detect(rgba, gray, PASS_SETS[passFlip]);
}

// ---------- price reading (pricereader.js) ----------
// Each tracked tag is read a few times from the full-resolution camera frame; a price counts once
// the same reading comes up twice. A box that never gives a price, even up close, isn't a tag.
const READS_PER_FRAME = 2, REREAD_MS = 1500, NOT_TAG_TRIES = 10, NOT_TAG_MIN_W = 70;
let priceReader = null, digitsJson = null;
const rcan = document.createElement('canvas'), rctx = rcan.getContext('2d', { willReadFrequently: true });
fetch('data/digits.json').then(r => r.json()).then(j => { digitsJson = j; }).catch(e => console.warn('digits', e));

function readPrices(now) {
  if (!digitsJson) return;
  if (!priceReader) priceReader = createPriceReader(cv, digitsJson);
  const vw = cam.videoWidth, k = vw / PROC_W;
  const due = tags.filter(t => t.miss === 0 && (!t.price ? now - (t.lastRead || 0) > 120 : now - t.lastRead > REREAD_MS))
    .sort((a, b) => (!!a.price - !!b.price) || (a.lastRead || 0) - (b.lastRead || 0))
    .slice(0, READS_PER_FRAME);
  const t0 = performance.now();
  for (const t of due) {
    if (performance.now() - t0 > 20) break;               // keep the camera smooth: at most ~20 ms of reading a frame
    t.lastRead = now;
    const q = t.raw.map(([x, y]) => [x * k, y * k]);       // this frame's detection, not the smoothed box
    const xs = q.map(p => p[0]), ys = q.map(p => p[1]);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
    const bx = Math.max(0, Math.floor(Math.min(...xs) - 0.1 * w)), by = Math.max(0, Math.floor(Math.min(...ys) - 0.1 * h));
    const bw = Math.min(cam.videoWidth - bx, Math.ceil(w * 1.2)), bh = Math.min(cam.videoHeight - by, Math.ceil(h * 1.2));
    if (bw < 8 || bh < 4) continue;
    const s = Math.min(1, 480 / bw);                       // keep the read crop small
    const cw = Math.round(bw * s), ch = Math.round(bh * s);
    if (rcan.width !== cw || rcan.height !== ch) { rcan.width = cw; rcan.height = ch; }
    rctx.drawImage(cam, bx, by, bw, bh, 0, 0, cw, ch);
    const m = cv.matFromImageData(rctx.getImageData(0, 0, cw, ch));
    let r = null;
    try { r = priceReader.read(m, q.map(([x, y]) => [(x - bx) * s, (y - by) * s])); } catch (e) { console.warn(e); }
    m.delete();
    t.tries = (t.tries || 0) + 1;
    t.wv = w;
    if (r && t.recheck) {
      t.recheck = false;
      if (r.price !== t.price && !t.price.endsWith(r.price)) {          // a different tag took its place
        if (LOC.loc) LOC.loc.forget(t.id);
        t.id = ++nextTagId; t.votes = null; t.price = null; t.tries = 0;
      }
    }
    if (r) {
      t.votes = t.votes || {};
      // ".99" and "3.99" are the same tag with the first digit cut off: count it for the longer one
      let key = r.price;
      const longer = Object.keys(t.votes).find(k => k.length > key.length && k.endsWith(key));
      if (longer) key = longer;
      for (const k of Object.keys(t.votes)) if (key.length > k.length && key.endsWith(k)) { t.votes[key] = (t.votes[key] || 0) + t.votes[k]; delete t.votes[k]; }
      t.votes[key] = (t.votes[key] || 0) + 1;
      const ranked = Object.entries(t.votes).sort((a, b) => b[1] - a[1]);
      const [p1, n1] = ranked[0], n2 = ranked[1] ? ranked[1][1] : 0;
      if (n1 >= 2 && n1 >= 2 * n2) t.price = p1;
    }
    t.notTag = !t.votes && t.tries >= NOT_TAG_TRIES && w >= NOT_TAG_MIN_W;
  }
}

// ---------- where am I? (localize.js: matches the prices in view against the aisle's tag map) ----------
let nextTagId = 0;
const LOC = { loc: null, lastRun: 0, last: null };     // last: {row, x, name, price, t} newest known spot
fetch('data/aisle10-tags.json', { cache: 'no-cache' }).then(r => r.json())
  .then(j => { LOC.loc = createLocalizer(j); }).catch(e => console.warn('tag map', e));

function localize(now) {
  if (!LOC.loc || now - LOC.lastRun < 100) return;
  LOC.lastRun = now;
  const live = tags.filter(t => t.price && !t.notTag && t.miss <= 2);
  const ghosts = tags.filter(t => t.price && isGhost(t) &&
    !live.some(l => dist(centroid(l.c), centroid(t.c)) < PROC_W * 0.08));
  const obs = live.concat(ghosts).map(t => {
    const c = centroid(t.c), ys = t.c.map(p => p[1]);
    return { id: t.id, price: t.price, cx: c[0], cy: c[1], h: Math.max(...ys) - Math.min(...ys) };
  });
  LOC.loc.observe(obs, PROC_W);
}
// a visible tag we're fairly sure about: {tag, id: map entry}
function knownTags() {
  if (!LOC.loc) return [];
  const out = [];
  for (const t of tags) {
    if (!t.price || t.miss > 2) continue;
    const id = LOC.loc.identity(t.id);
    if (!id || id.weight < 1) continue;
    if (id.share >= 0.6) out.push({ tag: t, id, exact: true, row: id.row, x: id.x });
    else if (id.rowShare >= 0.8 && id.xStd <= 0.15) out.push({ tag: t, id, exact: false, row: id.topRow, x: id.xMean });
    else if (id.rowShare >= 0.8) out.push({ tag: t, id, exact: false, row: id.topRow, x: null });   // shelf known, spot not yet
  }
  return out;
}

// ---------- tracking: match detections to known tags and smooth ----------
// ---------- camera motion (dead reckoning) ----------
// How far the picture slid since the last frame: a patch of the last frame (shrunk 8x) is looked
// for in this one. Lets tags that left the screen keep a believable position for a few seconds.
const MOT = { prev: null, small: null, res: null, S: 8 };
function cameraMotion(gray) {
  if (!MOT.small) { MOT.small = new cv.Mat(); MOT.res = new cv.Mat(); }
  const S = MOT.S, sw = Math.round(gray.cols / S), sh = Math.round(gray.rows / S);
  cv.resize(gray, MOT.small, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA);
  let out = [0, 0];
  if (MOT.prev && MOT.prev.cols === sw && MOT.prev.rows === sh) {
    const ix = Math.round(sw * 0.2), iy = Math.round(sh * 0.2);
    const tpl = MOT.prev.roi(new cv.Rect(ix, iy, sw - 2 * ix, sh - 2 * iy));
    cv.matchTemplate(MOT.small, tpl, MOT.res, cv.TM_CCOEFF_NORMED);
    const mm = cv.minMaxLoc(MOT.res);
    tpl.delete();
    if (mm.maxVal > 0.5) {
      // sub-pixel: fit a parabola through the peak and its neighbours
      const R = MOT.res, W2 = R.cols, H2 = R.rows, x = mm.maxLoc.x, y = mm.maxLoc.y, at = (a, b) => R.data32F[b * W2 + a];
      let fx = 0, fy = 0;
      if (x > 0 && x < W2 - 1) { const l = at(x - 1, y), c = at(x, y), r = at(x + 1, y), d = l - 2 * c + r; if (d < 0) fx = 0.5 * (l - r) / d; }
      if (y > 0 && y < H2 - 1) { const u = at(x, y - 1), c = at(x, y), b = at(x, y + 1), d = u - 2 * c + b; if (d < 0) fy = 0.5 * (u - b) / d; }
      out = [(x + fx - ix) * S, (y + fy - iy) * S];
    }
  }
  if (!MOT.prev) MOT.prev = new cv.Mat();
  MOT.small.copyTo(MOT.prev);
  return out;
}

// A tag we've read and placed stays around as a "ghost" for a while after it leaves the screen,
// carried along with the camera motion. So a 2/$4 seen just above where a 3.99 went off-screen
// is still known to be on the shelf above the 3.99.
const GHOST_MS = Q.get('noghost') ? 0 : 5000;
const isGhost = t => t.miss > KEEP_FRAMES;

function update(dets, motion, now) {
  const [mx, my] = motion || [0, 0];
  for (const t of tags) t.c = t.c.map(([x, y]) => [x + mx, y + my]);   // predict: everything slides with the camera
  // live tags pick their detections first, ghosts only take what's left and only if it's very close
  tags.sort((a, b) => isGhost(a) - isGhost(b));
  const used = new Set();
  for (const t of tags) {
    const ct = centroid(t.c), ghost = isGhost(t);
    let best = -1, bd = PROC_W * (ghost ? 0.06 : 0.25);
    dets.forEach((d, i) => { if (!used.has(i)) { const dd = dist(centroid(d), ct); if (dd < bd) { bd = dd; best = i; } } });
    if (best >= 0) {
      used.add(best);
      const d = dets[best];
      if (!ghost && bd > PROC_W * 0.08) {                    // jumped: probably another tag, start over
        t.votes = null; t.price = null; t.tries = 0; t.notTag = false;
        if (LOC.loc) LOC.loc.forget(t.id); t.id = ++nextTagId;
      }
      if (ghost) t.recheck = true;                           // back on screen: its next reading must agree
      t.c = ghost ? d.map(p => p.slice()) : t.c.map((p, k) => [p[0] + SMOOTH * (d[k][0] - p[0]), p[1] + SMOOTH * (d[k][1] - p[1])]);
      t.raw = d;
      t.miss = 0; t.age++; t.seen = now;
    } else t.miss++;
  }
  const W = PROC_W, H = proc.height;
  tags = tags.filter(t => {
    if (t.miss <= KEEP_FRAMES) return true;
    if (!t.price || t.notTag || now - (t.seen || 0) > GHOST_MS) return false;       // only read tags become ghosts
    const [cx, cy] = centroid(t.c);
    return cx > -1.5 * W && cx < 2.5 * W && cy > -1.5 * H && cy < 2.5 * H;           // drop once far off-screen
  });
  // merge live tags that drifted onto the same spot (keep the fresher one); ghosts don't merge
  tags.sort((a, b) => a.miss - b.miss || b.age - a.age);
  tags = tags.filter((t, i) => isGhost(t) || !tags.slice(0, i).some(o => !isGhost(o) && dist(centroid(o.c), centroid(t.c)) < PROC_W * 0.12));
  dets.forEach((d, i) => { if (!used.has(i)) tags.push({ id: ++nextTagId, c: d.map(p => p.slice()), raw: d, miss: 0, age: 1, seen: now }); });
}

// ---------- drawing ----------
function drawArrows(ctx, H, t, alphaTag) {
  // big chevrons beside the tag, along the shelf edge
  band(ctx, H, t, alphaTag, -1.4, 2.4, 0.18, 0.82, 0.32, 0.15, 0.07, true);
  // small chevrons just under the tag, so the direction shows even up close
  band(ctx, H, t, alphaTag, 0.0, 1.0, 1.14, 1.46, 0.16, 0.08, 0.035, false);
}
function band(ctx, H, t, alphaTag, uMin, uMax, v0, v1, spacing, cw, cth, skipTag) {
  const off = ((t * ARROW_SPEED) % spacing) * dir;
  const vm = (v0 + v1) / 2;
  for (let k = -16; k <= 16; k++) {
    const u0 = 0.5 + k * spacing + off;
    if (u0 < uMin || u0 > uMax) continue;
    if (skipTag && u0 > -0.12 && u0 < 1.12) continue;   // keep the price itself visible
    const edge = Math.min(u0 - uMin, uMax - u0);           // fade at the ends
    const a = Math.min(1, edge / (spacing * 1.2)) * alphaTag;
    if (a <= 0.02) continue;
    const w = cw * dir, th = cth * dir;
    const shape = [[u0 - w / 2, v0], [u0 + w / 2, vm], [u0 - w / 2, v1], [u0 - w / 2 - th, v1], [u0 + w / 2 - th, vm], [u0 - w / 2 - th, v0]];
    ctx.beginPath();
    shape.forEach(([u, v], i) => { const [x, y] = project(H, u, v); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.closePath();
    ctx.globalAlpha = a;
    ctx.fillStyle = '#22e36b'; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(0,40,10,.9)'; ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function loop(now) {
  if (!running) return;
  requestAnimationFrame(loop);
  const vw = cam.videoWidth, vh = cam.videoHeight;
  if (!vw || !vh) return;

  // canvas sizes
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.round(innerWidth * dpr), Hh = Math.round(innerHeight * dpr);
  if (view.width !== W || view.height !== Hh) { view.width = W; view.height = Hh; }
  const pw = PROC_W, ph = Math.round(PROC_W * vh / vw);
  if (proc.width !== pw || proc.height !== ph) { proc.width = pw; proc.height = ph; }

  // draw camera frame (cover-fit)
  const sc = Math.max(W / vw, Hh / vh), ox = (W - vw * sc) / 2, oy = (Hh - vh * sc) / 2;
  vctx.drawImage(cam, ox, oy, vw * sc, vh * sc);

  // vision
  pctx.drawImage(cam, 0, 0, pw, ph);
  const img = pctx.getImageData(0, 0, pw, ph);
  const rgba = cv.matFromImageData(img), gray = new cv.Mat();
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  const motion = cameraMotion(gray);
  const res = detect(rgba, gray);
  if (USE_PHOTOS && !(LOC.last && now - LOC.last.t < 2000)) recognise(gray, now);   // photos only if asked for, and only when the tags can't tell us
  rgba.delete(); gray.delete();
  update(res.tags, motion, now);
  readPrices(now);
  localize(now);

  // map processing coords -> screen coords
  const k = (vw / pw) * sc;
  const toView = p => [p[0] * k + ox, p[1] * k + oy];

  const t = now / 1000;
  let shown = 0;
  let g = null, foundQ = null, hereTag = null;
  if (FIND.target) {
    g = guidance(now);
    if (g && g.dir !== undefined && g.dir !== 0) dir = g.dir;
    if (g && g.hereTrack) hereTag = g.hereTrack;
    else if (g && g.here && FIND.found) {
      foundQ = FIND.found.quad.map(toView);
      // the target's price tag: the nearest tag just below the product
      const fx = foundQ.reduce((a, p) => a + p[0], 0) / 4;
      const fyB = Math.max(...foundQ.map(p => p[1])), fyT = Math.min(...foundQ.map(p => p[1]));
      let bestD = Infinity;
      for (const tag of tags) {
        if (tag.age < 2) continue;
        const c = centroid(tag.c.map(toView));
        if (c[1] < fyT + (fyB - fyT) * 0.5) continue;           // must be below the middle of the product
        const d = Math.abs(c[0] - fx) + Math.max(0, c[1] - fyB) * 0.5;
        if (d < bestD && d < W * 0.35) { bestD = d; hereTag = tag; }
      }
    }
  }
  for (const tag of tags) {
    if (isGhost(tag)) {                      // off-screen memory: only shown in debug, as a dashed box
      if (debug) {
        const q = tag.c.map(toView); vctx.save(); vctx.setLineDash([6, 6]); vctx.strokeStyle = 'rgba(120,200,255,.9)'; vctx.lineWidth = 2;
        vctx.beginPath(); q.forEach((p, i) => i ? vctx.lineTo(...p) : vctx.moveTo(...p)); vctx.closePath(); vctx.stroke(); vctx.restore();
      }
      continue;
    }
    if (tag.age < 2) continue;               // need 2 sightings before showing (fewer false hits)
    if (tag.notTag) {                        // never gave a price even up close: packaging, not a tag
      if (debug) {
        const q = tag.c.map(toView); vctx.strokeStyle = 'rgba(160,160,160,.8)'; vctx.lineWidth = 2; vctx.beginPath();
        q.forEach((p, i) => i ? vctx.lineTo(...p) : vctx.moveTo(...p)); vctx.closePath(); vctx.stroke();
      }
      continue;
    }
    const q = tag.c.map(toView);
    const rq = cleanRect(q);
    const Hm = rq && homography(UNIT, rq);
    // arrows only on boxes that gave a real price; anything else (car dashboards, packaging) stays bare
    const showArrows = !!Hm && !!tag.price;
    const alpha = tag.miss <= 2 ? 1 : Math.max(0, 1 - (tag.miss - 2) / (KEEP_FRAMES - 2));   // passes alternate, so a 1-2 frame gap is normal
    if (FIND.target) {
      if (tag === hereTag) drawTagHere(vctx, rq || q, now);
      else if (showArrows && g && g.dir) drawArrows(vctx, Hm, t, alpha * (g.here ? 0.3 : 1));
    } else if (showArrows) drawArrows(vctx, Hm, t, alpha);
    if (showArrows || tag === hereTag) shown++;
    if (debug) {
      vctx.strokeStyle = tag.price ? '#22e36b' : '#ffb000'; vctx.lineWidth = 3; vctx.beginPath();
      q.forEach((p, i) => i ? vctx.lineTo(...p) : vctx.moveTo(...p)); vctx.closePath(); vctx.stroke();
      let label = tag.price ? (tag.price.includes('/') ? tag.price : '$' + tag.price) : (tag.votes ? Object.keys(tag.votes).join(' ') + '?' : 'reading…');
      const idn = tag.price && LOC.loc ? LOC.loc.identity(tag.id) : null;
      if (idn) label += `  s${idn.row}#${idn.idx + 1} ${Math.round(idn.share * 100)}%`;
      const lx = Math.min(...q.map(p => p[0])), ly = Math.min(...q.map(p => p[1])) - 8;
      vctx.font = `bold ${Math.round(16 * Math.min(2, window.devicePixelRatio || 1))}px system-ui, sans-serif`;
      vctx.lineWidth = 4; vctx.strokeStyle = 'rgba(0,0,0,.8)'; vctx.strokeText(label, lx, ly);
      vctx.fillStyle = tag.price ? '#7dffad' : '#ffd27a'; vctx.fillText(label, lx, ly);
    }
  }
  if (foundQ) drawFound(vctx, foundQ, now);
  if (g && !g.here && g.dr) drawUpDown(vctx, g.dr, W, Hh, now);
  if (debug) {
    vctx.strokeStyle = 'rgba(255,60,60,.7)'; vctx.lineWidth = 1;
    for (const r of res.rejected) {
      const q = r.map(toView); vctx.beginPath();
      q.forEach((p, i) => i ? vctx.lineTo(...p) : vctx.moveTo(...p)); vctx.closePath(); vctx.stroke();
    }
    const dt = now - lastT; lastT = now; fps = fps * 0.9 + (1000 / Math.max(1, dt)) * 0.1;
    statusEl.textContent = `find: ${FIND.ready ? FIND.refsLoaded + ' photos, ' + FIND.ms.toFixed(0) + ' ms' : 'loading'}  tags: ${shown} (priced ${tags.filter(t => t.price).length})  ghosts: ${tags.filter(isGhost).length}  candidates: ${res.tags.length}/${res.tags.length + res.rejected.length}  ${fps.toFixed(0)} fps  cam ${vw}×${vh}`;
  }
}

loadFind();
