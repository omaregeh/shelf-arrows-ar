// Shelf Arrows AR — finds electronic shelf tag screens in the camera feed
// and draws sliding chevron arrows along the shelf, anchored to each tag.
'use strict';
window.addEventListener('error', (e) => {
  const m = document.getElementById('loadmsg');
  if (m && document.getElementById('start').style.display !== 'none') m.textContent = 'Error: ' + (e.message || 'a file failed to load') + ' — try reloading.';
});

const PROC_W = 480;            // width the vision runs at (smaller = faster)
const SMOOTH = 0.45;           // 0..1, lower = steadier but laggier arrows
const KEEP_FRAMES = 8;         // keep a tag this many frames after losing it
const ARROW_SPEED = 0.6;       // tag-widths per second

const view = document.getElementById('view');
const vctx = view.getContext('2d');
const cam = document.getElementById('cam');
const proc = document.getElementById('proc');
const pctx = proc.getContext('2d', { willReadFrequently: true });
const statusEl = document.getElementById('status');

const Q = new URLSearchParams(location.search);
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
      video: { facingMode: { ideal: 'environment' }, width: { ideal: +(Q.get('w') || 1280) }, height: { ideal: +(Q.get('h') || 720) } }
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
  if (it) { say(`Looking for <b>${it.name}</b><br>Point at the products on the shelf`); loadRefs(); }
}
function say(html) { if (FIND.msgEl.innerHTML !== html) FIND.msgEl.innerHTML = html; }

// look for products every few hundred ms while searching
function recognise(gray, now) {
  if (!FIND.ready || !FIND.target || now - FIND.lastSent < 350) return;
  FIND.lastSent = now;
  const t0 = performance.now();
  let hits = [];
  try { hits = FIND.rec.find(gray); } catch (e) { console.warn(e); }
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
function guidance(now) {
  const t = FIND.target;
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

function orderCorners(p) {             // TL, TR, BR, BL
  const s = p.map(q => q[0] + q[1]), d = p.map(q => q[1] - q[0]);
  const at = (arr, fn) => p[arr.indexOf(fn(...arr))];
  return [at(s, Math.min), at(d, Math.min), at(s, Math.max), at(d, Math.max)];
}
const centroid = c => [(c[0][0] + c[1][0] + c[2][0] + c[3][0]) / 4, (c[0][1] + c[1][1] + c[2][1] + c[3][1]) / 4];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// ---------- tag screen detection ----------
function detect(gray) {
  const W = gray.cols, H = gray.rows, minArea = 0.003 * W * H;
  const blur = new cv.Mat(), edges = new cv.Mat(), contours = new cv.MatVector(), hier = new cv.Mat();
  const kernel = cv.Mat.ones(3, 3, cv.CV_8U);
  cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
  cv.Canny(blur, edges, 30, 100);
  cv.dilate(edges, edges, kernel);
  cv.findContours(edges, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
  const found = [], rejected = [];
  const g = gray.data;
  const px = (x, y) => {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= W || y >= H) return -1;
    return g[y * W + x];
  };
  for (let i = 0; i < contours.size(); i++) {
    const c = contours.get(i);
    const area = cv.contourArea(c);
    if (area < minArea || area > 0.5 * W * H) { c.delete(); continue; }
    const approx = new cv.Mat();
    cv.approxPolyDP(c, approx, 0.02 * cv.arcLength(c, true), true);
    if (approx.rows === 4 && cv.isContourConvex(approx)) {
      const d = approx.data32S;
      const q = orderCorners([[d[0], d[1]], [d[2], d[3]], [d[4], d[5]], [d[6], d[7]]]);
      const top = dist(q[0], q[1]), left = dist(q[0], q[3]), right = dist(q[1], q[2]), bot = dist(q[3], q[2]);
      const aspect = (top + bot) / (left + right);
      const tilt = Math.abs(Math.atan2(q[1][1] - q[0][1], q[1][0] - q[0][0])) * 180 / Math.PI;
      // a screen touching the frame edge is cut off, so its corners would be wrong
      const touches = q.some(([x, y]) => x < 3 || y < 3 || x > W - 4 || y > H - 4);
      let ok = !touches && aspect > 1.3 && aspect < 4 && tilt < 35;
      if (ok) {
        // e-ink screen sits inside a white plastic bezel: outside must be brighter than inside
        const Hm = homography(UNIT, q);
        const inside = [[.5, .75], [.15, .85], [.85, .85], [.5, .55]].map(([u, v]) => px(...project(Hm, u, v)));
        const outside = [[-.05, .5], [1.05, .5], [.5, 1.12], [.25, 1.12], [.75, 1.12]].map(([u, v]) => px(...project(Hm, u, v)));
        const inn = inside.filter(v => v >= 0), out = outside.filter(v => v >= 0);
        const mi = inn.reduce((a, b) => a + b, 0) / Math.max(1, inn.length);
        const mo = out.reduce((a, b) => a + b, 0) / Math.max(1, out.length);
        ok = out.length >= 2 && mo > mi + 12 && mo > 110;
      }
      (ok ? found : rejected).push({ q, area });
    }
    approx.delete(); c.delete();
  }
  blur.delete(); edges.delete(); contours.delete(); hier.delete(); kernel.delete();
  // the dilated edge gives an inner and outer contour per tag: keep one per spot
  found.sort((a, b) => b.area - a.area);
  const out = [];
  for (const f of found) {
    const ce = centroid(f.q);
    if (!out.some(o => dist(centroid(o), ce) < 20)) out.push(f.q);
  }
  return { tags: out, rejected: rejected.map(r => r.q) };
}

// ---------- tracking: match detections to known tags and smooth ----------
function update(dets) {
  const used = new Set();
  for (const t of tags) {
    const ct = centroid(t.c);
    let best = -1, bd = PROC_W * 0.25;
    dets.forEach((d, i) => { if (!used.has(i)) { const dd = dist(centroid(d), ct); if (dd < bd) { bd = dd; best = i; } } });
    if (best >= 0) {
      used.add(best);
      const d = dets[best];
      t.c = t.c.map((p, k) => [p[0] + SMOOTH * (d[k][0] - p[0]), p[1] + SMOOTH * (d[k][1] - p[1])]);
      t.miss = 0; t.age++;
    } else t.miss++;
  }
  tags = tags.filter(t => t.miss <= KEEP_FRAMES);
  // merge tags that drifted onto the same spot (keep the fresher one)
  tags.sort((a, b) => a.miss - b.miss || b.age - a.age);
  tags = tags.filter((t, i) => !tags.slice(0, i).some(o => dist(centroid(o.c), centroid(t.c)) < PROC_W * 0.12));
  dets.forEach((d, i) => { if (!used.has(i)) tags.push({ c: d.map(p => p.slice()), miss: 0, age: 1 }); });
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
  const res = detect(gray);
  recognise(gray, now);
  rgba.delete(); gray.delete();
  update(res.tags);

  // map processing coords -> screen coords
  const k = (vw / pw) * sc;
  const toView = p => [p[0] * k + ox, p[1] * k + oy];

  const t = now / 1000;
  let shown = 0;
  let g = null, foundQ = null, hereTag = null;
  if (FIND.target) {
    g = guidance(now);
    if (g && g.dir !== undefined && g.dir !== 0) dir = g.dir;
    if (g && g.here && FIND.found) {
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
    if (tag.age < 2) continue;               // need 2 sightings before showing (fewer false hits)
    const q = tag.c.map(toView);
    const Hm = homography(UNIT, q);
    if (!Hm) continue;
    const alpha = tag.miss === 0 ? 1 : Math.max(0, 1 - tag.miss / KEEP_FRAMES);
    if (FIND.target) {
      if (tag === hereTag) drawTagHere(vctx, q, now);
      else if (g && g.dir) drawArrows(vctx, Hm, t, alpha * (g.here ? 0.3 : 1));
    } else drawArrows(vctx, Hm, t, alpha);
    shown++;
    if (debug) {
      vctx.strokeStyle = '#ffb000'; vctx.lineWidth = 3; vctx.beginPath();
      q.forEach((p, i) => i ? vctx.lineTo(...p) : vctx.moveTo(...p)); vctx.closePath(); vctx.stroke();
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
    statusEl.textContent = `find: ${FIND.ready ? FIND.refsLoaded + ' photos, ' + FIND.ms.toFixed(0) + ' ms' : 'loading'}  tags: ${shown}  candidates: ${res.tags.length}/${res.tags.length + res.rejected.length}  ${fps.toFixed(0)} fps  cam ${vw}×${vh}`;
  }
}

loadFind();
