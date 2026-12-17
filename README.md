# Shelf Arrows AR

A browser AR test: point a phone at an electronic (e-ink) shelf price tag and green arrows slide along the shelf in the direction you pick (◀ / ▶).

- Runs entirely in the browser with OpenCV.js. No app install, nothing uploaded.
- Finds the tag's screen (grey e-ink rectangle inside a white plastic frame), then anchors the arrows to it in 3D so they follow the shelf's angle.
- **Debug** shows the detected screen outline (orange), rejected rectangles (red), and fps.

Tips: hold the phone steady for a moment to lock on; walking blur hides the tags.

## Find an item (Loblaws aisle 10 test)

Tap **Find**, pick a product, and point the phone at the shelf. The app recognises the products on screen
from their photos (`data/refs/`), looks up where you are and where the item is in `data/aisle10.json`, and shows:
- which way to go (the shelf arrows turn that way) and how many shelves up or down,
- a yellow outline on the product and a marker on its price tag once it's on screen.

The map covers only the right-hand side of aisle 10 (snacks), back end near the end cap, mapped from one
video on 2026-12-13. In the map, `row` 1 is the top shelf and `x` runs from 0 (left end) to 1 (right end).
Recognition (`recognizer.js`) runs on the page a few times a second; the product photos load the first time you search.
Prices marked `null` weren't readable in the video.

## Tag detection and price reading

- `tagdetect.js` finds e-ink tags: four candidate passes (two edge maps, two "bright patch" maps) at 720 px,
  split over two frames, convex-hull fitting for rounded corners, then a "does it look like a tag" check
  (grey and light, several separate dark marks, grey/white surroundings).
- `pricereader.js` reads the big price ("5.99", ".79", "14.99", "2/$4") from the full-resolution camera frame.
  Glyphs are matched against `data/digits.json` (digit pictures from several bold fonts at many blur levels).
  It only answers when every glyph matches well, so packaging text gives no reading rather than a wrong one.
- In the app, each tag is read a few times; a price counts once the same reading comes up twice.
  A box that never gives a price even up close (packaging text) stops getting arrows.
- Debug mode: green box + price = read; orange = still reading; grey = decided it isn't a tag.

## Where am I? (tag-price localization)

`localize.js` matches the prices in view against `data/aisle10-tags.json` (each shelf's tag prices, left to right):
screen shelves are grouped by height and kept in order, a skipped map tag costs a little, ".99" is a weak match for
"3.99", a tag may also be "not on the map", and a straight-line fit of map position vs screen position must agree
(so spacing matters, not only order). Each way of matching gets a weight; each tracked tag collects those weights
as votes for which map tag it is, and the votes carry over between frames. Find mode uses the recognised tags
first (the target's own tag gets the bouncing marker) and only falls back to product photos when no tag is known.

Price reading uses two ways of cutting out the print: a local-mean threshold, and a morphological black-hat
(closing minus image), which ignores the big brightness step between the grey screen and the white holder —
that step is what used to swallow the first digit ("3.99" read as ".99").
