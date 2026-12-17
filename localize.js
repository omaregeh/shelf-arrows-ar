// Where am I in the aisle? Works it out from the prices on the e-ink tags in view.
//
// The aisle map (data/aisle10-tags.json) lists each shelf's tag prices left to right.
// Every frame, the priced tags on screen are grouped into shelves (by height on screen) and put in
// left-to-right order, then matched against the map like lining up two strips of text:
//   - each screen shelf goes to a map shelf; stacked screen shelves go to stacked map shelves;
//   - inside a shelf the order must be kept, a skipped map tag costs a little;
//   - ".99" counts as a weak match for "3.99" (first digit lost);
//   - a straight-line fit of map position against screen position (one scale for the whole view)
//     must be good, so the spacing has to agree too, not only the order.
// Every way of matching gets a weight (good matches weigh much more), and each tracked tag
// collects those weights as votes for which map tag it is. Votes carry over from frame to frame,
// so a tag that was recognised while its neighbours were in view stays recognised on its own.
//
//   const loc = createLocalizer(tagMapJson);
//   loc.observe([{ id, price, cx, cy, h }], frameWidth)   // priced tracked tags, screen pixels
//   loc.identity(id)  -> { row, idx, x, price, name, share } or null
'use strict';

(function (root) {
  function normPrice(p) {
    if (!p) return null;
    p = String(p).trim();
    let m = p.match(/^(\d+)\s*for\s*\$\s*(\d+(?:\.\d\d)?)/i);
    if (m) return `${m[1]}/$${m[2]}`;
    m = p.replace('$', '').match(/^0?(\d*\.\d\d)$/);
    if (m) return m[1].startsWith('.') ? m[1] : m[1];
    m = p.replace('$', '').match(/^(\d+)$/);
    if (m) return m[1] + '.00';
    return p;
  }
  function priceCost(obs, map) {          // 0 = same, small = plausible, null = impossible
    if (map === null) return 1.2;         // a tag the map couldn't read: weaker than 'not on the map'
    if (obs === map) return 0;
    if (obs[0] === '.' && map.endsWith(obs)) return 0.35;     // first digit lost
    return null;
  }

  function createLocalizer(tagMap, opts = {}) {
    const rows = Object.keys(tagMap.rows).map(Number).sort((a, b) => a - b);
    const R = {};                          // row -> [{row, idx, x, price, name, key}]
    for (const r of rows) R[r] = tagMap.rows[r].map((t, idx) => ({
      row: r, idx, x: t.x, price: normPrice(t.price), name: t.name || null, key: r + ':' + idx,
    }));
    const byKey = {}; for (const r of rows) for (const t of R[r]) byKey[t.key] = t;
    const GAP = 0.45, OUT = 1.0, TEMP = opts.temp || 0.35, MEMORY = opts.memory || 0.97;
    const votes = new Map();               // track id -> {key: weight}
    let last = { hyps: 0, best: null };

    // all ways to put a screen shelf (sorted obs) onto one map shelf, keeping order
    function rowAlignments(obs, r) {
      const map = R[r], out = [];
      const pick = (i, from, acc, cost, started) => {
        if (i === obs.length) { if (started) out.push({ keys: acc.slice(), cost }); return; }
        // this tag may not be on the map at all (misread, or a tag the map never saw)
        acc.push('none'); pick(i + 1, from, acc, cost + OUT, started); acc.pop();
        for (let j = from; j < map.length; j++) {
          const c = priceCost(obs[i].price, map[j].price);
          if (c === null) continue;
          const gap = started ? (j - from) * GAP : 0;          // map tags skipped between two seen tags
          acc.push(map[j].key); pick(i + 1, j + 1, acc, cost + c + gap, true); acc.pop();
        }
      };
      pick(0, 0, [], 0, false);
      return out;
    }

    function groupRows(obs) {
      const s = obs.slice().sort((a, b) => a.cy - b.cy), groups = [];
      for (const o of s) {
        const g = groups[groups.length - 1];
        if (g && Math.abs(o.cy - g.cy) < 1.6 * Math.max(o.h, g.h)) {
          g.items.push(o); g.cy = g.items.reduce((a, b) => a + b.cy, 0) / g.items.length; g.h = Math.max(g.h, o.h);
        } else groups.push({ cy: o.cy, h: o.h, items: [o] });
      }
      for (const g of groups) g.items.sort((a, b) => a.cx - b.cx);
      return groups;
    }

    function observe(obs, W) {
      // fade old votes a little so a wrong early guess can be outvoted
      for (const [id, v] of votes) for (const k in v) { v[k] *= MEMORY; if (v[k] < 0.02) delete v[k]; }
      if (!obs.length) { last = { hyps: 0, best: null }; return; }
      const groups = groupRows(obs);
      const hyps = [];
      // screen shelf 0 (top) -> map row r0, shelf 1 -> r0+1 (a shelf in between can be hidden, allow +2)
      const rec = (gi, minRow, acc, cost) => {
        if (gi === groups.length) { hyps.push({ assign: acc.slice(), cost }); return; }
        for (let r = minRow; r <= rows[rows.length - 1] && r <= minRow + (gi === 0 ? 99 : 1); r++) {
          if (!R[r]) continue;
          const skipCost = gi === 0 ? 0 : (r - minRow) * 0.8;
          for (const al of rowAlignments(groups[gi].items, r)) {
            for (let k = 0; k < al.keys.length; k++) acc.push([groups[gi].items[k], al.keys[k]]);
            rec(gi + 1, r + 1, acc, cost + al.cost + skipCost);
            acc.length -= al.keys.length;
          }
        }
      };
      rec(0, rows[0], [], 0);
      hyps.push({ assign: obs.map(o => [o, 'none']), cost: OUT * obs.length });   // nothing in view is on the map
      if (!hyps.length) { last = { hyps: 0, best: null }; return; }

      for (const h of hyps) {
        // spacing check: map x ~ a + s * screen x, one scale for the whole view
        const pts = h.assign.filter(([, k]) => k !== 'none').map(([o, k]) => [o.cx / W, byKey[k].x]);
        const xs = pts.map(p => p[0]);
        if (pts.length >= 2 && Math.max(...xs) - Math.min(...xs) > 0.08) {
          const n = pts.length, mx = xs.reduce((a, b) => a + b, 0) / n, my = pts.reduce((a, p) => a + p[1], 0) / n;
          let sxx = 0, sxy = 0; for (const [x, y] of pts) { sxx += (x - mx) ** 2; sxy += (x - mx) * (y - my); }
          const s = sxy / sxx;
          let rss = 0; for (const [x, y] of pts) rss += (y - (my + s * (x - mx))) ** 2;
          const rms = Math.sqrt(rss / n);
          if (s <= 0) h.cost += 3;                                // left/right flipped: no
          else if (s < 0.1 || s > 2.5) h.cost += 1;               // the view can't be that narrow/wide
          h.cost += 0.5 * (rms / 0.07) ** 2;
        } else if (pts.length >= 2) {
          // tags straight above each other on screen should be close together on the map too
          const ys = pts.map(p => p[1]), spreadMap = Math.max(...ys) - Math.min(...ys);
          const spreadScr = Math.max(...xs) - Math.min(...xs);
          const over = Math.max(0, spreadMap - (2.5 * spreadScr + 0.08));
          h.cost += 0.5 * (over / 0.07) ** 2;
        }
        // memory: agreeing with what each tag was recognised as before is cheaper
        for (const [o, k] of h.assign) {
          const v = votes.get(o.id); if (!v) continue;
          const tot = Object.values(v).reduce((a, b) => a + b, 0);
          if (tot > 0.5) h.cost += 0.8 * (1 - (v[k] || 0) / tot);
        }
      }
      const minC = Math.min(...hyps.map(h => h.cost));
      let Z = 0; for (const h of hyps) { h.w = Math.exp(-(h.cost - minC) / TEMP); Z += h.w; }
      for (const h of hyps) {
        h.w /= Z;
        if (h.w < 0.005) continue;
        for (const [o, k] of h.assign) {
          let v = votes.get(o.id); if (!v) votes.set(o.id, v = {});
          v[k] = (v[k] || 0) + h.w;
        }
      }
      hyps.sort((a, b) => a.cost - b.cost);
      last = { hyps: hyps.length, best: hyps[0], second: hyps[1] || null };
    }

    function identity(id) {
      const v = votes.get(id); if (!v) return null;
      let tot = 0, bk = null, bw = 0;
      for (const k in v) { tot += v[k]; if (k !== 'none' && v[k] > bw) { bw = v[k]; bk = k; } }
      if (!bk || (v.none || 0) > bw) return null;
      // even when the exact tag is unclear (four "2/$4" tags in a row), the shelf and rough spot may be clear
      const rowW = {}; let mx = 0, on = 0;
      for (const k in v) { if (k === 'none') continue; const t = byKey[k]; rowW[t.row] = (rowW[t.row] || 0) + v[k]; mx += t.x * v[k]; on += v[k]; }
      mx /= on;
      let sd = 0; for (const k in v) if (k !== 'none') sd += v[k] * (byKey[k].x - mx) ** 2;
      const topRow = Object.keys(rowW).reduce((a, b) => rowW[b] > rowW[a] ? b : a);
      return Object.assign({ share: bw / tot, weight: tot, rowShare: rowW[topRow] / tot, topRow: +topRow, xMean: mx, xStd: Math.sqrt(sd / on) }, byKey[bk]);
    }
    function forget(id) { votes.delete(id); }
    return { observe, identity, forget, normPrice, rows: R, byKey, get last() { return last; } };
  }
  if (typeof module === 'object' && module.exports) module.exports = { createLocalizer };
  else root.createLocalizer = createLocalizer;
})(typeof self !== 'undefined' ? self : this);
