// Product recognizer: finds which reference product photos are visible in a
// camera frame, using ORB features (OpenCV.js). Works in the browser and in Node.
//
//   const rec = createRecognizer(cv, { features: 600 });
//   rec.addReference(id, rgbaImage)   // {data, width, height}
//   const hits = rec.find(grayMat)    // [{id, inliers, quad:[[x,y]x4], center:[x,y]}], best first
'use strict';

(function (root) {
  function createRecognizer(cv, opts = {}) {
    const FEATURES = opts.features || 600;
    const RATIO = opts.ratio || 0.78;        // Lowe ratio test
    const MIN_GOOD = opts.minGood || 10;     // good matches before trying a homography
    const MIN_INLIERS = opts.minInliers || 12;
    const orb = new cv.ORB(FEATURES);
    const refs = [];                         // {id, w, h, kp:[[x,y]], start, count}
    let train = null;                        // all reference descriptors stacked (rows)
    const owner = [];                        // row -> ref index

    function features(gray, n) {
      const det = n && n !== FEATURES ? new cv.ORB(n) : orb;
      const kp = new cv.KeyPointVector(), des = new cv.Mat(), mask = new cv.Mat();
      det.detectAndCompute(gray, mask, kp, des);
      const pts = [];
      for (let i = 0; i < kp.size(); i++) { const p = kp.get(i).pt; pts.push([p.x, p.y]); }
      kp.delete(); mask.delete();
      if (det !== orb) det.delete();
      return { pts, des };
    }

    function addReference(id, rgba) {
      const src = cv.matFromImageData(rgba), gray = new cv.Mat();
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.equalizeHist(gray, gray);
      const { pts, des } = features(gray, 500);
      src.delete(); gray.delete();
      if (des.rows === 0) { des.delete(); return 0; }
      const ri = refs.length;
      refs.push({ id, w: rgba.width, h: rgba.height, kp: pts });
      for (let i = 0; i < des.rows; i++) owner.push([ri, i]);
      if (!train) train = des;
      else {
        const vec = new cv.MatVector(); vec.push_back(train); vec.push_back(des);
        const merged = new cv.Mat(); cv.vconcat(vec, merged);
        train.delete(); des.delete(); vec.delete(); train = merged;
      }
      return pts.length;
    }

    const bf = new cv.BFMatcher(cv.NORM_HAMMING, false);

    function find(gray) {
      if (!train) return [];
      const eq = new cv.Mat(); cv.equalizeHist(gray, eq);
      const { pts, des } = features(eq);
      eq.delete();
      if (des.rows < 10) { des.delete(); return []; }
      const knn = new cv.DMatchVectorVector();
      bf.knnMatch(des, train, knn, 2);
      const byRef = new Map();
      for (let i = 0; i < knn.size(); i++) {
        const m = knn.get(i);
        if (m.size() < 2) continue;
        const a = m.get(0), b = m.get(1);
        if (a.distance < RATIO * b.distance && a.distance < 64) {
          const [ri, k] = owner[a.trainIdx];
          if (!byRef.has(ri)) byRef.set(ri, []);
          byRef.get(ri).push([refs[ri].kp[k], pts[a.queryIdx]]);
        }
      }
      knn.delete(); des.delete();
      const hits = [];
      for (const [ri, pairs] of byRef) {
        if (pairs.length < MIN_GOOD) continue;
        const r = refs[ri];
        const srcM = cv.matFromArray(pairs.length, 1, cv.CV_32FC2, pairs.flatMap(p => p[0]));
        const dstM = cv.matFromArray(pairs.length, 1, cv.CV_32FC2, pairs.flatMap(p => p[1]));
        const inl = new cv.Mat();
        const H = cv.findHomography(srcM, dstM, cv.RANSAC, 6, inl);
        let inliers = 0;
        for (let i = 0; i < inl.rows; i++) inliers += inl.data[i] ? 1 : 0;
        if (!H.empty() && inliers >= MIN_INLIERS) {
          const h = H.data64F;
          const proj = ([x, y]) => { const w = h[6] * x + h[7] * y + h[8]; return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w]; };
          const quad = [[0, 0], [r.w, 0], [r.w, r.h], [0, r.h]].map(proj);
          if (sane(quad, gray.cols, gray.rows, r)) {
            const center = proj([r.w / 2, r.h / 2]);
            hits.push({ id: r.id, inliers, quad, center });
          }
        }
        srcM.delete(); dstM.delete(); inl.delete(); H.delete();
      }
      hits.sort((a, b) => b.inliers - a.inliers);
      return hits;
    }

    // reject warped nonsense: the projected photo must stay a convex, roughly
    // right-way-up quad of plausible size
    function sane(q, W, H, r) {
      let sign = 0;
      for (let i = 0; i < 4; i++) {
        const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
        const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
        if (!isFinite(cr)) return false;
        const s = Math.sign(cr);
        if (sign && s !== sign) return false;
        sign = s;
      }
      let area = 0;
      for (let i = 0; i < 4; i++) area += q[i][0] * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * q[i][1];
      area = Math.abs(area) / 2;
      if (area < 0.01 * W * H || area > 4 * W * H) return false;
      const top = Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]);
      const left = Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1]);
      const ar = (top / left) / (r.w / r.h);
      if (ar < 0.4 || ar > 2.5) return false;
      return Math.abs(Math.atan2(q[1][1] - q[0][1], q[1][0] - q[0][0])) < 0.8;   // < ~45° roll
    }

    return { addReference, find, get count() { return refs.length; } };
  }
  if (typeof module === 'object' && module.exports) module.exports = { createRecognizer };
  else root.createRecognizer = createRecognizer;
})(typeof self !== 'undefined' ? self : this);
