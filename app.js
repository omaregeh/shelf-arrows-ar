// Shelf Arrows AR — finds electronic shelf tag screens in the camera feed
// and draws sliding chevron arrows along the shelf, anchored to each tag.
'use strict';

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
  rgba.delete(); gray.delete();
  update(res.tags);

  // map processing coords -> screen coords
  const k = (vw / pw) * sc;
  const toView = p => [p[0] * k + ox, p[1] * k + oy];

  const t = now / 1000;
  let shown = 0;
  for (const tag of tags) {
    if (tag.age < 2) continue;               // need 2 sightings before showing (fewer false hits)
    const q = tag.c.map(toView);
    const Hm = homography(UNIT, q);
    if (!Hm) continue;
    const alpha = tag.miss === 0 ? 1 : Math.max(0, 1 - tag.miss / KEEP_FRAMES);
    drawArrows(vctx, Hm, t, alpha);
    shown++;
    if (debug) {
      vctx.strokeStyle = '#ffb000'; vctx.lineWidth = 3; vctx.beginPath();
      q.forEach((p, i) => i ? vctx.lineTo(...p) : vctx.moveTo(...p)); vctx.closePath(); vctx.stroke();
    }
  }
  if (debug) {
    vctx.strokeStyle = 'rgba(255,60,60,.7)'; vctx.lineWidth = 1;
    for (const r of res.rejected) {
      const q = r.map(toView); vctx.beginPath();
      q.forEach((p, i) => i ? vctx.lineTo(...p) : vctx.moveTo(...p)); vctx.closePath(); vctx.stroke();
    }
    const dt = now - lastT; lastT = now; fps = fps * 0.9 + (1000 / Math.max(1, dt)) * 0.1;
    statusEl.textContent = `tags: ${shown}  candidates: ${res.tags.length}/${res.tags.length + res.rejected.length}  ${fps.toFixed(0)} fps  cam ${vw}×${vh}`;
  }
}
