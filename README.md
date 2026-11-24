# Shelf Arrows AR

A browser AR test: point a phone at an electronic (e-ink) shelf price tag and green arrows slide along the shelf in the direction you pick (◀ / ▶).

- Runs entirely in the browser with OpenCV.js. No app install, nothing uploaded.
- Finds the tag's screen (grey e-ink rectangle inside a white plastic frame), then anchors the arrows to it in 3D so they follow the shelf's angle.
- **Debug** shows the detected screen outline (orange), rejected rectangles (red), and fps.

Tips: hold the phone steady for a moment to lock on; walking blur hides the tags.
