# slorod

A userscript that will (eventually) drive the car in [Slow Roads](https://slowroads.io)
by looking at the screen, the same way you do: no game internals, just pixels.

It grabs frames from the game, finds the road in them, works out which way to
steer, and drives: steering with the mouse, throttle and brakes with the arrow keys.

## What it looks like

![The autopilot driving in summer, with the debug overlay](paper/figures/summer.jpg)

The overlay (top right) shows what the script sees: the 160×90 frame with the
detected road in magenta, lane markings in yellow, the steering target in
green and the bonnet edge in cyan. Below that are the bird's-eye view with the
fitted road curve, and RoadNet's own prediction.

| Autumn | Winter | Night |
|---|---|---|
| ![autumn](paper/figures/autumn.jpg) | ![winter](paper/figures/winter.jpg) | ![night](paper/figures/night.jpg) |

## RoadNet architecture

![RoadNet architecture, with a recorded frame going through it](paper/figures/architecture.png)

A 49,892-weight encoder-decoder (about 200 KB) that takes an 80×48 frame:

- **Encoder:** depthwise-separable convolutions down to 10×6.
- **Context:** pyramid pooling at three scales.
- **Decoder:** gated skip connections back up to 80×48.
- **Heads:** three outputs: road area, lane lines, and steering error with bend.

It's trained on frames labelled automatically by the OpenCV pipeline, and runs
in the browser in about 17 ms per frame. The bottom row of the figure shows
one recorded frame, RoadNet's predictions for it, and the OpenCV labels it
learned from. Training details and results are in [the paper](paper/paper.pdf).

## Install

1. Install a userscript manager (Tampermonkey, Violentmonkey).
2. Add `slorod.user.js` as a new script. It pulls in OpenCV.js (~10 MB) with
   `@require`; Tampermonkey downloads it once and caches it.
3. Open slowroads.io. A small green-on-black box appears top-right. For the
   first few seconds it says `plain (OpenCV loading)`, then `OpenCV 1.2ms`.
4. In the game: **Settings → Controls → Mouse → Enable mouse control**. The
   script steers through it.
5. Press **F8** to hide/show the box.
6. Press **F9** to turn the autopilot on or off. It starts off. While it drives,
   keep the mouse off the game and your hands off the arrow keys, or your input
   and its input mix.

## Code layout

The code lives in `src/`, one file per job. Each file is a self-contained
block that adds one module to a shared object and uses only what the modules
above it export.

| File | Job |
|---|---|
| `src/config.js` | every setting, with what was measured to pick it |
| `src/capture.js` | keep WebGL frames readable, find the game canvas, shrink frames to 160×90 |
| `src/vision/hood.js` | find the bonnet edge and the road sample patch above it |
| `src/vision/plain.js` | hand-written road detector (used while OpenCV loads) |
| `src/vision/opencv.js` | OpenCV road detector and the bird's-eye bend measure |
| `src/vision/track.js` | follow the road up the frame; steering error, sight distance |
| `src/control.js` | mouse steering, pedal keys, target speed |
| `src/overlay.js` | the debug view |
| `src/main.js` | the per-frame loop that wires them together |

`node build.js` writes two userscripts from `src/`:

- `slorod.user.js`: everything in one file, to install or share. Don't edit it.
- `dev-loader.user.js`: loads the `src/` files straight from disk, so a saved
  edit is live after reloading the game. Install it once in Tampermonkey
  instead of `slorod.user.js`. Tampermonkey needs file access: Chrome's
  `chrome://extensions` → Tampermonkey → Details → **Allow access to file URLs**,
  and Tampermonkey Settings (Config mode: Advanced) → Security → **Allow scripts
  to access local files: All local files**. Re-paste it after adding or
  renaming a module.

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

**The OpenCV detector** (`VISION: 'opencv'`, the default). The hand-written
detector above is kept as `VISION: 'plain'`, and is used while OpenCV loads.

1. `cvtColor` to **Lab**. Lab splits brightness (L) from colour (a, b), which
   is what the hand-written "tint + brightness" check was imitating.
2. Sample the road colour fresh every frame (median of the patch above the
   bonnet) and `inRange` around it: L ± 60 (shade and distance), a and b ± 12.
3. `morphologyEx` **close** (fills holes like centre strips and markings), then
   **open** (removes specks).
4. `connectedComponents`: keep only the blob under the sample patch, the one
   the car is on. Road-coloured hills and rocks elsewhere drop out, so no colour
   memory is needed: off the road the blob fills the whole row and the off-road
   check catches it.
5. **Bird's-eye view.** `getPerspectiveTransform` maps a straight road's
   trapezoid (measured from road edges in-game) to a rectangle seen from above.
   The tracked road centres go through `perspectiveTransform`, and `solve` fits
   `x = a·y² + b·y + c` to them on the ground. On the ground a straight road is a
   straight line, so `|a|` is the bend: 0–4 on straights, 7–17 in bends, and
   it's what sets the speed. The overlay shows the warped road blob
   (`warpPerspective`) with the fitted curve in red.
6. Rows where the road is much wider than it should be at that distance (a
   road's width grows in proportion to its distance below the horizon) are
   leaks, like shade beside the road, and are left out of the fit.

All of it takes 1–2 ms a frame. Over 80 seconds of driving: average 65 km/h,
top 76, never lost the road, steering error never past 0.27. The plain
detector managed 52 km/h on the same settings.

**Steering error.** Average the road middle over a band of rows ahead of the car
and compare it to the middle of the screen: -1 means the road is far left, +1 far
right, 0 straight ahead.

**Steering.** With the game's mouse control on, the mouse's left/right position
*is* the steering angle. The script sends a fake `mousemove` to the game canvas
every frame (the game ignores ones sent to `window` or `document`):

```
steering = 1.5 × error      (error smoothed over a couple of frames)
mouse x  = middle of screen + steering × a quarter of the screen width
```

Arrow-key steering was tried first and kept failing: a held key keeps turning
the wheel further and it straightens only slowly, so every correction
overshot (+0.27, −0.62, +0.74, off the road). With the mouse it held the road
for over a minute, error never past ±0.14.

**Pedals.** The speed comes from the game's own speedometer text. The target
speed is 80 km/h on a straight and drops toward 40 when a bend is coming, so
the car slows before the bend instead of once it's in it.

Spotting the bend: a straight road's centre line is a straight line in the
picture (it runs to the vanishing point), and a bend curves it. So a line is
fitted through the near half of the tracked centres, and the far third is
checked against it. Straights stray under 1.5 px, gentle bends 4–6 px, and
16 px counts as the sharpest. If too little road is visible to judge (crest,
tight bend), it's treated as a medium bend.

Below the target: throttle. More than 3 km/h over: brake. In between: coast.

Measured over a minute of driving: average 52 km/h, top 74, never lost the
road, steering error never past 0.29. (The first version slowed down whenever
the road near the horizon wasn't visible, which on hazy straights was always,
and averaged 27 km/h.)
In between: coast. Keys are fake `KeyboardEvent`s sent to the focused element
(the game ignores ones sent to `document.body`).

**Losing the road.** If the road can't be seen, or the road colour fills almost
the whole row above the bonnet (it's in a field), it brakes to a stop and waits.
Press **R** yourself to put the car back on the road: a fake R press from the
script doesn't reset it.

The road colour is only re-learned from a sample that stops on both sides of
the car, like a road does. Before, sitting in a field, it learned grass as the
road colour and happily drove across the field.

**Debug view.** The overlay shows the captured frame at 2×, pixelated, with:
- road pixels tinted magenta
- the bonnet edge in cyan, the sample patch outlined in orange, and the current
  road colour as a swatch in the top-left corner
- the tracked road middle in red
- the look-ahead band in yellow, the screen middle in white, and the steering
  target in green

Plus stats: game vs. eye size, capture rate and time, average brightness (near 0
means black frames, so the WebGL patch failed), the road colour, the bonnet row,
how many rows of road were found, the steering error, and the autopilot state:
steering (-1..+1), speed / target speed, pedal, and how long the road has been lost.

`window.slorod` holds the latest `frame`, `mask`, `centers`, `err`, `hood` and `roadRef` for poking
around in the console.

## Config

In `CFG` at the top of the script:

| Key | Default | |
|---|---|---|
| `W`, `H` | 160, 90 | eye resolution |
| `EVERY_N` | 1 | capture every Nth frame |
| `TOGGLE_KEY` | `F8` | show/hide debug view |
| `VISION` | `'opencv'` | road detector: `'opencv'` or `'plain'` |
| `CV.L_BELOW`, `CV.L_ABOVE`, `CV.AB_TOL` | 30, 50, 12 | Lab tolerances around the sampled road colour (wider upward: the far road is hazier) |
| `CV.CLOSE`, `CV.OPEN` | 5×3, 3×3 | morphology kernel sizes |
| `CV.BEV_SRC`, `CV.BEV_DST` | | straight-road trapezoid and the rectangle it maps to |
| `CV.BEV_TOP` | 48 | rows above this are too near the horizon to map |
| `CV.BEV_CURVE` | 40 | curve value that counts as the sharpest bend |
| `CV.WIDTH_OUTLIER` | 1.4 | rows this much wider than expected are left out |
| `SAMPLE.HALF_WIDTH`, `SAMPLE.ROWS` | 10, 5 | size of the road-colour patch |
| `SAMPLE.GAP` | 2 | rows skipped right above the bonnet |
| `SAMPLE.SMOOTH` | 0.1 | how fast the road colour follows new samples |
| `SAMPLE.MAX_JUMP`, `SAMPLE.RESET_AFTER` | 40, 60 | ignore very different samples, unless they last this many frames |
| `MATCH.TINT_TOL` | 25 | how close a pixel's tint must be to the road's |
| `MATCH.BRIGHT_TOL` | 50 | how close its brightness must be |
| `HOOD.MAX_CHROMA`, `HOOD.SAME` | 12, 25 | the bonnet: colourless, and the same shade as the bottom row (its brightness changes with the light: 226 sun, 200 shade, 90 night) |
| `HOOD.NEAR`, `HOOD.RELEARN` | 3, 120 | remember the bonnet edge; only move it a little, or after ~2 s of a new one |
| `SIGHT.FULL` | 0.6 | road visible this share of the way to the horizon = full speed allowed |
| `PEDAL.BLIND_KMH`, `PEDAL.NIGHT_KMH`, `PEDAL.DARK` | 20, 28, 55 | speed with almost no road visible; top speed when the frame is darker than DARK |
| `SCAN_TOP` | 0.42 | highest row to search (fraction of height) |
| `LOOK_TOP`, `LOOK_BOTTOM` | 0.55, 0.75 | rows used for the steering error |
| `AUTOPILOT_KEY` | `F9` | autopilot on/off |
| `KEYS` | arrows | throttle, brake |
| `STEER.GAIN` | 1.5 | error → steering |
| `STEER.SMOOTH` | 0.5 | how fast steering follows the error |
| `STEER.BAR` | 0.25 | half the game's "steer bar screen width" setting |
| `PEDAL.TARGET_KMH` | 80 | speed on a straight |
| `PEDAL.MIN_KMH` | 40 | speed in the sharpest bends |
| `PEDAL.BRAKE_OVER` | 3 | brake when this far over the target |
| `BEND.PX` | 16 | far road this many px off the near road's line = sharpest bend |
| `BEND.MIN_ROWS`, `BEND.SHORT` | 10, 0.5 | too little road visible: treat as this much bend |
| `MIN_RUN` | 3 | ignore road-coloured patches narrower than this |
| `MAX_JUMP` | 20 | how far the road can shift between rows |
| `MAX_MISSES` | 4 | rows without road before tracking stops |

Tune the tolerances by watching the magenta tint: if grass turns magenta, lower
`MATCH.TINT_TOL`; if shaded road is missing, raise `MATCH.BRIGHT_TOL`.

## Seasons and night

Tested by driving 30-50 s in each (OpenCV detector):

| Condition | Average | Lost the road | What it took |
|---|---|---|---|
| Summer day | 65 km/h | never | |
| Autumn forest | 56 km/h | 2.3 s | the bonnet is darker in shade (200, not 226) so its edge was found at row 80 instead of 72; the dark canopy (L ~20-40) matched the dark road (L ~71) until the brightness window was narrowed and nothing above the horizon counts |
| Winter | 44 km/h | 0.3 s | nothing; slower because grey snow at the edges makes the bend reading jumpy |
| Summer night | 28 km/h | never in 51 s | the bonnet is only ~90 bright at night, so it's found by being one flat shade instead of by brightness; only ~6 rows of road are lit, so it steers from the farthest lit rows and caps the speed at 28 |

## Next

- Fog and dusk.
- Edge detection (`Canny` + `HoughLinesP`) for when the road and its
  surroundings are the same colour, like a snowy road in snow.

## RoadNet: training a network from the vision pipeline

The OpenCV pipeline labels its own training data. On frames where it's
confident, the road mask, lane markings and steering values are recorded.

1. `python3 tools/recorder.py` starts a local recorder (127.0.0.1:8765 only).
   Chrome needs **Local network access** allowed for slowroads.io.
2. In the game press **F6** to record while the autopilot drives. Frames go to `data/`.
3. `.venv/bin/python tools/train.py --epochs 25` trains RoadNet in PyTorch on the CPU
   and exports `models/roadnet.json/.bin`.
4. `node build.js` embeds the trained weights in the userscript. RoadNet then runs
   in a Web Worker (TF.js WASM backend), and the overlay compares it with OpenCV.

Setup: `python3 -m venv .venv && .venv/bin/pip install torch --index-url https://download.pytorch.org/whl/cpu numpy matplotlib`

## Paper

`paper/paper.md` is the write-up of the experiments; `paper/build.sh` builds
`paper.html` and `paper.pdf` (needs pandoc and chromium).
