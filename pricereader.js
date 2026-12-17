// Reads the big price on an e-ink shelf tag ("5.99", ".79", "14.99", "2/$4").
//
// The tag is straightened to 192x80, then each run of large print is cut into glyphs and every
// glyph is compared with digit pictures (data/digits.json, made from several bold sans fonts at
// many blur levels). A reading is only returned when every glyph matches well; packaging text,
// peg holes and blurry tags give no reading instead of a wrong one.
//
//   const pr = createPriceReader(cv, digitsJson);
//   pr.read(rgbaMat, quad)    -> { price: '5.99', score } or null      (quad: TL,TR,BR,BL in rgbaMat pixels)
'use strict';

(function (root) {
  function createPriceReader(cv, digits, opts = {}) {
    const MORPH = opts.morph || 'combo';
    const GW = digits.w, GH = digits.h, N = GW * GH;
    const raw = typeof atob === 'function'
      ? Uint8Array.from(atob(digits.data), c => c.charCodeAt(0))
      : new Uint8Array(Buffer.from(digits.data, 'base64'));
    const nT = raw.length / N, T = new Float32Array(raw.length), L = digits.labels;
    for (let t = 0; t < nT; t++) {                       // int8 -> unit-length float vectors
      let s = 0;
      for (let i = 0; i < N; i++) { const v = (raw[t * N + i] << 24) >> 24; T[t * N + i] = v; s += v * v; }
      s = Math.sqrt(s) || 1;
      for (let i = 0; i < N; i++) T[t * N + i] /= s;
    }

    const CW = 192, CH = 80;
    const dstQuad = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, CW, 0, CW, CH, 0, CH]);
    const warped = new cv.Mat(), grayS = new cv.Mat(), big = new cv.Mat(), padded = new cv.Mat();
    const inv = new cv.Mat(), th = new cv.Mat(), labels = new cv.Mat(), stats = new cv.Mat(), cents = new cv.Mat();
    const patchM = new cv.Mat(), small = new cv.Mat();
    const k3 = cv.Mat.ones(3, 3, cv.CV_8U), k5 = cv.Mat.ones(5, 5, cv.CV_8U);
    const kV = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(1, 61)), kH = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(91, 1));
    const lineM = new cv.Mat(), bhM = new cv.Mat();
    const kBH = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(31, 31));   // rectangle: OpenCV runs it as fast 1-D passes

    function feat(gm, box) {                              // glyph box -> normalised GWxGH vector
      const [x, y, w, h] = box, W = gm.cols, H = gm.rows;
      const x0 = Math.max(0, x - 1), y0 = Math.max(0, y - 1), x1 = Math.min(W, x + w + 1), y1 = Math.min(H, y + h + 1);
      const roi = gm.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0));
      const ph = y1 - y0, pw = x1 - x0, tw = Math.round(ph * GW / GH);
      if (pw < tw) {                                       // keep a thin "1" thin
        const l = Math.floor((tw - pw) / 2);
        cv.copyMakeBorder(roi, patchM, 0, 0, l, tw - pw - l, cv.BORDER_REPLICATE);
      } else roi.copyTo(patchM);
      roi.delete();
      cv.resize(patchM, small, new cv.Size(GW, GH), 0, 0, cv.INTER_AREA);
      const v = new Float32Array(N); let m = 0;
      for (let i = 0; i < N; i++) { v[i] = small.data[i]; m += v[i]; }
      m /= N; let s = 0;
      for (let i = 0; i < N; i++) { v[i] -= m; s += v[i] * v[i]; }
      s = Math.sqrt(s);
      if (s > 1e-3) for (let i = 0; i < N; i++) v[i] /= s;
      return v;
    }
    function classify(v) {
      const best = {};                                     // best similarity per class
      for (let t = 0; t < nT; t++) {
        let s = 0; const o = t * N;
        for (let i = 0; i < N; i++) s += T[o + i] * v[i];
        const c = L[t];
        if (best[c] === undefined || s > best[c]) best[c] = s;
      }
      let c1 = null, s1 = -9, s2 = -9;
      for (const c in best) {
        if (best[c] > s1) { s2 = s1; s1 = best[c]; c1 = c; } else if (best[c] > s2) s2 = best[c];
      }
      return { c: c1, sim: s1, margin: s1 - s2 };
    }

    function findLine(comps, H, W) {
      let best = null;
      const bigc = comps.filter(c => c[3] >= 0.1 * H && c[3] <= 0.8 * H && c[2] < 0.45 * W && c[2] < 1.3 * c[3]);
      for (const c of bigc) {
        const cy = c[1] + c[3] / 2;
        const line = bigc.filter(d => Math.abs(d[1] + d[3] / 2 - cy) < 0.22 * c[3] && d[3] >= 0.75 * c[3] && d[3] <= 1.33 * c[3]);
        if (line.length < 2) continue;
        line.sort((a, b) => a[0] - b[0]);
        const groups = [[line[0]]];
        for (const d of line.slice(1)) {
          const prev = groups[groups.length - 1][groups[groups.length - 1].length - 1];
          if (d[0] - (prev[0] + prev[2]) < 1.7 * c[3]) groups[groups.length - 1].push(d); else groups.push([d]);
        }
        for (const gr of groups) {
          if (gr.length < 2) continue;
          const hs = gr.map(d => d[3]).sort((a, b) => a - b);
          const hmed = hs.length % 2 ? hs[(hs.length - 1) / 2] : (hs[hs.length / 2 - 1] + hs[hs.length / 2]) / 2;
          const score = hmed * Math.sqrt(gr.length);
          if (!best || score > best.score) best = { score, gr, hmed };
        }
      }
      return best;
    }

    function readOne(gm, H, W, method) {
      const bs = Math.max(15, Math.floor(H / 3) | 1);
      if (method === 'blackhat') {
        // black-hat = closing - image: lights up thin dark strokes and ignores big brightness steps
        // (grey screen inside a white holder), which fool a plain local-mean threshold
        cv.morphologyEx(gm, bhM, cv.MORPH_BLACKHAT, kBH);
        const t = cv.threshold(bhM, th, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
        if (t < 18) cv.threshold(bhM, th, 18, 255, cv.THRESH_BINARY);
        cv.erode(th, th, k3);
      } else cv.adaptiveThreshold(gm, th, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY_INV, bs, 12);
      if (method === 'blackhat') { /* already eroded */ }
      else if (MORPH === 'erode3' || MORPH === 'combo') cv.erode(th, th, k3);
      else if (MORPH === 'open5') cv.morphologyEx(th, th, cv.MORPH_OPEN, k5);
      else if (MORPH === 'open5e') { cv.morphologyEx(th, th, cv.MORPH_OPEN, k5); cv.erode(th, th, k3); }
      else if (MORPH === 'lines') {                        // cut long thin edge lines (screen border) away from the print
        cv.morphologyEx(th, lineM, cv.MORPH_OPEN, kV); cv.subtract(th, lineM, th);
        cv.morphologyEx(th, lineM, cv.MORPH_OPEN, kH); cv.subtract(th, lineM, th);
        cv.erode(th, th, k3);
      }
      const n = cv.connectedComponentsWithStats(th, labels, stats, cents, 8, cv.CV_32S);
      const sd = stats.data32S, comps = [];
      for (let i = 1; i < n; i++) {
        const c = [sd[i * 5], sd[i * 5 + 1], sd[i * 5 + 2], sd[i * 5 + 3], sd[i * 5 + 4]];
        if (c[4] >= 4) comps.push(c);
      }
      const b = findLine(comps, H, W);
      if (!b) return null;
      let gr = b.gr; const hmed = b.hmed;
      gr = gr.filter(d => !gr.some(e => e !== d && e[0] <= d[0] && e[1] <= d[1] && e[0] + e[2] >= d[0] + d[2] && e[1] + e[3] >= d[1] + d[3]));
      const bot = Math.max(...gr.map(d => d[1] + d[3]));
      const chars = []; let minS = 9, minM = 9;
      for (const d of gr) {
        const r = classify(feat(gm, d));
        chars.push([d[0], r.c]); minS = Math.min(minS, r.sim); minM = Math.min(minM, r.margin);
      }
      // decimal point: one small blob on the baseline, in a gap between glyphs (or before the first)
      const gaps = []; for (let i = 0; i + 1 < gr.length; i++) gaps.push([gr[i][0] + gr[i][2], gr[i + 1][0]]);
      const dots = comps.filter(e => e[3] < 0.35 * hmed && e[2] < 0.4 * hmed && e[3] > 0.06 * hmed &&
        e[2] / Math.max(1, e[3]) > 0.5 && e[2] / Math.max(1, e[3]) < 2.2 && Math.abs(e[1] + e[3] - bot) < 0.3 * hmed &&
        e[0] > gr[0][0] - 0.6 * hmed && e[0] < gr[gr.length - 1][0])
        .filter(e => { const cx = e[0] + e[2] / 2; return cx < gr[0][0] || gaps.some(([a, bb]) => cx >= a - 0.15 * hmed && cx <= bb + 0.15 * hmed); });
      if (dots.length) {
        const e = dots.reduce((a, c) => Math.abs(c[1] + c[3] - bot) < Math.abs(a[1] + a[3] - bot) ? c : a);
        chars.push([e[0], '.']);
      }
      chars.sort((a, c) => a[0] - c[0]);
      let txt = chars.map(c => c[1]).join('');
      if (!txt.includes('.') && !txt.includes('/') && txt.length >= 3) txt = txt.slice(0, -2) + '.' + txt.slice(-2);   // dot lost in blur
      return { txt, minS, minM };
    }

    function readQuad(rgba, quad) {
      const src = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flat());
      const M = cv.getPerspectiveTransform(src, dstQuad);
      cv.warpPerspective(rgba, warped, M, new cv.Size(CW, CH), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
      src.delete(); M.delete();
      cv.cvtColor(warped, grayS, cv.COLOR_RGBA2GRAY);
      cv.resize(grayS, big, new cv.Size(288, 120), 0, 0, cv.INTER_CUBIC);
      // pad with the crop's own border colour so print touching the edge stays a separate blob
      const g = big.data, bw = 288, bh = 120, border = [];
      for (let x = 0; x < bw; x++) { border.push(g[x], g[(bh - 1) * bw + x]); }
      for (let y = 0; y < bh; y++) { border.push(g[y * bw], g[y * bw + bw - 1]); }
      border.sort((a, b) => a - b);
      const pv = border[border.length >> 1], pd = 14;
      cv.copyMakeBorder(big, padded, pd, pd, pd, pd, cv.BORDER_CONSTANT, new cv.Scalar(pv, pv, pv, 255));
      const H = padded.rows, W = padded.cols;
      cv.bitwise_not(padded, inv);
      let best = null;
      const methods = MORPH === 'combo' ? ['mean', 'blackhat'] : [MORPH === 'blackhat' ? 'blackhat' : 'mean'];
      const cands = [];
      for (const method of methods) {                      // two ways to cut out the print; the 2nd only if needed
        if (method === 'blackhat' && cands.some(c => c.price[0] !== '.')) break;
        for (const gm of [padded, inv]) {                  // dark print on light, then light print on dark
          const r = readOne(gm, H, W, method);
          if (!r || r.minS < 0.68 || r.minM < 0.1) continue;
          let p = null;
          if (/^\d{0,3}\.\d\d$/.test(r.txt)) p = r.txt;
          else if (/^\d\/\d{1,2}$/.test(r.txt)) p = r.txt.replace('/', '/$');
          if (p && /^[1.\/$]+$/.test(p)) p = null;         // a row of bars (barcode, shelf wires) reads as 1111
          if (p) cands.push({ price: p, score: r.minS });
        }
      }
      // a reading that is another one with a digit missing at the front (".99" vs "3.99") loses to the longer one
      const full = cands.filter(c => !cands.some(o => o.price.length > c.price.length && o.price.endsWith(c.price)));
      for (const c of full) if (!best || c.score > best.score) best = c;
      return best;
    }
    // tight box first; if that gives nothing, a slightly larger box (catches multi-buy tags cut at the edge)
    function read(rgba, quad) {
      const r = readQuad(rgba, quad);
      if (r && r.price[0] !== '.') return r;
      // nothing, or a price starting with "." (could be a real ".79", or a "3.99" whose 3 got lost):
      // look again with a slightly larger box and keep the longer reading
      const cx = quad.reduce((a, p) => a + p[0], 0) / 4, cy = quad.reduce((a, p) => a + p[1], 0) / 4;
      const r2 = readQuad(rgba, quad.map(([x, y]) => [cx + (x - cx) * 1.2, cy + (y - cy) * 1.1]));
      if (r && r2 && r2.price.length > r.price.length && r2.price.endsWith(r.price)) return r2;
      return r || r2;
    }
    return { read };
  }
  if (typeof module === 'object' && module.exports) module.exports = { createPriceReader };
  else root.createPriceReader = createPriceReader;
})(typeof self !== 'undefined' ? self : this);
