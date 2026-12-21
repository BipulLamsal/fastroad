---
title: "Driving Slow Roads from Pixels: Classical Computer Vision and a Self-Labelled Lightweight Network in the Browser"
author: "Bipul Lamsal"
date: "December 2026"
---

# Abstract

We build an autopilot for the browser driving game *Slow Roads* that sees only
the pixels of the screen, the way a camera on a real car would. The game's
internal state (car position, road geometry) is never read. A userscript
captures each frame at 160×90, finds the road with classical computer vision
(an adaptive colour model in the Lab colour space, morphology and connected
components in OpenCV.js), measures upcoming bends in a bird's-eye view, keeps
to the left lane using the painted markings, and drives the car through the
game's mouse steering and arrow-key pedals. On test drives it averaged
**54–67 km/h without leaving the road** in summer, autumn, winter and at night.
We then use the classical pipeline as a teacher: it labelled **3,215 frames**
automatically, on which we trained *RoadNet*, a 50k-parameter segmentation
network small enough to run inside the browser. We report what worked, what
failed, and why, including several dead ends.

# 1. Introduction

Lane keeping is one of the oldest problems in vision-based driving. Before deep
learning, systems found the road by colour and edges and steered toward its
centre. We revisit that setting in a safe, repeatable environment: *Slow
Roads*, a free WebGL driving game with endless procedurally generated roads,
four seasons, day/night cycles and weather.

The constraints of the project:

* **Pixels only.** The autopilot may not read the game's memory or scene graph.
* **Runs in the browser.** Everything is a Tampermonkey userscript; it must not
  slow the game down.
* **Honest evaluation.** Every change was tested by driving in the game, and
  we report the numbers we measured, including failures.

Our questions were: how far does hand-written computer vision get across
seasons and lighting, and can a tiny network learn the same task from labels
produced by the hand-written system itself?

# 2. System overview

![Figure 1. The autopilot driving in summer. Top right: the debug overlay. Upper panel: the 160×90 frame the system sees, with the detected road in magenta, the road centre line in red, the steering target in green, the bonnet edge in cyan and the colour-sample patch in orange. Lower panels: the bird's-eye view with the fitted road curve, and the camera view. The text lines show frame rate, sampled road colour, steering error, speed and target speed.](figures/summer.jpg)

Each screen refresh (via `requestAnimationFrame`) the script runs this
pipeline:

1. **Capture.** WebGL normally clears its buffer after drawing, so reading the
   canvas gives black. We patch `getContext` at page start to set
   `preserveDrawingBuffer: true`, then shrink the game canvas into a 160×90
   offscreen canvas and read its pixels (≈1 ms).
2. **Bonnet detection.** The camera sits on the bonnet, so the car is always at
   the screen's centre column. Walking up that column until the pixels stop
   looking like the uniform bonnet gives the bonnet edge (row ≈72 of 90).
3. **Road colour, sampled every frame.** The patch just above the bonnet is
   always road. Its median colour, smoothed over frames, becomes the road
   colour for this frame. Nothing assumes "road is grey".
4. **Road mask (OpenCV.js).** Convert to Lab, keep pixels near the sampled
   colour (`inRange`), close small holes and remove specks (`morphologyEx`),
   and keep only the connected blob under the car (`connectedComponents`).
5. **Tracking.** Walk up from the bonnet row by row and record the middle of
   the road blob in each row.
6. **Lane keeping.** Bright, colourless pixels on the road are markings. The
   centre line is found near the road's middle; the lane centre is placed a
   quarter of the expected road width to its left.
7. **Steering error.** The average horizontal offset of the lane centre in a
   look-ahead band of rows, scaled to −1 (left) … +1 (right).
8. **Bend ahead.** The road centres are warped into a bird's-eye view
   (`getPerspectiveTransform`) and fitted with a parabola; its curvature sets
   the target speed.
9. **Control.** Steering is a synthetic mouse position (steer = 1.5 × error).
   The speedometer is read from the page; the throttle and brake keys hold the
   target speed.

The code is split into modules (`src/capture.js`, `src/vision/*.js`,
`src/control.js`, `src/overlay.js`, `src/learn/*.js`) and bundled by a small
build script.

# 3. Experiments

All runs are 30–80 s of autonomous driving on fresh road. "Lost" is the time
the system could not see the road ahead; "max |err|" is the largest steering
error during the run.

## 3.1 Steering by keyboard versus mouse

The first controller pressed the arrow keys, holding a key for longer when the
error was larger. In this game, holding a key keeps *turning the wheel
further*, and it straightens slowly. Each correction overshot more than the
last; we logged steering errors of +0.27, then −0.62, then +0.74 before the car
left the road. No tuning fixed this: the key controls the *rate* of steering,
not the steering angle.

The game also has a mouse mode in which the horizontal mouse position *is* the
steering angle. Switching to synthetic mouse events removed the build-up
entirely: the first mouse-steered run held the road for **61 s**, with the
error within ±0.14.

**Lesson:** the control interface mattered more than any vision change.

## 3.2 Detecting bends: visibility versus shape

To avoid running wide in bends, the first speed controller slowed down when the
road far ahead could not be seen. But distant road is hazy and stops matching
the road colour, so it slowed down on almost every straight (average 27 km/h).

We replaced it with a shape test. On a straight road the centre line is a
straight line in the image; a bend makes it curve. Fitting a line through the
near rows and measuring how far the far rows stray from it gave < 1.5 px on
straights and 4–6 px in gentle bends, and it fires *before* the bend.

| Bend detector | Avg speed | Top speed | Road lost | Max \|err\| |
|---|---|---|---|---|
| Far road visible? | ~27 km/h | ~38 km/h | never | 0.19 |
| Shape of centre line | 52 km/h | 74 km/h | never (62 s) | 0.29 |
| OpenCV + bird's-eye parabola | **65 km/h** | 80 km/h | never (80 s) | 0.27 |

## 3.3 Hand-written detector versus OpenCV

The first detector was written by hand: a "tint and brightness" distance to the
sampled road colour, followed by row-wise gap filling. Moving to OpenCV (Lab
colour, 2-D morphology, connected components) removed the hillside and rock
speckles that leaked into the mask, and the cleaner road shape made the
bird's-eye bend estimate more accurate, which is where the extra speed in the
table above came from. Cost per frame went from about 1 ms to 1–2 ms.

## 3.4 Seasons and night

![Figure 2. Autumn: the road colour is learned from the patch above the bonnet, so brown-grey asphalt among orange trees is found without any change to the code.](figures/autumn.jpg)

![Figure 3. Winter: snow beside the road is much brighter than the road and is rejected by the brightness window; the yellow pixels are the detected lane markings.](figures/winter.jpg)

![Figure 4. Night: only the headlight cone is lit. The system slows to 28 km/h when the frame is dark and when it can see less far ahead.](figures/night.jpg)

| Condition | Before fixes | After fixes |
|---|---|---|
| Summer day | 64 km/h, lost 0 s | 62–65 km/h, lost 0 s |
| Autumn forest | lost 15.3 s of 32 s | 56 km/h, lost 2.3 s |
| Winter | — | 44 km/h, lost 0.3 s |
| Night | lost 10.8 s, drove into a field | 28 km/h, lost 0 s (51 s) |

Two failures drove the fixes:

* **Autumn.** In forest shade the bonnet is darker, so the old brightness rule
  found the bonnet edge 8 rows too low and sampled the bonnet as road. Also,
  the dark canopy matched the road's colour. Fix: detect the bonnet as a
  *uniform* region of any brightness, remember its edge between frames, narrow
  the brightness window (Lab L −30/+50) and cut the mask above the horizon.
* **Night.** The bonnet is at brightness ≈90 instead of ≈226, which broke the
  same rule; and at 43 km/h the headlights do not show bends early enough. Fix:
  the uniform-bonnet test, plus a target speed that falls with how far ahead
  the road is visible, and a 28 km/h cap when the frame is dark.

## 3.5 Lane keeping and bridges

Driving in the middle of a two-lane road is unrealistic, so we added lane
keeping (Section 2, step 6). With it the car kept to the left lane for a 60 s
run at 67 km/h on average, without losing the road.

Bridges broke it twice. Their grey concrete walls have the same colour as the
road, so the road blob spanned wall to wall. First, the system decided it was
off the road and stopped; we fixed this by treating lane markings near the
bonnet as proof of being on a road. Second, the lane centre was computed from
the measured left edge, which was the wall, and the car steered into it. We
fixed this by placing the lane from a *learned expected road width* per image
row instead of the measured edge, and by not updating that width on frames that
suddenly get much wider. After the fix the car crossed the bridge in the left
lane (41 s run, 54 km/h average, max 75, never lost).

## 3.6 Failure mode: leaving the road

![Figure 5. Off the road. When the sampled "road" colour suddenly changes (grass), the system refuses to learn it, reports "off road?", releases the throttle and brakes, rather than following the field.](figures/offroad.jpg)

An early version followed grass after leaving the road, because it re-learned
the road colour from whatever was under the car. Now a new colour is accepted
only if it has edges on both sides like a road, and otherwise the car stops. A
synthetic `R` key press (the game's reset) is ignored by the game, so recovery
is still manual.

# 4. RoadNet: learning from the classical pipeline

## 4.1 Idea

Hand-written rules will eventually meet a case they cannot handle (a snowy road
next to snow, fog). Labelling thousands of frames by hand is expensive, but the
classical pipeline is right most of the time. We therefore use it as a
**teacher**: on frames where it is confident (on the road, at least 15 rows of
road tracked), its road mask, lane-marking mask and steering values become the
training labels.

## 4.2 Architecture

RoadNet is a small encoder–decoder taking an 80×48 RGB frame, with design ideas
from lightweight driving-perception networks (TwinLiteNet+ for separate
drivable-area and lane heads; PP-LiteSeg for pyramid pooling and gated skip
fusion):

* **Encoder:** 3×3 conv (16) → three stages of depthwise-separable convolutions
  (24, 40, 56 channels) with max-pooling, down to 6×10.
* **Context:** simple pyramid pooling (average pools at three scales, 1×1
  conv, upsample, sum).
* **Decoder:** three upsampling stages; each fuses the skip connection with a
  learned sigmoid gate per input.
* **Heads:** road area (per pixel), lane lines (per pixel), and a small dense
  head predicting steering error and bend.
* **Size:** 49,892 trainable weights (≈200 KB as float32).

## 4.3 Training inside the browser (failed)

We first tried to train RoadNet live in the browser with TensorFlow.js while
the car drove.

| Where | Time per training step | Effect on the game |
|---|---|---|
| GPU, same thread as the game | 1.5 s (batch 4) | game fell to 4 fps |
| CPU, background Web Worker | 12–25 s (batch 4) | game fine, learning far too slow |
| WASM backend | — | cannot train (no gradient kernels) |
| GPU inside a Web Worker | — | froze the tab for 45 s |

After about 50 steps the network matched OpenCV's road mask at only 1% IoU.
Training in the browser is not practical on this machine.

## 4.4 Training offline

We moved training out of the browser:

1. **Recording.** The userscript posts confident frames (every 4th, to avoid
   near-duplicates) with their labels to a tiny local server. We drove through
   summer, autumn, winter, night and a foggy spring dusk: **3,215 frames**.
2. **Training.** The same network rebuilt in PyTorch on the CPU: one step on a
   batch of 32 takes 0.6 s, roughly **200× faster per frame** than the
   browser's CPU worker. Losses: binary cross-entropy for the road, weighted
   cross-entropy for lanes (×8 on lane pixels, which are only 2% of a frame),
   mean squared error for steering. Augmentation: horizontal mirroring (with
   the steering sign flipped) and random brightness. Validation uses random
   blocks of 50 consecutive frames (15%), so validation frames are never next
   to a training frame.
3. **Back to the browser.** The trained weights are embedded in the userscript
   and run on TensorFlow.js's WASM backend in a Web Worker.

## 4.5 Results

![Figure 6. RoadNet training on 3,215 self-labelled frames: loss (left) and agreement with the classical pipeline on held-out frames (right).](figures/training.png)

| Metric (held-out frames) | RoadNet |
|---|---|
| Road-area IoU vs. teacher | **0.91** (best 0.91, epoch 23) |
| Lane-line IoU vs. teacher | 0.55 |
| Steering-error MAE | 0.036 (on a −1…+1 scale) |
| Weights | 49,892 |
| Training | 25 epochs, ~16 min on a laptop CPU |

**In the browser.** The exported weights load into the TF.js model and
reproduce PyTorch's output on a test frame to within 1.5×10⁻⁷. On the WASM
backend in a Web Worker, RoadNet takes **17 ms per frame** without affecting
the game. Live at night (Figure 7) it agreed with OpenCV at 85% road IoU and
54% lane IoU.

![Figure 7. RoadNet running live in the browser at night. Lower-right panel: RoadNet's own prediction (cyan = road, yellow = lane lines), next to OpenCV's mask in the upper panel. The last text line shows its speed (17 ms) and its agreement with OpenCV.](figures/roadnet-live.jpg)

IoU is measured against the classical pipeline's labels on the held-out
blocks, so it shows how well RoadNet *imitates* the teacher, not absolute
accuracy; where the teacher is wrong (for example grass in the headlight cone
at night, Figure 4), RoadNet is trained to be wrong too.

# 5. Discussion

* **Interfaces first.** The biggest single improvement was switching from
  arrow-key to mouse steering, not any vision technique.
* **Adaptive beats fixed.** Sampling the road colour from a patch that is
  always road made one detector work across all seasons and at night.
* **Measure shape, not visibility.** Bends are better detected by the
  curvature of the road centre line than by how far the road can be seen.
* **Self-labelling works, with caveats.** The classical pipeline produced a
  usable dataset in about 15 minutes of driving, with no manual labels, but its
  mistakes become the network's mistakes.
* **Browser limits.** Inference of a 50k-weight network is cheap in the
  browser; training is not.

**Limitations.** All tests are short (30–80 s) runs on a single machine, so the
numbers have high variance. The autopilot cannot recover once it leaves the
road. The network has only been compared with its teacher, not with
hand-labelled ground truth.

**Future work.** Hand-label a small test set to measure true accuracy; let
RoadNet drive and compare with OpenCV on the same road; edge detection for
snow-covered roads; automatic recovery; and a race against the game's own
AUTODRIVE.

# References

1. Che, Q.-H. et al. *TwinLiteNet+: A Stronger Model for Real-time Drivable Area and Lane Segmentation.* arXiv:2403.16958, 2024.
2. Che, Q.-H. et al. *TwinLiteNet: An Efficient and Lightweight Model for Driveable Area and Lane Segmentation in Self-Driving Cars.* arXiv:2307.10705, 2023.
3. Peng, J. et al. *PP-LiteSeg: A Superior Real-Time Semantic Segmentation Model.* arXiv:2204.02681, 2022.
4. Bojarski, M. et al. *End to End Learning for Self-Driving Cars.* arXiv:1604.07316, 2016.
5. OpenCV.js documentation, https://docs.opencv.org/4.10.0/
6. TensorFlow.js, https://www.tensorflow.org/js
