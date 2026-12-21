// ==UserScript==
// @name         slorod — Slow Roads vision autopilot
// @namespace    slorod
// @version      0.6.0
// @description  drive Slow Roads from pixels: find the road in the frame, steer with the mouse, pedals with the arrow keys.
// @match        https://slowroads.io/*
// @run-at       document-start
// @grant        none
// @require      https://docs.opencv.org/4.10.0/opencv.js
// @require      https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js
// ==/UserScript==

// Built from src/ by build.js. Edit the files in src/, not this one.

// ---- src/config.js ----
// Every setting in one place. Numbers marked "measured" were read off real
// game frames; change them here, not in the modules.
(S => {
  'use strict';

  S.CFG = {
    W: 160,          // downsampled width  (what the "eye" sees)
    H: 90,           // downsampled height
    EVERY_N: 1,      // capture every Nth screen frame (1 = every frame, 2 = half)
    TOGGLE_KEY: 'F8',// show/hide debug view

    // Which road detector to use: 'opencv' or 'plain' (the hand-written one).
    // 'plain' is also used until OpenCV has loaded (a few seconds at start).
    VISION: 'opencv',

    // OpenCV detector: Lab colour + morphology + connected road blob, and a
    // bird's-eye view to measure bends.
    CV: {
      // Lab separates brightness (L) from colour (a, b), which is what our
      // hand-written "tint + brightness" check was imitating. OpenCV's 8-bit
      // Lab: L 0-255, a and b centred on 128 (grey road ~128, grass a < 115).
      // Brightness window around the road's L. Wider upward: the far road is
      // hazier and brighter. Not too wide downward: in an autumn forest the road
      // is L ~71 and the dark tree canopy L ~20-40.
      L_BELOW: 30,
      L_ABOVE: 50,
      AB_TOL: 12,        // |a - road a| and |b - road b|
      CLOSE: [5, 3],     // fill holes this size (centre strips, markings) ...
      OPEN: [3, 3],      // ... then remove specks this size
      // Bird's-eye view: a straight road's trapezoid in the 160x90 frame
      // (measured from road edges in-game) and the rectangle it maps to.
      BEV_SRC: [45, 71, 115, 71, 88, 50, 72, 50],
      BEV_DST: [60, 89, 100, 89, 100, 0, 60, 0],
      BEV_TOP: 48,       // rows above this are too close to the horizon to map
      BEV_CURVE: 40,     // curve coefficient this big = sharpest bend
                         // (measured: straights 0-4, bends 7-17)
      WIDTH_OUTLIER: 1.4,// rows whose road is this much wider than expected are
                         // leaks (shade beside the road), left out of the bend fit
    },

    // The road's colour isn't fixed (biomes, seasons, time of day), so we learn
    // it every frame from a patch just above the bonnet, where the car is
    // driving and which is therefore always road.
    SAMPLE: {
      HALF_WIDTH: 10,  // patch is centre ± this many pixels
      ROWS: 5,         // patch height
      GAP: 2,          // rows skipped right above the bonnet (its edge blends in)
      SMOOTH: 0.1,     // how far the reference colour moves toward each sample
      MAX_JUMP: 40,    // samples this different from the reference are ignored...
      RESET_AFTER: 60, // ...unless they keep coming for this many frames (~1s)
                       // AND look like a road (see MAX_WIDTH)
      MAX_WIDTH: 0.8,  // a road has edges: if the sample colour fills more than this
                       // share of the row above the bonnet, it's a field, not a road
    },

    // How close a pixel must be to the road colour. Tint (R-G and G-B) and
    // brightness are compared separately: road and grass can be equally bright
    // but differ a lot in tint, while the same road gets lighter and darker
    // with shade and distance.
    // Measured in-game: road tint ~(6,14), grass ~(-2,66), bonnet brightness ~226.
    MATCH: {
      TINT_TOL: 25,    // |ΔR-G| + |ΔG-B|
      BRIGHT_TOL: 50,  // |Δ brightness|
    },

    // The bonnet camera puts the car exactly at the screen's centre column, and
    // the bonnet's top edge is where visible road starts. We find that edge
    // every frame: walk up the centre column while pixels look like bonnet.
    HOOD: {
      MAX_CHROMA: 12,
      // The bonnet's brightness depends on the light (226 sun, 200 forest shade,
      // 90 at night), so it's found as the flat colourless area at the bottom:
      // rows that stay within SAME of the bottom row's brightness.
      SAME: 25,
      MIN_BRIGHT: 50,    // bottom row darker than this: no bonnet to go by
      MIN_ROW: 55,       // an "edge" above this is the road (no-bonnet camera), not a bonnet
      // In shade the bonnet gets darker than MIN_BRIGHT and only its lower part
      // passes, so the edge is found too low (row 80 instead of 72 in an autumn
      // forest) and the road colour gets sampled off the bonnet. But the edge
      // barely moves (rows 71-74 for the car), so we remember it and only
      // accept a new edge that's close to it...
      NEAR: 3,
      // ...or a different one that keeps coming this many frames (~2 s): a
      // different car or camera.
      RELEARN: 120,
    },

    // Highest row to scan, as a fraction of the height (0 = top, 1 = bottom).
    // Above it is sky/horizon. Scanning starts just above the bonnet.
    SCAN_TOP: 0.42,
    // Band of rows used to decide the steering error ("how far ahead we look").
    LOOK_TOP: 0.55,
    LOOK_BOTTOM: 0.75,
    MIN_RUN: 3,      // ignore road-coloured patches narrower than this (pixels)
    MAX_GAP: 4,      // bridge holes this wide inside the road (centre strips, markings)
    MAX_JUMP: 20,    // a row's road must be at most this far from the previous row's centre
    MAX_MISSES: 4,   // rows in a row with no road before we stop tracking

    AUTOPILOT_KEY: 'F9', // autopilot on/off (starts off)

    // Pedal keys. They're sent to the focused element: the game ignores keys
    // sent anywhere else (document.body didn't work).
    KEYS: {
      THROTTLE: { key: 'ArrowUp',   code: 'ArrowUp',   keyCode: 38 },
      BRAKE:    { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    },

    // Steering uses the game's mouse control (Settings > Controls > Mouse >
    // Enable mouse control): the mouse's left/right position IS the steering
    // angle. Arrow keys only turn the wheel while held and it straightens
    // slowly, so key steering kept overshooting (+0.27, -0.62, +0.74, off road).
    // With the mouse, steering = GAIN x error, set directly every frame.
    STEER: {
      GAIN: 1.5,         // error 0.2 -> wheel at 30% to that side
      SMOOTH: 0.5,       // how fast the steering follows the error (1 = instantly)
      BAR: 0.25,         // half the game's "steer bar screen width" (0.5 by default)
    },
    // Speed is set from how much the road bends ahead (see bendAhead), so the
    // car slows before the bend, not once it's in it.
    // Slowing on the steering error alone came too late: at 40 km/h the car was
    // already in the bend when the error grew, and it ran wide.
    // How far ahead the road is visible decides the top speed (night, fog).
    SIGHT: {
      FULL: 0.6,          // road seen this share of the way to the horizon = full sight
      MIN_LOOK_ROWS: 3,   // fewer road rows than this in the look-ahead band ...
      FAR_ROWS: 4,        // ... then steer from the farthest this many rows seen
    },
    PEDAL: {
      TARGET_KMH: 80,    // speed on a straight
      MIN_KMH: 40,       // speed in the sharpest bends
      BRAKE_OVER: 3,     // brake when this many km/h over target; coast in between
      BLIND_KMH: 20,     // speed when almost no road ahead is visible
      NIGHT_KMH: 28,     // top speed when the frame is dark: headlights show bends late
      DARK: 55,          // average frame brightness below this = night
    },
    // Lane keeping: drive in one lane instead of the middle of the road.
    LANE: {
      SIDE: 'left',        // 'left', 'right' or 'centre' (middle of the road, as before)
      LINE_BRIGHT: 35,     // a marking is this much brighter than its row's road ...
      LINE_CHROMA: 30,     // ... and this colourless
      MIN_WIDTH: 16,       // narrower road rows are too far away to split into lanes
      HORIZON: 44,         // row where the road's edges meet (measured from a straight road)
      RATIO_START: 2.6,    // usual width / (row - horizon) to start from: 70 px at row 71 on a straight road
      WIDE: 1.3,           // a frame whose road is this much wider than usual (bridge walls) doesn't teach the usual width
      MIN_ROWS: 4,         // lane centres needed in the look-ahead band to steer by them
      ON_ROAD_MARKS: 3,    // this many marking pixels just above the bonnet = on a road, even if it looks wall-to-wall grey
    },

    // RoadNet, the neural network that learns from OpenCV while driving.
    LEARN: {
      ON: false,           // off until it trains fast enough: in the browser's CPU worker one step takes 12-25 s
      KEY: 'F10',          // pause/resume training
      TFJS_URL: 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js',
      CAP: 600,            // replay buffer size (frames)
      MIN_SAMPLES: 48,     // start training once this many frames are in
      ADD_EVERY: 6,        // keep every Nth confident frame (neighbours are near copies)
      MIN_ROWS: 15,        // "confident" = OpenCV tracked at least this many road rows
      BATCH: 4,
      LR: 0.001,           // Adam learning rate
      TRAIN_GAP: 20,       // ms pause between training steps (it runs in a worker, so short is fine)
      PREDICT_EVERY: 2,    // offer every Nth frame to the network (skipped while it's still busy)
      SAVE_EVERY: 200,     // steps between saving the weights to the browser
      LANE_WEIGHT: 8,      // lane pixels are rare, so a missed one costs this much more
    },
    BEND: {
      PX: 16,            // far road this many pixels off the near road's line = sharpest bend
      MIN_ROWS: 10,      // fewer tracked rows than this: can't judge, use SHORT
      SHORT: 0.5,
    },
  };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/capture.js ----
// Getting pixels out of the game: keep WebGL frames readable, find the game
// canvas, and shrink each frame to CFG.W x CFG.H.
(S => {
  'use strict';
  const { CFG } = S;

  // WebGL clears its buffer after each frame is shown, so reading the canvas
  // later gives a black image. Patch getContext BEFORE the game runs (that's
  // why the script is @run-at document-start) so every WebGL context keeps its
  // last frame (preserveDrawingBuffer: true).
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
      attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true });
    }
    return origGetContext.call(this, type, attrs);
  };

  // Canvases we put on the page ourselves (the debug view), never the game.
  const own = new Set();

  // Find the game canvas once and cache it; search again only if it was
  // removed from the page. The page also has small hidden canvases (80x48),
  // so take the biggest one that isn't ours.
  let game = null;
  function getGameCanvas() {
    if (!game || !game.isConnected) {
      const all = [...document.querySelectorAll('canvas')];
      game = all
        .filter(c => !own.has(c))
        .sort((a, b) => b.width * b.height - a.width * a.height)[0] || null;
      if (game) console.log(`[slorod] game canvas found (${all.length} canvas(es) on page, incl. ours)`);
    }
    return game;
  }

  const small = document.createElement('canvas');
  small.width = CFG.W;
  small.height = CFG.H;
  const sctx = small.getContext('2d', { willReadFrequently: true });

  // The current game frame shrunk to W x H: RGBA, W*H*4 bytes.
  function captureFrame(canvas) {
    sctx.drawImage(canvas, 0, 0, CFG.W, CFG.H);
    return sctx.getImageData(0, 0, CFG.W, CFG.H);
  }

  // Average brightness 0..255 (black frames = the WebGL patch didn't work;
  // low values = night).
  function brightness(img) {
    const d = img.data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
    return sum / (d.length / 4) / 3;
  }

  S.capture = { own, getGameCanvas, captureFrame, brightness };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/vision/hood.js ----
// The bonnet. The bonnet camera puts the car exactly at the screen's centre
// column, and the bonnet's top edge is where visible road starts. The patch
// just above it is always road: that's where the road colour is learned.
(S => {
  'use strict';
  const { CFG } = S;

  // First row of the bonnet, found from the bottom up along the centre column:
  // the flat colourless area whose shade stays close to the bottom row's.
  // Uses the remembered edge when the bonnet can't be seen clearly (shade),
  // and the bottom of the screen if no bonnet was ever seen (the bus has none).
  let hoodRow = null, hoodOdd = 0;
  function find(img) {
    const { W, H } = CFG, d = img.data, x = W >> 1, K = CFG.HOOD;
    const bi = ((H - 1) * W + x) * 4, ref = (d[bi] + d[bi + 1] + d[bi + 2]) / 3;
    let y = H - 1;
    if (ref >= K.MIN_BRIGHT) {
      for (; y >= 0; y--) {
        const i = (y * W + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        if (chroma > K.MAX_CHROMA || Math.abs((r + g + b) / 3 - ref) > K.SAME) break;
      }
    }
    const top = y + 1;
    if (top < H && top >= K.MIN_ROW) {
      if (hoodRow === null || Math.abs(top - hoodRow) <= K.NEAR || ++hoodOdd > K.RELEARN) {
        hoodRow = top;
        hoodOdd = 0;
        return top;
      }
    }
    return hoodRow ?? H;
  }

  // The sample patch, as { x0, x1, y0, y1 } (inclusive), just above the bonnet.
  function patch(hood) {
    const P = CFG.SAMPLE, cx = CFG.W >> 1;
    const y1 = Math.max(0, hood - 1 - P.GAP);
    return { x0: cx - P.HALF_WIDTH, x1: cx + P.HALF_WIDTH, y0: Math.max(0, y1 - P.ROWS + 1), y1 };
  }

  function median(arr) {
    arr.sort((a, b) => a - b);
    return arr[arr.length >> 1];
  }

  S.hood = { find, patch, median };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/vision/plain.js ----
// The hand-written road detector (no OpenCV). Used until OpenCV has loaded,
// or always with CFG.VISION = 'plain'.
// A pixel is road if its tint (R-G, G-B) and brightness are close to the road
// colour, which is learned from the patch above the bonnet and kept between
// frames.
(S => {
  'use strict';
  const { CFG } = S;
  const { median } = S.hood;

  // Median R, G and B of the patch. The median ignores a lane marking or a
  // shadow as long as it covers less than half the patch.
  function sampleRoad(img, patch) {
    const d = img.data, rs = [], gs = [], bs = [];
    for (let y = patch.y0; y <= patch.y1; y++) {
      for (let x = patch.x0; x <= patch.x1; x++) {
        const i = (y * CFG.W + x) * 4;
        rs.push(d[i]); gs.push(d[i + 1]); bs.push(d[i + 2]);
      }
    }
    return { r: median(rs), g: median(gs), b: median(bs) };
  }

  // How different two colours are: tint difference + brightness difference.
  function colourDist(a, b) {
    const tint = Math.abs((a.r - a.g) - (b.r - b.g)) + Math.abs((a.g - a.b) - (b.g - b.b));
    const bright = Math.abs((a.r + a.g + a.b) - (b.r + b.g + b.b)) / 3;
    return tint + bright;
  }

  // Is this pixel close enough to the road colour? (ref* precomputed by callers)
  function matches(d, i, refRG, refGB, refBright) {
    const M = CFG.MATCH, r = d[i], g = d[i + 1], b = d[i + 2];
    return Math.abs(r - g - refRG) + Math.abs(g - b - refGB) <= M.TINT_TOL &&
      Math.abs((r + g + b) / 3 - refBright) <= M.BRIGHT_TOL;
  }

  // Does colour `ref` stop somewhere left AND right of the centre in row y,
  // and cover less than MAX_WIDTH of it? That's what a road looks like.
  function hasEdges(img, ref, y) {
    const d = img.data, rg = ref.r - ref.g, gb = ref.g - ref.b, br = (ref.r + ref.g + ref.b) / 3;
    const W = CFG.W, row = y * W * 4, cx = W >> 1;
    let l = cx, r = cx;
    while (l > 0 && matches(d, row + (l - 1) * 4, rg, gb, br)) l--;
    while (r < W - 1 && matches(d, row + (r + 1) * 4, rg, gb, br)) r++;
    return l > 0 && r < W - 1 && r - l < CFG.SAMPLE.MAX_WIDTH * W;
  }

  // How many pixels in row y match colour `ref`.
  function rowMatches(img, ref, y) {
    const d = img.data, rg = ref.r - ref.g, gb = ref.g - ref.b, br = (ref.r + ref.g + ref.b) / 3;
    let n = 0;
    for (let x = 0, i = y * CFG.W * 4; x < CFG.W; x++, i += 4) if (matches(d, i, rg, gb, br)) n++;
    return n;
  }

  // The road colour we match against, kept between frames.
  const state = { ref: null, rejected: 0 };

  // Move the reference a little toward the new sample. Ignore samples that are
  // suddenly very different (we drove onto grass, a big shadow), but if they
  // keep coming, accept them: the scenery really changed, or the first
  // reference was wrong.
  function updateRef(sample, img, patch) {
    const P = CFG.SAMPLE;
    if (!state.ref || ++state.rejected > P.RESET_AFTER) {
      // Only switch to the new colour if it looks like a road: it has to
      // stop on both sides of the car. Otherwise, sitting in a field, we'd
      // learn grass as the road colour and happily drive across it.
      if (state.ref && !hasEdges(img, sample, patch.y0)) return;
      state.ref = { ...sample };
      state.rejected = 0;
      return;
    }
    if (colourDist(sample, state.ref) > P.MAX_JUMP) return; // `rejected` already counted
    state.rejected = 0;
    for (const k of ['r', 'g', 'b']) state.ref[k] += (sample[k] - state.ref[k]) * P.SMOOTH;
  }

  // 1 for every pixel close to the road colour, 0 otherwise.
  function roadMask(img, ref) {
    const d = img.data;
    const refRG = ref.r - ref.g, refGB = ref.g - ref.b, refBright = (ref.r + ref.g + ref.b) / 3;
    const mask = new Uint8Array(CFG.W * CFG.H);
    for (let p = 0, i = 0; p < mask.length; p++, i += 4) mask[p] = matches(d, i, refRG, refGB, refBright) ? 1 : 0;
    return mask;
  }

  // { mask, offRoad }. Off road = the "road" fills nearly the whole row above
  // the bonnet: we're in a field (or the colour is wrong), don't steer on it.
  function detect(img, patch) {
    updateRef(sampleRoad(img, patch), img, patch);
    const mask = roadMask(img, state.ref);
    const offRoad = rowMatches(img, state.ref, patch.y0) > CFG.SAMPLE.MAX_WIDTH * CFG.W;
    return { mask, offRoad };
  }

  S.plain = { detect, sampleRoad, state };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/vision/opencv.js ----
// The OpenCV road detector, and the bird's-eye view used to measure bends.
// OpenCV.js comes from @require. Its WebAssembly needs a moment to start, so
// ready() is false for the first few seconds and the plain detector is used.
(S => {
  'use strict';
  const { CFG } = S;
  const { median } = S.hood;

  let c = null, waiting = false;
  const m = {}; // Mats allocated once and reused every frame (they must be freed by hand)
  const info = { ms: 0, fit: null }; // last mask time and bird's-eye curve fit, for the debug view

  // Start OpenCV if it's there; true once it's usable.
  function ready() {
    if (c) return true;
    if (waiting) return false;
    const lib = typeof cv !== 'undefined' ? cv : window.cv;
    if (!lib) return false;
    waiting = true;
    const done = mod => { c = mod; setup(); console.log('[slorod] OpenCV ready'); };
    if (lib.Mat) done(lib);
    else if (typeof lib.then === 'function') lib.then(mod => done(mod.Mat ? mod : lib));
    else lib.onRuntimeInitialized = () => done(lib);
    return !!c;
  }

  function setup() {
    const { W, H } = CFG, K = CFG.CV;
    m.src = new c.Mat(H, W, c.CV_8UC4);
    m.rgb = new c.Mat();
    m.lab = new c.Mat();
    m.lo = new c.Mat(H, W, c.CV_8UC3);
    m.hi = new c.Mat(H, W, c.CV_8UC3);
    m.mask = new c.Mat();
    m.labels = new c.Mat();
    m.bev = new c.Mat();
    m.kClose = c.getStructuringElement(c.MORPH_RECT, new c.Size(K.CLOSE[0], K.CLOSE[1]));
    m.kOpen = c.getStructuringElement(c.MORPH_RECT, new c.Size(K.OPEN[0], K.OPEN[1]));
    const s = c.matFromArray(4, 1, c.CV_32FC2, K.BEV_SRC), d = c.matFromArray(4, 1, c.CV_32FC2, K.BEV_DST);
    m.M = c.getPerspectiveTransform(s, d);
    s.delete(); d.delete();
    // Horizon row: where the trapezoid's two sides meet. A real road's width
    // in the picture grows in proportion to (row - horizon).
    const [x0, y0, x1, , x2, y2, x3] = K.BEV_SRC;
    const lSlope = (x3 - x0) / (y2 - y0), rSlope = (x2 - x1) / (y2 - y0);
    m.horizon = y0 + (x1 - x0) / (lSlope - rSlope);
  }

  // Road mask: Lab colour around the patch's median (sampled fresh every
  // frame, no memory needed), cleaned up with morphology, then only the blob
  // the car is on. Returns { mask, offRoad }, like the plain detector.
  function detect(img, hood, patch) {
    const { W, H } = CFG, K = CFG.CV, t0 = performance.now();
    m.src.data.set(img.data);
    c.cvtColor(m.src, m.rgb, c.COLOR_RGBA2RGB);
    c.cvtColor(m.rgb, m.lab, c.COLOR_RGB2Lab);

    const lab = m.lab.data, ch = [[], [], []];
    for (let y = patch.y0; y <= patch.y1; y++)
      for (let x = patch.x0; x <= patch.x1; x++) {
        const i = (y * W + x) * 3;
        ch[0].push(lab[i]); ch[1].push(lab[i + 1]); ch[2].push(lab[i + 2]);
      }
    const [L, A, B] = ch.map(median);
    m.lo.setTo(new c.Scalar(L - K.L_BELOW, A - K.AB_TOL, B - K.AB_TOL, 0));
    m.hi.setTo(new c.Scalar(L + K.L_ABOVE, A + K.AB_TOL, B + K.AB_TOL, 0));
    c.inRange(m.lab, m.lo, m.hi, m.mask);

    c.morphologyEx(m.mask, m.mask, c.MORPH_CLOSE, m.kClose);
    c.morphologyEx(m.mask, m.mask, c.MORPH_OPEN, m.kOpen);
    // Cut at the bonnet so the blob can't run around the car, and above the
    // horizon, where only trees and sky are: the road can't be up there.
    m.mask.data.fill(0, hood * W);
    m.mask.data.fill(0, 0, Math.max(0, Math.floor(m.horizon)) * W);

    // Keep only the blob the car is on: label every blob, take the one under
    // the sample patch. Road-coloured rocks and hills elsewhere drop out.
    c.connectedComponents(m.mask, m.labels, 4, c.CV_32S);
    const lbl = m.labels.data32S, mask = new Uint8Array(W * H);
    let seed = 0;
    for (let x = patch.x0; x <= patch.x1 && !seed; x++) seed = lbl[patch.y1 * W + x];
    if (seed) for (let p = 0; p < W * H; p++) mask[p] = lbl[p] === seed ? 1 : 0;
    m.mask.data.set(mask); // keep the clean blob for the bird's-eye debug view
    info.ms = performance.now() - t0;

    // Off road, the "road" blob fills (nearly) the whole row above the bonnet.
    let w = 0;
    for (let x = 0; x < W; x++) w += mask[patch.y0 * W + x];
    return { mask, offRoad: w > CFG.SAMPLE.MAX_WIDTH * W };
  }

  // How much the road bends ahead, 0..1, measured in the bird's-eye view:
  // map the tracked centres from the camera picture onto the ground
  // (perspectiveTransform), fit x = a*y^2 + b*y + c there, and use |a|.
  // On the ground a straight road is a straight line whatever the camera does.
  function bend(centers, widths, hood) {
    const K = CFG.CV, pts = [];
    // Leave out rows where the road is much wider than its neighbours suggest
    // (shade leaking in): width / (row - horizon) should be about the same.
    const ratios = [];
    for (let y = K.BEV_TOP; y < hood; y++) if (centers[y] >= 0) ratios.push(widths[y] / (y - m.horizon));
    const usual = ratios.length ? median(ratios.slice()) : 0;
    for (let y = K.BEV_TOP; y < hood; y++) {
      if (centers[y] < 0 || widths[y] / (y - m.horizon) > usual * K.WIDTH_OUTLIER) continue;
      pts.push(centers[y], y);
    }
    const n = pts.length / 2;
    if (n < CFG.BEND.MIN_ROWS) { info.fit = null; return CFG.BEND.SHORT; }
    const src = c.matFromArray(n, 1, c.CV_32FC2, pts), dst = new c.Mat();
    c.perspectiveTransform(src, dst, m.M);
    const g = dst.data32F, A = new c.Mat(n, 3, c.CV_32F), Bv = new c.Mat(n, 1, c.CV_32F), sol = new c.Mat();
    for (let i = 0; i < n; i++) {
      const Y = g[2 * i + 1] / CFG.H;
      A.data32F.set([Y * Y, Y, 1], 3 * i);
      Bv.data32F[i] = g[2 * i];
    }
    c.solve(A, Bv, sol, c.DECOMP_SVD);
    info.fit = Array.from(sol.data32F);
    [src, dst, A, Bv, sol].forEach(x => x.delete());
    return Math.min(1, Math.abs(info.fit[0]) / K.BEV_CURVE);
  }

  // The road blob warped to a top-down view, road in grey, with the fitted
  // centre curve in red.
  function drawBEV(ctx) {
    const { W, H } = CFG;
    c.warpPerspective(m.mask, m.bev, m.M, new c.Size(W, H));
    const out = ctx.createImageData(W, H), b = m.bev.data;
    for (let p = 0; p < W * H; p++) {
      const v = b[p] ? 140 : 20;
      out.data.set([v, v, v, 255], p * 4);
    }
    ctx.putImageData(out, 0, 0);
    const f = info.fit;
    if (f) {
      ctx.fillStyle = '#f00';
      for (let y = 0; y < H; y++) {
        const Y = y / H;
        ctx.fillRect(Math.round(f[0] * Y * Y + f[1] * Y + f[2]), y, 1, 1);
      }
    }
  }

  S.opencv = { ready, detect, bend, drawBEV, info };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/vision/track.js ----
// From a road mask to driving numbers: follow the road up from the bonnet,
// then say where it's heading (steering error), how far it can be seen
// (sight) and how much it bends (plain detector's bend measure).
(S => {
  'use strict';
  const { CFG } = S;

  // In one row, find the stretch of road pixels closest to x = near.
  // Returns { left, right, dist } or null. dist is 0 if `near` is inside it.
  // Holes up to MAX_GAP wide are bridged, so a centre strip or lane marking
  // doesn't split the road in two.
  function runNear(mask, y, near) {
    const W = CFG.W, row = y * W;
    let best = null, bestDist = Infinity;
    let x = 0;
    while (x < W) {
      if (!mask[row + x]) { x++; continue; }
      const left = x;
      let right = x;
      while (x < W) {
        if (mask[row + x]) { right = x; x++; continue; }
        let gap = 0;
        while (x + gap < W && !mask[row + x + gap] && gap <= CFG.MAX_GAP) gap++;
        if (gap > CFG.MAX_GAP || x + gap >= W) break;
        x += gap;
      }
      x = right + 1;
      if (right - left + 1 < CFG.MIN_RUN) continue;
      const dist = near < left ? left - near : near > right ? near - right : 0;
      if (dist < bestDist) { best = { left, right, dist }; bestDist = dist; }
    }
    return best;
  }

  // Walk up from just above the bonnet, following the road.
  // Returns { centers, widths }: road middle and width per row (-1 / 0 if none).
  function follow(mask, hood) {
    const { W, H } = CFG;
    const centers = new Int16Array(H).fill(-1);
    const widths = new Int16Array(H);
    const yTop = Math.floor(H * CFG.SCAN_TOP);
    let prev = W / 2, found = false, misses = 0;

    for (let y = hood - 1; y >= yTop; y--) {
      const run = runNear(mask, y, prev);
      // Accept the run if it touches (or nearly touches) where the road was
      // one row down. Comparing centres instead would break where the car
      // splits the road in two and the full road starts just above it.
      if (run && (!found || run.dist <= CFG.MAX_JUMP)) {
        const c = Math.round((run.left + run.right) / 2);
        centers[y] = c;
        widths[y] = run.right - run.left + 1;
        prev = c;
        found = true;
        misses = 0;
      } else if (found && ++misses > CFG.MAX_MISSES) {
        break; // lost the road (horizon, a bend out of view, ...)
      }
    }
    return { centers, widths };
  }

  // { err, sight }.
  // err: average road centre in the look-ahead band, -1 (far left) .. +1 (far
  // right), or null if the road can't be seen.
  // sight: how much of the road ahead is visible, 0..1. At night only the
  // headlight pool is lit (~6 rows) and the look-ahead band is black, so then
  // steer from the farthest rows that can be seen instead.
  function steerError(centers, hood) {
    const { W, H } = CFG;
    let top = -1;
    for (let y = 0; y < H; y++) if (centers[y] >= 0) { top = y; break; }
    if (top < 0) return { err: null, sight: 0 };
    const horizon = H * CFG.SCAN_TOP;
    const sight = Math.min(1, (hood - top) / (CFG.SIGHT.FULL * (hood - horizon)));

    let sum = 0, n = 0;
    for (let y = Math.floor(H * CFG.LOOK_TOP); y < Math.floor(H * CFG.LOOK_BOTTOM); y++) {
      if (centers[y] >= 0) { sum += centers[y]; n++; }
    }
    if (n < CFG.SIGHT.MIN_LOOK_ROWS) {
      sum = 0; n = 0;
      for (let y = top; y < top + CFG.SIGHT.FAR_ROWS; y++) if (centers[y] >= 0) { sum += centers[y]; n++; }
    }
    return { err: n ? (sum / n - W / 2) / (W / 2) : null, sight };
  }

  // How much the road bends ahead, 0 (straight) .. 1 (sharp), without OpenCV.
  // A straight road's centre line is a straight line in the picture (it runs
  // to the vanishing point); a bend curves it. So: fit a line through the near
  // half of the tracked centres and see how far the far third strays from it.
  // Measured in-game: straights stray under 1.5 px, a gentle bend 4-6 px.
  // Too little road visible (crest, tight bend): CFG.BEND.SHORT.
  function bendAhead(centers) {
    const pts = [];
    for (let y = 0; y < CFG.H; y++) if (centers[y] >= 0) pts.push([y, centers[y]]);
    const n = pts.length;
    if (n < CFG.BEND.MIN_ROWS) return CFG.BEND.SHORT;
    const near = pts.slice(n >> 1), far = pts.slice(0, Math.floor(n / 3));
    let sy = 0, sx = 0, syy = 0, syx = 0;
    for (const [y, x] of near) { sy += y; sx += x; syy += y * y; syx += y * x; }
    const k = near.length;
    const slope = (k * syx - sy * sx) / (k * syy - sy * sy || 1), icpt = (sx - slope * sy) / k;
    let dev = 0;
    for (const [y, x] of far) dev += x - (icpt + slope * y);
    return Math.min(1, Math.abs(dev / far.length) / CFG.BEND.PX);
  }

  S.track = { follow, steerError, bendAhead };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/vision/lanes.js ----
// Lane lines and lane keeping. Road markings are white: much brighter than
// the asphalt around them and colourless. The centre line is the marking in
// the middle half of the road; the lane to drive in is between it and the
// road's edge. Also the "teacher" for RoadNet's lane head.
(S => {
  'use strict';
  const { CFG } = S;

  // 1 where a pixel looks like a road marking: inside (or right at the edge
  // of) the road in its row, LINE_BRIGHT brighter than that row's road, and
  // nearly colourless.
  function lineMask(img, mask) {
    const { W, H } = CFG, K = CFG.LANE, d = img.data, out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const row = y * W;
      let x0 = W, x1 = -1, sum = 0, n = 0;
      for (let x = 0; x < W; x++) {
        if (!mask[row + x]) continue;
        if (x < x0) x0 = x;
        x1 = x;
        const i = (row + x) * 4;
        sum += d[i] + d[i + 1] + d[i + 2];
        n++;
      }
      if (n < CFG.MIN_RUN) continue;
      const road = sum / n / 3;
      for (let x = Math.max(0, x0 - 2); x <= Math.min(W - 1, x1 + 2); x++) {
        const i = (row + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
        if ((r + g + b) / 3 > road + K.LINE_BRIGHT && Math.max(r, g, b) - Math.min(r, g, b) < K.LINE_CHROMA) out[row + x] = 1;
      }
    }
    return out;
  }

  // How wide the road normally is in the picture. A road's width grows in
  // proportion to the distance below the horizon, so width / (row - horizon)
  // is about one number for every row. Learned slowly, and only from frames
  // where it doesn't suddenly jump: on a bridge the grey concrete walls look
  // like road and make it ~2x wider, and those frames must not teach it.
  let ratio = CFG.LANE.RATIO_START;
  function expectedWidth(centers, widths) {
    const { H } = CFG, hz = CFG.LANE.HORIZON, rs = [];
    for (let y = 0; y < H; y++) if (centers[y] >= 0 && y > hz + 4) rs.push(widths[y] / (y - hz));
    if (rs.length >= CFG.LANE.MIN_ROWS) {
      rs.sort((a, b) => a - b);
      const r = rs[rs.length >> 1];
      if (ratio === null) ratio = r;
      else if (r < ratio * CFG.LANE.WIDE) ratio += (r - ratio) * 0.02;
    }
    return y => (ratio === null ? null : ratio * (y - hz));
  }

  // Middle of the lane we drive in, per row (-1 where there's no centre line
  // to go by: single-track roads, a gap in the dashes). The centre line is
  // the markings within a quarter road width of the road's middle; our lane's
  // middle is a quarter of the *expected* road width beside it. Using the
  // road's measured edges instead put the lane on the bridge wall.
  function laneCenters(lines, centers, widths) {
    const { W, H } = CFG, side = CFG.LANE.SIDE, out = new Int16Array(H).fill(-1);
    const exp = expectedWidth(centers, widths);
    for (let y = 0; y < H; y++) {
      const ew = exp(y);
      if (centers[y] < 0 || ew === null || ew < CFG.LANE.MIN_WIDTH) continue;
      let sum = 0, n = 0;
      for (let x = Math.max(0, Math.ceil(centers[y] - ew / 4)); x <= Math.min(W - 1, Math.floor(centers[y] + ew / 4)); x++) {
        if (lines[y * W + x]) { sum += x; n++; }
      }
      if (!n) continue;
      const mid = sum / n;
      out[y] = Math.round(side === 'left' ? mid - ew / 4 : mid + ew / 4);
    }
    return out;
  }

  S.lanes = { lineMask, laneCenters };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/learn/roadnet.js ----
// RoadNet: the neural network that learns to see the road and its lanes.
//
// Design borrowed from two lightweight driving/segmentation papers:
//  - TwinLiteNet / TwinLiteNet+ (2023/2024): one small encoder, separate heads
//    for the drivable area and the lane lines, ~0.03-2 M weights.
//  - PP-LiteSeg (2022): SPPM, a cheap pyramid-pooling block for global context
//    (branches added, not concatenated), and UAFM, attention-weighted fusion
//    of the decoder with the encoder's skip connections.
//
//   frame 48x80x3 ─ conv16 ─────────────────────────────────── e1 ─┐
//         pool → 24x40 ─ sep24, sep24 ───────────────────── e2 ─┐   │
//         pool → 12x20 ─ sep40, sep40 ─────────────── e3 ─┐     │   │
//         pool →  6x10 ─ sep56                            │     │   │
//                 │                                       │     │   │
//   SPPM:  pool 6x10 (whole frame)  ─ 1x1 ─ up ─┐         │     │   │
//          pool 3x5 (quarters)      ─ 1x1 ─ up ─┼ add ─ sep56 = context
//          pool 2x2                 ─ 1x1 ─ up ─┘         │     │   │
//                 │                                       │     │   │
//   decoder: up, fuse(e3) ─ sep32, up, fuse(e2) ─ sep24, up, fuse(e1) ─ sep16
//            fuse(a, b) = a·gate_a + b·gate_b, gates = sigmoid(1x1 of [a, b])  (UAFM-style)
//                 │
//   heads:  ├─ 1x1 sigmoid → road area 48x80
//           ├─ 1x1 sigmoid → lane lines 48x80
//           └─ (from context) global avg pool ─ dense32 ─ dense2 → [steering error, bend]
//
// Every block uses operations tf.js can train in the browser (it has no
// gradient for dilated separable convolutions, which ASPP would need).
// It runs at half the eye's resolution (80x48) in a Web Worker on the CPU,
// so the game keeps the GPU and the main thread: trained on the GPU next to
// the game, one step took 1.5 s and the game dropped to 4 fps.
// build() is also sent as source text into the worker, so it must only use
// its arguments (tf, shape), nothing else from this file.
(S => {
  'use strict';

  function build(tf, shape) {
    const L = tf.layers;
    let k = 0;
    const id = n => `${n}_${k++}`;
    const sep = (x, filters) => {
      x = L.separableConv2d({ filters, kernelSize: 3, padding: 'same', useBias: false, name: id('sep') }).apply(x);
      x = L.batchNormalization({ name: id('bn') }).apply(x);
      return L.reLU({ name: id('relu') }).apply(x);
    };
    const conv1 = (x, filters, activation = 'relu') =>
      L.conv2d({ filters, kernelSize: 1, activation, name: id('c1') }).apply(x);
    const pool = (x, size) => L.averagePooling2d({ poolSize: size, strides: size, name: id('pool') }).apply(x);
    const maxp = x => L.maxPooling2d({ poolSize: 2, name: id('maxp') }).apply(x);
    const up = (x, size) => L.upSampling2d({ size, name: id('up') }).apply(x);

    // UAFM-style fusion: each input gets its own sigmoid gate computed from both.
    const fuse = (a, b) => {
      const ch = a.shape[a.shape.length - 1];
      const both = L.concatenate({ name: id('cat') }).apply([a, b]);
      const ga = conv1(both, ch, 'sigmoid'), gb = conv1(both, ch, 'sigmoid');
      return L.add({ name: id('fuse') }).apply([
        L.multiply({ name: id('ga') }).apply([a, ga]),
        L.multiply({ name: id('gb') }).apply([b, gb]),
      ]);
    };

    const { H, W } = shape;
    const input = tf.input({ shape: [H, W, 3], name: 'frame' });
    const e1 = L.conv2d({ filters: 16, kernelSize: 3, padding: 'same', activation: 'relu', name: 'e1' }).apply(input);
    const e2 = sep(sep(maxp(e1), 24), 24);
    const e3 = sep(sep(maxp(e2), 40), 40);
    const b = sep(maxp(e3), 56); // 12x20

    // SPPM: context from the whole frame, quarters and halves, added up.
    const g = H / 8, w = W / 8;
    const sppm = L.add({ name: 'sppm' }).apply([
      up(conv1(pool(b, [g, w]), 56), [g, w]),
      up(conv1(pool(b, [g / 2, w / 2]), 56), [g / 2, w / 2]),
      up(conv1(pool(b, [2, 2]), 56), [2, 2]),
    ]);
    const context = sep(sppm, 56);

    const d3 = sep(fuse(up(context, [2, 2]), conv1(e3, 56)), 32);
    const d2 = sep(fuse(up(d3, [2, 2]), conv1(e2, 32)), 24);
    const d1 = sep(fuse(up(d2, [2, 2]), conv1(e1, 24)), 16);

    const area = L.conv2d({ filters: 1, kernelSize: 1, activation: 'sigmoid', name: 'area' }).apply(d1);
    const lanes = L.conv2d({ filters: 1, kernelSize: 1, activation: 'sigmoid', name: 'lanes' }).apply(d1);
    let h = L.globalAveragePooling2d({ name: 'gap' }).apply(context);
    h = L.dense({ units: 32, activation: 'relu', name: 'drive_fc' }).apply(h);
    const drive = L.dense({ units: 2, name: 'drive' }).apply(h);

    return tf.model({ inputs: input, outputs: [area, lanes, drive], name: 'roadnet_v2' });
  }

  // The eye's 160x90 halved and padded to 48 rows, so three 2x poolings
  // divide evenly (48/8 = 6, 80/8 = 10).
  S.learnShape = { H: 48, W: 80 };
  S.roadnet = { build };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/learn/trainer.js ----
// Live training: OpenCV is the teacher. Frames where it's confident go to
// RoadNet with OpenCV's road mask, the lane markings and the driving numbers
// as the answers, and RoadNet trains on random batches of them while the car
// drives.
//
// All of it runs in a Web Worker (a background thread) on the CPU, at half
// resolution (80x48): the game keeps the GPU and the main thread. Trained on
// the GPU next to the game, one step took 1.5 s and the game dropped to 4 fps.
// The main thread only shrinks frames, posts them, and picks up predictions
// whenever they come back; it never waits for the network.
// Weights are saved in the browser (IndexedDB), so learning carries on across
// reloads.
(S => {
  'use strict';
  const { CFG } = S, L = CFG.LEARN;
  const { H, W } = S.learnShape; // 48x80

  const st = {
    status: 'off', // 'starting', 'ready', 'error: ...'
    on: L.ON,
    steps: 0, loss: 0, iou: 0, laneIou: 0, buffer: 0, added: 0,
    pred: null,      // Float32Array H*W, road probability per pixel (half resolution)
    lanes: null,     // Float32Array H*W, lane-marking probability per pixel
    drive: null,     // [err, bend] from the driving head
    predMs: 0, trainMs: 0, backend: '',
  };
  let worker = null, waiting = false, sinceAdd = 0;

  // The eye's 160x90 RGBA frame, halved (2x2 average) to 80x45 RGB, padded
  // with black rows to 80x48.
  function packFrame(img) {
    const out = new Uint8Array(H * W * 3), d = img.data, SW = CFG.W;
    for (let y = 0; y < CFG.H >> 1; y++) {
      for (let x = 0; x < W; x++) {
        const i = ((2 * y) * SW + 2 * x) * 4, j = i + SW * 4, o = (y * W + x) * 3;
        for (let c = 0; c < 3; c++) out[o + c] = (d[i + c] + d[i + 4 + c] + d[j + c] + d[j + 4 + c]) >> 2;
      }
    }
    return out;
  }
  // A 160x90 0/1 mask halved: 1 if at least `need` of the 4 pixels are 1.
  function packMask(mask, need) {
    const out = new Uint8Array(H * W), SW = CFG.W;
    for (let y = 0; y < CFG.H >> 1; y++) {
      for (let x = 0; x < W; x++) {
        const i = (2 * y) * SW + 2 * x;
        out[y * W + x] = (mask[i] + mask[i + 1] + mask[i + SW] + mask[i + SW + 1]) >= need ? 1 : 0;
      }
    }
    return out;
  }

  // Everything below runs inside the worker. It gets RoadNet's build()
  // as source text (self.build).
  const workerMain = (cfg, H, W) => {
    let tf = null, model = null, on = true, steps = 0;
    const buf = [];
    const SAVE = 'indexeddb://slorod-roadnet-v3', STEPS = '/slorod-roadnet-steps';

    function compile(m) {
      const area = (yt, yp) => tf.metrics.binaryCrossentropy(yt, yp).mean([1, 2]);
      const lanes = (yt, yp) => tf.tidy(() => {
        const p = yp.clipByValue(1e-6, 1 - 1e-6);
        const pos = yt.mul(p.log()).mul(cfg.LANE_WEIGHT), neg = tf.scalar(1).sub(yt).mul(tf.scalar(1).sub(p).log());
        return pos.add(neg).neg().mean([1, 2, 3]);
      });
      const drive = (yt, yp) => tf.losses.meanSquaredError(yt, yp, undefined, tf.Reduction.NONE).mean(1);
      m.compile({ optimizer: tf.train.adam(cfg.LR), loss: [area, lanes, drive] });
    }

    function iou(p, t) {
      let both = 0, either = 0;
      for (let i = 0; i < p.length; i++) {
        const a = p[i] > 0.5, b = t[i] === 1;
        if (a && b) both++;
        if (a || b) either++;
      }
      return either ? both / either : null;
    }

    async function loadSteps() {
      try { const r = await (await caches.open('slorod')).match(STEPS); return r ? Number(await r.text()) : 0; } catch { return 0; }
    }

    async function start() {
      importScripts(cfg.TFJS_URL);
      tf = self.tf;
      await tf.setBackend('cpu');
      await tf.ready();
      try {
        model = await tf.loadLayersModel(SAVE);
        steps = await loadSteps();
      } catch {
        model = self.build(tf, { H, W });
      }
      compile(model);
      postMessage({ type: 'ready', steps, params: model.countParams(), backend: tf.getBackend() });
      train();
    }

    async function train() {
      while (true) {
        await new Promise(r => setTimeout(r, cfg.TRAIN_GAP));
        if (!on || buf.length < cfg.MIN_SAMPLES) continue;
        const t0 = performance.now(), B = cfg.BATCH, n = H * W;
        const xs = new Uint8Array(B * n * 3), ms = new Uint8Array(B * n), ls = new Uint8Array(B * n), ds = new Float32Array(B * 2);
        for (let k = 0; k < B; k++) {
          const s = buf[Math.floor(Math.random() * buf.length)];
          xs.set(s.x, k * n * 3); ms.set(s.m, k * n); ls.set(s.l, k * n); ds.set(s.d, k * 2);
        }
        const x = tf.tidy(() => tf.tensor4d(xs, [B, H, W, 3], 'int32').toFloat().div(255));
        const y = tf.tidy(() => tf.tensor4d(ms, [B, H, W, 1], 'int32').toFloat());
        const l = tf.tidy(() => tf.tensor4d(ls, [B, H, W, 1], 'int32').toFloat());
        const d = tf.tensor2d(ds, [B, 2]);
        const loss = await model.trainOnBatch(x, [y, l, d]);
        tf.dispose([x, y, l, d]);
        steps++;
        postMessage({ type: 'step', steps, loss: Array.isArray(loss) ? loss[0] : loss, ms: performance.now() - t0, buffer: buf.length });
        if (steps % cfg.SAVE_EVERY === 0) {
          try {
            await model.save(SAVE);
            await (await caches.open('slorod')).put(STEPS, new Response(String(steps)));
          } catch (e) { postMessage({ type: 'log', text: 'save failed: ' + e.message }); }
        }
      }
    }

    onmessage = ({ data: m }) => {
      if (m.type === 'add') {
        if (buf.length < cfg.CAP) buf.push(m.s);
        else buf[Math.floor(Math.random() * cfg.CAP)] = m.s;
      } else if (m.type === 'predict' && model) {
        const t0 = performance.now();
        const [a, l, d] = tf.tidy(() => model.predict(tf.tensor4d(m.x, [1, H, W, 3], 'int32').toFloat().div(255)).map(t => t.dataSync()));
        postMessage({
          type: 'pred', area: a, lanes: l, drive: Array.from(d), ms: performance.now() - t0,
          iou: m.m ? iou(a, m.m) : null, laneIou: m.l ? iou(l, m.l) : null,
        }, [a.buffer, l.buffer]);
      } else if (m.type === 'predict') {
        postMessage({ type: 'pred', area: null, lanes: null, drive: null, ms: 0, iou: null, laneIou: null });
      } else if (m.type === 'pause') {
        on = m.on;
      } else if (m.type === 'reset' && tf) {
        tf.io.removeModel(SAVE).catch(() => {});
        model = self.build(tf, { H, W });
        compile(model);
        steps = 0;
      }
    };

    start().catch(e => postMessage({ type: 'error', text: e.message }));
  };

  // Start the worker once; true when the network is ready.
  function ready() {
    if (st.status === 'ready') return true;
    if (worker || !L.ON) return false;
    st.status = 'starting';
    const src = `self.build = ${S.roadnet.build.toString()};\n(${workerMain.toString()})(${JSON.stringify(L)}, ${H}, ${W});`;
    try {
      worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    } catch (e) {
      st.status = 'error: no worker (' + e.message + ')';
      return false;
    }
    worker.onerror = e => { st.status = 'error: ' + e.message; };
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'ready') {
        Object.assign(st, { status: 'ready', steps: m.steps, backend: m.backend });
        console.log(`[slorod] RoadNet ready in a worker (${m.backend}), ${m.params} weights, step ${m.steps}`);
      } else if (m.type === 'step') {
        Object.assign(st, { steps: m.steps, loss: m.loss, trainMs: m.ms, buffer: m.buffer });
      } else if (m.type === 'pred') {
        waiting = false;
        if (!m.area) return;
        Object.assign(st, { pred: m.area, lanes: m.lanes, drive: m.drive, predMs: m.ms });
        if (m.iou !== null) st.iou += (m.iou - st.iou) * 0.05;
        if (m.laneIou !== null) st.laneIou += (m.laneIou - st.laneIou) * 0.05;
      } else if (m.type === 'error') {
        st.status = 'error: ' + m.text;
        console.error('[slorod] RoadNet:', m.text);
      } else if (m.type === 'log') {
        console.log('[slorod] RoadNet:', m.text);
      }
    };
    return false;
  }

  // A confident OpenCV frame: keep every ADD_EVERY-th (neighbours are near
  // copies). The worker replaces a random old one when its buffer is full,
  // so it keeps a mix of everything it has driven through.
  function add(img, mask, lines, err, bend) {
    if (st.status !== 'ready' || ++sinceAdd < L.ADD_EVERY) return;
    sinceAdd = 0;
    const s = { x: packFrame(img), m: packMask(mask, 2), l: packMask(lines, 1), d: [err, bend] };
    worker.postMessage({ type: 'add', s }, [s.x.buffer, s.m.buffer, s.l.buffer]);
    st.added++;
  }

  // Ask the network to look at this frame (if it isn't busy with the last
  // one). With the teacher's masks, it also scores how well they agree.
  function predict(img, teacher, teacherLines) {
    if (st.status !== 'ready' || waiting) return;
    waiting = true;
    const x = packFrame(img), m = teacher ? packMask(teacher, 2) : null, l = teacherLines ? packMask(teacherLines, 1) : null;
    worker.postMessage({ type: 'predict', x, m, l }, [x.buffer, ...(m ? [m.buffer] : []), ...(l ? [l.buffer] : [])]);
  }

  function toggle() {
    st.on = !st.on;
    if (worker) worker.postMessage({ type: 'pause', on: st.on });
    console.log(`[slorod] RoadNet training ${st.on ? 'on' : 'paused'}`);
  }

  // Start again from scratch (wipes the saved weights).
  function reset() {
    if (worker) worker.postMessage({ type: 'reset' });
    Object.assign(st, { steps: 0, loss: 0, iou: 0, laneIou: 0 });
  }

  S.learn = { ready, add, predict, toggle, reset, state: st };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/control.js ----
// Driving: turn what vision found into inputs. Steering with the game's mouse
// control, throttle and brake with the arrow keys, target speed from bends,
// sight distance and darkness.
(S => {
  'use strict';
  const { CFG } = S;

  // Everything the debug view and the console want to see.
  const state = {
    autopilot: false, // F9
    errSmooth: 0,     // error smoothed over frames, so steering doesn't jitter
    steer: 0,         // -1 (full left) .. +1 (full right)
    pedal: null,      // 'THROTTLE', 'BRAKE' or null
    lostFor: 0,       // frames in a row without road
    speed: null,      // km/h from the speedometer
    target: 0,        // target speed right now
    bend: 0,          // bend ahead, smoothed
  };

  // Send a fake key event to the focused element, where real ones arrive
  // (the game ignores keys sent to document.body). Some games still read the
  // old keyCode/which, which the constructor can't set.
  function sendKey(type, k) {
    const e = new KeyboardEvent(type, { key: k.key, code: k.code, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { get: () => k.keyCode });
    Object.defineProperty(e, 'which', { get: () => k.keyCode });
    (document.activeElement || document.body).dispatchEvent(e);
  }

  // Hold the throttle, the brake or neither, only sending events on a change.
  function setPedal(name) {
    if (state.pedal === name) return;
    if (state.pedal) sendKey('keyup', CFG.KEYS[state.pedal]);
    if (name) sendKey('keydown', CFG.KEYS[name]);
    state.pedal = name;
  }

  // Put the "mouse" at the steering position. The game reads mousemove on
  // its canvas (not window or document), position relative to the window.
  function setSteer(s, game) {
    state.steer = Math.max(-1, Math.min(1, s));
    game.dispatchEvent(new MouseEvent('mousemove', {
      clientX: innerWidth * (0.5 + CFG.STEER.BAR * state.steer),
      clientY: innerHeight / 2,
      bubbles: true,
    }));
  }

  // Speed from the game's speedometer text ("40.2 KILOMETERS PER HOUR"), or null.
  function readSpeed() {
    for (const el of document.querySelectorAll('.stat-value')) {
      if (/KILOMETERS PER|MILES PER/i.test(el.parentElement?.textContent || '')) {
        const v = parseFloat(el.textContent);
        if (!isNaN(v)) return v;
      }
    }
    return null;
  }

  function stop(game) {
    setPedal(null);
    if (game) setSteer(0, game);
    state.errSmooth = 0;
  }

  function toggle(game) {
    state.autopilot = !state.autopilot;
    if (!state.autopilot) stop(game);
    console.log(`[slorod] autopilot ${state.autopilot ? 'ON' : 'off'}`);
  }

  // Called every frame with what vision found:
  //   err    steering error -1..+1, or null if there's no road
  //   bend   how much the road bends far ahead, 0..1
  //   sight  how much of the road ahead is visible, 0..1
  //   bright average frame brightness (night when low)
  function drive({ err, bend, sight, bright }, game) {
    const St = CFG.STEER, P = CFG.PEDAL;
    state.speed = readSpeed();
    if (!state.autopilot) return;

    // No road: brake to a stop and wait. Press R yourself to get back on the
    // road (a fake R press doesn't reset the car).
    if (err === null) {
      setPedal(state.speed > 1 ? 'BRAKE' : null);
      state.lostFor++;
      return;
    }
    state.lostFor = 0;

    state.errSmooth += (err - state.errSmooth) * St.SMOOTH;
    setSteer(state.errSmooth * St.GAIN, game);

    // Pedals: aim for a target speed, lower when a bend is coming.
    // Below target: throttle. Above by more than BRAKE_OVER: brake. In between: coast.
    // The bend estimate jumps around a bit, so drop the target fast, raise it slowly.
    state.bend = bend > state.bend ? bend : state.bend + (bend - state.bend) * 0.03;
    const slow = Math.min(1, Math.max(state.bend, Math.abs(state.errSmooth) * 2));
    let target = P.TARGET_KMH - (P.TARGET_KMH - P.MIN_KMH) * slow;
    // Can't see far (night, fog, crest): slow down like a driver would.
    // Squared, so a little sight gives a lot less speed.
    target = Math.min(target, P.BLIND_KMH + (P.TARGET_KMH - P.BLIND_KMH) * sight * sight);
    if (bright < P.DARK) target = Math.min(target, P.NIGHT_KMH);
    state.target = target;

    if (state.speed === null || state.speed < target) setPedal('THROTTLE');
    else if (state.speed > target + P.BRAKE_OVER) setPedal('BRAKE');
    else setPedal(null);
  }

  S.control = { state, drive, stop, toggle, setPedal };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/overlay.js ----
// The debug view in the top-right corner: what the "eye" sees, the bird's-eye
// road and a few lines of numbers. Only for looking at; nothing reads it back.
(S => {
  'use strict';
  const { CFG } = S;

  let box, octx, bctx, nctx, stats;
  const view = { visible: true };
  const ARROWS = { THROTTLE: '↑', BRAKE: '↓' };
  let frames = 0, lastT = performance.now(), fps = 0;

  function canvas(scale, extra = {}) {
    const c = document.createElement('canvas');
    c.width = CFG.W;
    c.height = CFG.H;
    Object.assign(c.style, {
      width: `${CFG.W * scale}px`,
      height: `${CFG.H * scale}px`,
      imageRendering: 'pixelated', // sharp pixels, no blur when scaled
      display: 'block',
      ...extra,
    });
    S.capture.own.add(c); // so it's never mistaken for the game canvas
    return c;
  }

  function build() {
    box = document.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      top: '10px',
      right: '10px',
      zIndex: '999999',          // stay above the game
      background: '#000c',       // black, slightly transparent
      padding: '6px',
      borderRadius: '6px',
      font: '12px monospace',
      color: '#0f0',
      pointerEvents: 'none',     // clicks pass through to the game
    });
    const frame = canvas(2), bev = canvas(1), nn = canvas(1);
    octx = frame.getContext('2d');
    bctx = bev.getContext('2d');
    nctx = nn.getContext('2d');
    // Bird's-eye road (OpenCV) and what RoadNet sees, side by side under the frame.
    const row = document.createElement('div');
    Object.assign(row.style, { display: 'flex', gap: '4px', marginTop: '4px' });
    row.append(bev, nn);
    stats = document.createElement('div');
    stats.style.whiteSpace = 'pre'; // keep the \n line breaks
    box.append(frame, row, stats);
    document.body.appendChild(box);
  }

  function toggle() {
    view.visible = !view.visible;
    box.style.display = view.visible ? '' : 'none';
  }

  // Frame with road pixels tinted magenta, the tracked centre line in red,
  // the look-ahead band in yellow, the screen middle in white, the bonnet edge
  // in cyan, the sample patch outlined in orange with the road colour swatch.
  function drawFrame(f) {
    const { W, H } = CFG, { img, mask, centers, err, hood, patch, swatch } = f;
    const out = new ImageData(new Uint8ClampedArray(img.data), W, H); // copy, keep the raw frame clean
    const d = out.data;
    for (let p = 0, i = 0; p < mask.length; p++, i += 4) {
      if (!mask[p]) continue;
      d[i] = (d[i] + 255) >> 1;
      d[i + 1] = d[i + 1] >> 1;
      d[i + 2] = (d[i + 2] + 255) >> 1;
    }
    octx.putImageData(out, 0, 0);

    const lookTop = Math.floor(H * CFG.LOOK_TOP), lookBottom = Math.floor(H * CFG.LOOK_BOTTOM);
    octx.fillStyle = '#ff03';
    octx.fillRect(0, lookTop, W, lookBottom - lookTop);
    octx.fillStyle = '#fff8';
    octx.fillRect(W / 2, 0, 1, H);
    octx.fillStyle = '#0ff';
    octx.fillRect(0, hood, W, 1);

    octx.strokeStyle = '#f80';
    octx.lineWidth = 1;
    octx.strokeRect(patch.x0 - 0.5, patch.y0 - 0.5, patch.x1 - patch.x0 + 2, patch.y1 - patch.y0 + 2);
    octx.fillStyle = `rgb(${swatch.r},${swatch.g},${swatch.b})`;
    octx.fillRect(2, 2, 10, 10);
    octx.strokeRect(1.5, 1.5, 11, 11);

    octx.fillStyle = '#f00';
    for (let y = 0; y < H; y++) if (centers[y] >= 0) octx.fillRect(centers[y], y, 1, 1);

    // Lane markings in yellow, the middle of our lane in blue.
    octx.fillStyle = '#ff0';
    for (let p = 0; p < W * H; p++) if (f.lines[p]) octx.fillRect(p % W, (p / W) | 0, 1, 1);
    octx.fillStyle = '#39f';
    for (let y = 0; y < H; y++) if (f.laneC[y] >= 0) octx.fillRect(f.laneC[y], y, 1, 1);

    if (err !== null) {
      const tx = Math.round(W / 2 + err * W / 2);
      octx.fillStyle = '#0f0';
      octx.fillRect(tx - 1, lookTop, 3, lookBottom - lookTop);
    }
  }

  // What RoadNet sees: the frame dimmed, road probability painted in cyan
  // (brighter = surer), its steering guess as a yellow tick.
  function drawNN(img) {
    const { W, H } = CFG, n = S.learn.state, out = nctx.createImageData(W, H), d = img.data, o = out.data;
    for (let p = 0, i = 0; p < W * H; p++, i += 4) {
      // The network works at half resolution: pixel (x, y) is its (x/2, y/2).
      const h = ((((p / W) | 0) >> 1) * S.learnShape.W) + ((p % W) >> 1);
      const q = n.pred ? n.pred[h] : 0, l = n.lanes ? n.lanes[h] : 0;
      o[i] = d[i] * 0.35 + 255 * l; o[i + 1] = d[i + 1] * 0.35 + 220 * q + 255 * l; o[i + 2] = d[i + 2] * 0.35 + 255 * q * (1 - l); o[i + 3] = 255;
    }
    nctx.putImageData(out, 0, 0);
    if (n.drive) {
      nctx.fillStyle = '#ff0';
      nctx.fillRect(Math.round(W / 2 + n.drive[0] * W / 2) - 1, Math.floor(H * CFG.LOOK_TOP), 3, 8);
    }
  }

  function draw(f) {
    if (!view.visible) return;
    drawFrame(f);
    if (f.useCV) S.opencv.drawBEV(bctx);
    drawNN(f.img);

    frames++;
    const now = performance.now();
    if (now - lastT > 1000) { fps = frames * 1000 / (now - lastT); frames = 0; lastT = now; }

    const c = S.control.state, { err, swatch } = f, sign = v => (v >= 0 ? '+' : '') + v.toFixed(2);
    const vision = f.useCV ? `OpenCV ${S.opencv.info.ms.toFixed(1)}ms`
      : CFG.VISION === 'opencv' ? 'plain (OpenCV loading)' : 'plain';
    const road = f.offRoad ? 'off road?' : err === null ? 'no road ahead'
      : `err ${sign(err)} ${Math.abs(err) < 0.05 ? 'straight' : err < 0 ? 'LEFT' : 'RIGHT'}`;
    const rejected = S.plain.state.rejected;
    stats.textContent =
      `game ${f.game.width}x${f.game.height} | eye ${CFG.W}x${CFG.H} | ${vision}\n` +
      ` fps ${fps.toFixed(0)} | capture ${f.captureMs.toFixed(1)}ms | brightness ${f.bright.toFixed(0)}\n` +
      ` road colour ${Math.round(swatch.r)},${Math.round(swatch.g)},${Math.round(swatch.b)}` +
      (rejected && !f.useCV ? ` (ignoring odd samples: ${rejected})` : '') + '\n' +
      ` hood row ${f.hood} | road ${f.rows} rows | ${f.inLane ? CFG.LANE.SIDE + ' lane' : 'road middle'} | ${road}\n` +
      ` autopilot ${c.autopilot ? 'ON' : 'off'} (${CFG.AUTOPILOT_KEY})` +
      (c.autopilot ? ` | steer ${sign(c.steer)} | bend ${c.bend.toFixed(2)} | sight ${f.sight.toFixed(2)}` +
        ` | ${c.speed === null ? '? ' : c.speed.toFixed(0)}/${c.target.toFixed(0)} km/h ${ARROWS[c.pedal] || '·'}` +
        (c.lostFor ? ` | lost ${c.lostFor}` : '') : '') + '\n' + nnLine();
  }

  function nnLine() {
    const n = S.learn.state;
    if (n.status !== 'ready') return ` RoadNet ${n.status}`;
    const guess = n.drive ? ` | err ${n.drive[0] >= 0 ? '+' : ''}${n.drive[0].toFixed(2)}` : '';
    return ` RoadNet ${n.on ? 'learning' : 'paused'} (${CFG.LEARN.KEY}) | step ${n.steps} | loss ${n.loss.toFixed(3)}` +
      ` | road IoU ${(n.iou * 100).toFixed(0)}% | lanes ${(n.laneIou * 100).toFixed(0)}% | memory ${n.buffer}/${CFG.LEARN.CAP}` +
      guess + ` | ${n.backend} worker: look ${n.predMs.toFixed(0)}ms, learn ${n.trainMs.toFixed(0)}ms`;
  }

  S.overlay = { build, draw, toggle, view };
})(window.__slorodMods = window.__slorodMods || {});

// ---- src/main.js ----
// Wires the modules together: once per screen frame, capture -> find the
// bonnet -> find the road -> follow it -> drive -> draw the debug view.
(S => {
  'use strict';
  const { CFG, capture, hood: Hood, plain, opencv, track, lanes, control, overlay, learn } = S;
  let frameNo = 0;

  function tick() {
    const game = capture.getGameCanvas();
    if (!game) return;

    const t0 = performance.now();
    const img = capture.captureFrame(game);
    const captureMs = performance.now() - t0;
    const bright = capture.brightness(img);

    const hood = Hood.find(img);
    const patch = Hood.patch(hood);

    const useCV = CFG.VISION === 'opencv' && opencv.ready();
    let { mask, offRoad } = useCV ? opencv.detect(img, hood, patch) : plain.detect(img, patch);
    const { centers, widths } = track.follow(mask, hood);
    const se = track.steerError(centers, hood);

    // Lane keeping: steer by the middle of our lane where the centre line can
    // be seen in the look-ahead band, else by the middle of the road.
    const lines = lanes.lineMask(img, mask);
    // "Off road" means the road colour fills the whole width near the car.
    // That also happens on bridges with grey concrete walls, but those have
    // white edge lines and a field never does: markings near the car = on road.
    let marks = 0;
    for (let p = patch.y0 * CFG.W; p < hood * CFG.W; p++) marks += lines[p];
    if (offRoad && marks >= CFG.LANE.ON_ROAD_MARKS) offRoad = false;
    const laneC = lanes.laneCenters(lines, centers, widths);
    let laneRows = 0;
    for (let y = Math.floor(CFG.H * CFG.LOOK_TOP); y < Math.floor(CFG.H * CFG.LOOK_BOTTOM); y++) if (laneC[y] >= 0) laneRows++;
    const inLane = CFG.LANE.SIDE !== 'centre' && laneRows >= CFG.LANE.MIN_ROWS;
    const steerBy = inLane ? track.steerError(laneC, hood).err : se.err;
    const err = offRoad ? null : steerBy;
    const bend = useCV ? opencv.bend(centers, widths, hood) : track.bendAhead(centers);

    control.drive({ err, bend, sight: se.sight, bright }, game);

    let rows = 0;
    for (const c of centers) if (c >= 0) rows++;

    // RoadNet: learn from OpenCV on frames where it's confident, and look at
    // every few frames itself.
    if (learn.ready()) {
      if (useCV && !offRoad && err !== null && rows >= CFG.LEARN.MIN_ROWS) learn.add(img, mask, lines, err, bend);
      if (frameNo % CFG.LEARN.PREDICT_EVERY === 0) learn.predict(img, useCV ? mask : null, useCV ? lines : null);
    }
    frameNo++;
    // Road colour swatch: the plain detector's learned colour, or (OpenCV)
    // just this frame's patch.
    const swatch = useCV ? plain.sampleRoad(img, patch) : plain.state.ref;
    overlay.draw({ img, mask, centers, err, hood, patch, swatch, useCV, offRoad, rows, lines, laneC, inLane,
      sight: se.sight, bright, captureMs, game });

    // Latest results, for poking around in the console: window.slorod.err etc.
    window.slorod = { frame: img, mask, centers, err, hood, offRoad, sight: se.sight, bend,
      ...control.state, game, CFG };
  }

  function start() {
    overlay.build();

    // Run once per screen repaint, the same timing the game draws on.
    // Pauses automatically while the tab is hidden.
    let n = 0;
    function loop(time) { // time: frame start in ms (same clock as performance.now); unused for now
      if (n++ % CFG.EVERY_N === 0) tick();
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);

    // F8: debug view, F9: autopilot. Ignore our own fake key events
    // (isTrusted is false for them).
    window.addEventListener('keydown', e => {
      if (!e.isTrusted) return;
      if (e.key === CFG.TOGGLE_KEY) overlay.toggle();
      if (e.key === CFG.AUTOPILOT_KEY) control.toggle(capture.getGameCanvas());
      if (e.key === CFG.LEARN.KEY) learn.toggle();
    });

    // Never leave a key stuck down: the loop pauses while the tab is hidden,
    // so drive() wouldn't get a chance to let go.
    document.addEventListener('visibilitychange', () => { if (document.hidden) control.setPedal(null); });

    console.log('[slorod] loaded — F8: debug view, F9: autopilot, F10: pause/resume RoadNet training');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})(window.__slorodMods = window.__slorodMods || {});
