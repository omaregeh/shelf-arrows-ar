// E-ink shelf tag detector (OpenCV.js). Works in the browser and in Node.
//
// 1. Find candidate rectangles four ways: two edge maps (normal + low contrast) and two
//    "bright patch" maps (the light-grey screen stands out from the dark shelf rail).
//    Rounded tag corners are handled by fitting the convex hull with a loosening tolerance.
// 2. Keep a candidate only if it looks like a tag when straightened:
//    grey (not colourful) and light, with several separate dark marks (digits, text, barcode),
//    sitting on grey/white surroundings (the holder and rail), not on a colourful bag.
//
//   const det = createTagDetector(cv);
//   const { tags, rejected } = det.detect(rgbaMat, grayMat, passes)   // tags: [[x,y] x4] TL,TR,BR,BL
//   passes: which candidate maps to run this frame (default all four); spread them over frames for speed.
'use strict';

(function (root) {
  function createTagDetector(cv, opts = {}) {
    const MIN_AREA = opts.minArea || 0.0003;   // fraction of the frame
    const MIN_W = opts.minWidth || 18;          // px in the processed frame
    const CW = 96, CH = 40;                     // straightened crop size
    const kernel3 = cv.Mat.ones(3, 3, cv.CV_8U), kernel5 = cv.Mat.ones(5, 5, cv.CV_8U);
    const dstQuad = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, CW, 0, CW, CH, 0, CH]);

    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    function order(p) {
      const s = p.map(q => q[0] + q[1]), d = p.map(q => q[1] - q[0]);
      const at = (arr, fn) => p[arr.indexOf(fn(...arr))];
      return [at(s, Math.min), at(d, Math.min), at(s, Math.max), at(d, Math.max)];
    }
    function quadArea(q) {
      let a = 0;
      for (let i = 0; i < 4; i++) a += q[i][0] * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * q[i][1];
      return Math.abs(a) / 2;
    }

    function quadsFrom(bin, W, H, out) {
      const contours = new cv.MatVector(), hier = new cv.Mat();
      cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      const minA = MIN_AREA * W * H;
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i);
        const area = cv.contourArea(c);
        if (area < minA || area > 0.2 * W * H) { c.delete(); continue; }
        const hull = new cv.Mat(); cv.convexHull(c, hull, false, true);
        const per = cv.arcLength(hull, true);
        let q = null;
        for (const eps of [0.02, 0.035, 0.05, 0.07]) {      // rounded corners need a looser fit
          const ap = new cv.Mat(); cv.approxPolyDP(hull, ap, eps * per, true);
          if (ap.rows === 4) { const d = ap.data32S; q = [[d[0], d[1]], [d[2], d[3]], [d[4], d[5]], [d[6], d[7]]]; }
          const n = ap.rows; ap.delete();
          if (n <= 4) break;
        }
        hull.delete(); c.delete();
        if (!q) continue;
        q = order(q);
        const top = dist(q[0], q[1]), bot = dist(q[3], q[2]), left = dist(q[0], q[3]), right = dist(q[1], q[2]);
        if (left + right < 1) continue;
        const aspect = (top + bot) / (left + right);
        const tilt = Math.abs(Math.atan2(q[1][1] - q[0][1], q[1][0] - q[0][0])) * 180 / Math.PI;
        if (aspect < 1.3 || aspect > 4 || tilt > 35 || top < MIN_W || top > 0.4 * W) continue;   // tags are small in the frame
        if (q.some(([x, y]) => x < 3 || y < 3 || x > W - 4 || y > H - 4)) continue;
        if (area < 0.75 * quadArea(q)) continue;
        out.push({ q, area });
      }
      contours.delete(); hier.delete();
    }

    const crop = new cv.Mat(), ringM = new cv.Mat(), rgb = new cv.Mat(), hsv = new cv.Mat(), g = new cv.Mat();
    const mask = new cv.Mat(), labels = new cv.Mat(), stats = new cv.Mat(), cents = new cv.Mat();
    function tagness(rgba, q) {
      const src = cv.matFromArray(4, 1, cv.CV_32FC2, q.flat());
      const M = cv.getPerspectiveTransform(src, dstQuad);
      cv.warpPerspective(rgba, crop, M, new cv.Size(CW, CH));
      // surroundings: grow the quad by 35% and look at the border of that crop
      const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
      const big = q.map(([x, y]) => [cx + (x - cx) * 1.35, cy + (y - cy) * 1.35]);
      const src2 = cv.matFromArray(4, 1, cv.CV_32FC2, big.flat());
      const M2 = cv.getPerspectiveTransform(src2, dstQuad);
      cv.warpPerspective(rgba, ringM, M2, new cv.Size(CW, CH), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
      src.delete(); M.delete(); src2.delete(); M2.delete();

      cv.cvtColor(ringM, rgb, cv.COLOR_RGBA2RGB); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
      let ringN = 0, ringGrey = 0;
      const hd = hsv.data;
      for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) {
        if (y >= 4 && y < CH - 4 && x >= 6 && x < CW - 6) continue;
        ringN++; if (hd[(y * CW + x) * 3 + 1] < 70) ringGrey++;
      }
      if (ringGrey / ringN <= 0.6) return false;

      cv.cvtColor(crop, rgb, cv.COLOR_RGBA2RGB); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
      cv.cvtColor(crop, g, cv.COLOR_RGBA2GRAY);
      let n = 0, grey = 0, light = 0;
      for (let y = 14; y < CH; y++) for (let x = 0; x < CW; x++) {   // lower part: name/barcode area, grey on every tag
        const i = (y * CW + x) * 3; n++;
        if (hd[i + 1] < 60) grey++;
        if (hd[i + 2] > 110) light++;
      }
      if (grey / n <= 0.75 || light / n <= 0.45) return false;
      // median grey level, then the dark marks below it
      const hist = new Uint32Array(256), gd = g.data;
      for (let i = 0; i < gd.length; i++) hist[gd[i]]++;
      let acc = 0, med = 0;
      for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= gd.length / 2) { med = v; break; } }
      const thr = med - 40;
      let dark = 0;
      const md = mask.rows === CH ? mask.data : null;
      cv.threshold(g, mask, Math.max(0, thr), 255, cv.THRESH_BINARY_INV);
      for (let i = 0; i < gd.length; i++) if (gd[i] < thr) dark++;
      const darkFrac = dark / gd.length;
      if (darkFrac <= 0.02 || darkFrac >= 0.6) return false;
      // printed text = several separate dark marks, not one hole or stripe
      const nl = cv.connectedComponentsWithStats(mask, labels, stats, cents, 8, cv.CV_32S);
      let comps = 0;
      const sd = stats.data32S;
      for (let k = 1; k < nl; k++) {
        const a = sd[k * 5 + 4];
        if (a >= 3 && a <= 0.4 * CW * CH) comps++;
      }
      return comps >= 4;
    }

    const blur = new cv.Mat(), edges = new cv.Mat(), th = new cv.Mat();
    const PASSES = ['edges', 'edgesLow', 'bright31', 'bright61'];
    function detect(rgba, gray, passes = PASSES) {
      const W = gray.cols, H = gray.rows;
      const cands = [];
      cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
      for (const p of passes) {
        if (p === 'edges' || p === 'edgesLow') {
          if (p === 'edges') cv.Canny(blur, edges, 30, 100); else cv.Canny(blur, edges, 15, 60);
          cv.dilate(edges, edges, kernel3);
          quadsFrom(edges, W, H, cands);
        } else {
          const bs = p === 'bright31' ? 31 : 61;
          cv.adaptiveThreshold(gray, th, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY, bs, -8);
          cv.morphologyEx(th, th, cv.MORPH_CLOSE, kernel5);
          quadsFrom(th, W, H, cands);
        }
      }
      // check each distinct candidate once (largest first), keep the tag-like ones
      cands.sort((a, b) => b.area - a.area);
      const tags = [], rejected = [];
      const ctr = (q) => [(q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4];
      for (const c of cands) {
        const ce = ctr(c.q);
        const near = (k) => dist(ctr(k), ce) < Math.max(12, 0.4 * dist(k[0], k[1]));
        if (tags.some(near) || rejected.some(near)) continue;
        (tagness(rgba, c.q) ? tags : rejected).push(c.q);
      }
      return { tags, rejected };
    }
    return { detect, PASSES };
  }
  if (typeof module === 'object' && module.exports) module.exports = { createTagDetector };
  else root.createTagDetector = createTagDetector;
})(typeof self !== 'undefined' ? self : this);
