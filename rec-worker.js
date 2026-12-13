// Runs product recognition off the main thread so the arrows stay smooth.
'use strict';
importScripts('opencv.js', 'recognizer.js');

let cv = null, rec = null;
const pending = [];

function init(m) {
  cv = m;
  rec = self.createRecognizer(cv);
  for (const msg of pending.splice(0)) handle(msg);
  self.postMessage({ type: 'ready' });
}
const g = self.cv;
if (g instanceof Promise) g.then(init);
else if (g && g.Mat) init(g);
else g.onRuntimeInitialized = () => init(self.cv);

function handle(msg) {
  if (msg.type === 'ref') {
    const n = rec.addReference(msg.id, msg.img);
    self.postMessage({ type: 'refAdded', id: msg.id, features: n });
  } else if (msg.type === 'frame') {
    const t0 = performance.now();
    const src = cv.matFromImageData(msg.img), gray = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    const hits = rec.find(gray);
    src.delete(); gray.delete();
    self.postMessage({ type: 'hits', seq: msg.seq, hits, ms: performance.now() - t0 });
  }
}

self.onmessage = (e) => { if (!rec) pending.push(e.data); else handle(e.data); };
