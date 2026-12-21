# slorod

A userscript that will (eventually) drive the car in [Slow Roads](https://slowroads.io)
by looking at the screen, the same way you do: no game internals, just pixels.

So far: grab frames from the game, find the road in them, and work out which way
to steer. It doesn't press any keys yet.

## Install

1. Install a userscript manager (Tampermonkey, Violentmonkey).
2. Add `slorod.user.js` as a new script.
3. Open slowroads.io. A small green-on-black box appears top-right.
4. Press **F8** to hide/show it.

## How it works

**Making the canvas readable.** Slow Roads renders with WebGL. By default WebGL
throws the frame away once it's on screen, so reading the canvas gives you black.
The script runs at `document-start` and patches `HTMLCanvasElement.prototype.getContext`
before the game creates its context, forcing `preserveDrawingBuffer: true`.
Now the last finished frame always stays in the canvas.

**Finding the game canvas.** Pick the first `<canvas>` on the page that isn't our
own overlay. Cache it, and look again only if it gets removed from the page.

**Capturing.** Draw the game canvas into an offscreen 160×90 canvas (the browser
does the downscaling), then `getImageData` to get raw RGBA bytes
(160 × 90 × 4 = 57,600). The 2D context is created with `willReadFrequently: true`
so it lives in CPU memory and reading pixels every frame stays cheap.

**The loop.** `requestAnimationFrame` calls `tick()` once per screen repaint,
the same clock the game draws on. It pauses on its own when the tab is hidden.
`CFG.EVERY_N` lets you capture every Nth frame instead of every frame.

**Finding the road.** The road isn't always grey (biomes, seasons, haze), and
plenty of grey things aren't road, so the colour isn't hard-coded. The camera sits
on the bonnet with the car at the screen's centre column, so the patch just above
the bonnet in the middle is always road. Each frame:

1. Find the bonnet's top edge: walk up the centre column while pixels are bonnet
   (very bright, no tint).
2. Take a 21×5 patch a couple of rows above that edge and use its **median** R, G
   and B as the road colour. The median ignores a lane marking or shadow as long
   as it covers less than half the patch.
3. Move the stored road colour 10% toward that sample, so one odd frame barely
   changes it. Samples that are suddenly very different (drove onto grass) are
   ignored, unless they keep coming for about a second.
4. Mark every pixel whose colour is close to the road colour. Tint (`R-G`, `G-B`)
   and brightness are compared separately: road and grass can be equally bright
   but differ a lot in tint, and the same road gets lighter and darker with shade.

That gives a road mask.

Then the script walks up the image row by row from the bottom, following the road:
in each row it takes the stretch of road pixels nearest to where the road was in the
row below and records its middle. A row only counts if its stretch touches (or nearly
touches) the previous position, so road-coloured patches off to the side get ignored, and the
road is still followed past the car, which splits it in two at the bottom.

**Steering error.** Average the road middle over a band of rows ahead of the car
and compare it to the middle of the screen: -1 means the road is far left, +1 far
right, 0 straight ahead.

**Debug view.** The overlay shows the captured frame at 2×, pixelated, with:
- road pixels tinted magenta
- the bonnet edge in cyan, the sample patch outlined in orange, and the current
  road colour as a swatch in the top-left corner
- the tracked road middle in red
- the look-ahead band in yellow, the screen middle in white, and the steering
  target in green

Plus stats: game vs. eye size, capture rate and time, average brightness (near 0
means black frames, so the WebGL patch failed), the road colour, the bonnet row,
how many rows of road were found, and the steering error.

`window.slorod` holds the latest `frame`, `mask`, `centers`, `err`, `hood` and `roadRef` for poking
around in the console.

## Config

In `CFG` at the top of the script:

| Key | Default | |
|---|---|---|
| `W`, `H` | 160, 90 | eye resolution |
| `EVERY_N` | 1 | capture every Nth frame |
| `TOGGLE_KEY` | `F8` | show/hide debug view |
| `SAMPLE.HALF_WIDTH`, `SAMPLE.ROWS` | 10, 5 | size of the road-colour patch |
| `SAMPLE.GAP` | 2 | rows skipped right above the bonnet |
| `SAMPLE.SMOOTH` | 0.1 | how fast the road colour follows new samples |
| `SAMPLE.MAX_JUMP`, `SAMPLE.RESET_AFTER` | 40, 60 | ignore very different samples, unless they last this many frames |
| `MATCH.TINT_TOL` | 25 | how close a pixel's tint must be to the road's |
| `MATCH.BRIGHT_TOL` | 50 | how close its brightness must be |
| `HOOD.MAX_CHROMA`, `HOOD.MIN_BRIGHT` | 12, 200 | what the bonnet looks like |
| `SCAN_TOP` | 0.42 | highest row to search (fraction of height) |
| `LOOK_TOP`, `LOOK_BOTTOM` | 0.55, 0.75 | rows used for the steering error |
| `MIN_RUN` | 3 | ignore road-coloured patches narrower than this |
| `MAX_JUMP` | 20 | how far the road can shift between rows |
| `MAX_MISSES` | 4 | rows without road before tracking stops |

Tune the tolerances by watching the magenta tint: if grass turns magenta, lower
`MATCH.TINT_TOL`; if shaded road is missing, raise `MATCH.BRIGHT_TOL`.

## Next

Press the keys: turn the steering error into left/right input.
