// ==UserScript==
// @name         slorod — Slow Roads vision autopilot
// @namespace    slorod
// @version      0.4.0
// @description  drive Slow Roads from pixels: find the road in the frame, steer with the mouse, pedals with the arrow keys.
// @match        https://slowroads.io/*
// @run-at       document-start
// @grant        none
// @require      https://docs.opencv.org/4.10.0/opencv.js
// ==/UserScript==

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Make WebGL frames readable.
  // WebGL has two buffers, so by default preserveDrawingBuffer is false which swaps the 
  // front buffer and back buffer, so when we draw in the back buffer, its directyl swapped
  // By default WebGL clears its buffer after each frame is shown, so reading the
  // canvas later gives a black image. We patch getContext BEFORE the game runs
  // so every WebGL context keeps its last frame (preserveDrawingBuffer: true).
  // ---------------------------------------------------------------------------
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
      attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true });
    }
    return origGetContext.call(this, type, attrs);
  };

  const CFG = {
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
      L_TOL: 60,         // |L - road L|, wide: shade and distance change brightness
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
      MIN_BRIGHT: 200,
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
    PEDAL: {
      TARGET_KMH: 80,    // speed on a straight
      MIN_KMH: 40,       // speed in the sharpest bends
      BRAKE_OVER: 3,     // brake when this many km/h over target; coast in between
    },
    BEND: {
      PX: 16,            // far road this many pixels off the near road's line = sharpest bend
      MIN_ROWS: 10,      // fewer tracked rows than this: can't judge, use SHORT
      SHORT: 0.5,
    },
  };

  // Find the game canvas once and cache it. Only search again if it was removed
  // from the page (e.g. the game recreated it). Skip our own overlay canvas,
  // which is also on the page.
  let gameCanvas = null;
  function getGameCanvas() {
    if (!gameCanvas || !gameCanvas.isConnected) {
      const all = [...document.querySelectorAll('canvas')];
      // The page also has small hidden canvases (80x48), so take the biggest.
      gameCanvas = all
        .filter(c => c !== overlay)
        .sort((a, b) => b.width * b.height - a.width * a.height)[0] || null;
      if (gameCanvas) {
        console.log(`[slorod] game canvas found (${all.length} canvas(es) on page, incl. ours)`);
      }
    }
    return gameCanvas;
  }

  const small = document.createElement('canvas');
  small.width = CFG.W; small.height = CFG.H;
  const sctx = small.getContext('2d', { willReadFrequently: true });

  function captureFrame(game) {
    sctx.drawImage(game, 0, 0, CFG.W, CFG.H);
    return sctx.getImageData(0, 0, CFG.W, CFG.H); // RGBA, W*H*4 bytes
  }

  // ---------------------------------------------------------------------------
  // Road detection
  // ---------------------------------------------------------------------------

  // The sample patch, as { x0, x1, y0, y1 } (inclusive), just above the bonnet.
  function samplePatch(hood) {
    const S = CFG.SAMPLE, cx = CFG.W >> 1;
    const y1 = Math.max(0, hood - 1 - S.GAP);
    return { x0: cx - S.HALF_WIDTH, x1: cx + S.HALF_WIDTH, y0: Math.max(0, y1 - S.ROWS + 1), y1 };
  }

  function median(arr) {
    arr.sort((a, b) => a - b);
    return arr[arr.length >> 1];
  }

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

  // The road colour we match against, kept between frames.
  let roadRef = null, rejected = 0;

  // Move the reference a little toward the new sample. Ignore samples that are
  // suddenly very different (we drove onto grass, a big shadow), but if they
  // keep coming, accept them: the scenery really changed, or the first
  // reference was wrong.
  function updateRoadRef(sample, img, patch) {
    const S = CFG.SAMPLE;
    if (!roadRef || ++rejected > S.RESET_AFTER) {
      // Only switch to the new colour if it looks like a road: it has to
      // stop on both sides of the car. Otherwise, sitting in a field, we'd
      // learn grass as the road colour and happily drive across it.
      if (roadRef && !hasEdges(img, sample, patch.y0)) return;
      roadRef = { ...sample };
      rejected = 0;
      return;
    }
    if (colourDist(sample, roadRef) > S.MAX_JUMP) return; // `rejected` already counted
    rejected = 0;
    for (const k of ['r', 'g', 'b']) roadRef[k] += (sample[k] - roadRef[k]) * S.SMOOTH;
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

  // 1 for every pixel close to the road colour, 0 otherwise.
  function roadMask(img, ref) {
    const d = img.data, M = CFG.MATCH;
    const refRG = ref.r - ref.g, refGB = ref.g - ref.b, refBright = (ref.r + ref.g + ref.b) / 3;
    const mask = new Uint8Array(CFG.W * CFG.H);
    for (let p = 0, i = 0; p < mask.length; p++, i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const tint = Math.abs(r - g - refRG) + Math.abs(g - b - refGB);
      const bright = Math.abs((r + g + b) / 3 - refBright);
      mask[p] = (tint <= M.TINT_TOL && bright <= M.BRIGHT_TOL) ? 1 : 0;
    }
    return mask;
  }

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

  // First row of the bonnet, found from the bottom up along the centre column.
  // Returns H if there's no bonnet (a different camera).
  function findHood(img) {
    const { W, H } = CFG, d = img.data, x = W >> 1, K = CFG.HOOD;
    let y = H - 1;
    for (; y >= 0; y--) {
      const i = (y * W + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (chroma > K.MAX_CHROMA || (r + g + b) / 3 < K.MIN_BRIGHT) break;
    }
    return y + 1;
  }

  // Walk up from just above the bonnet, following the road.
  // centers[y] = road middle in that row, or -1 if not found.
  let widths = new Int16Array(CFG.H); // road width per row from the last trackRoad
  function trackRoad(mask, hood) {
    const { W, H } = CFG;
    const centers = new Int16Array(H).fill(-1);
    widths = new Int16Array(H);
    const yBottom = hood - 1;
    const yTop = Math.floor(H * CFG.SCAN_TOP);
    let prev = W / 2, found = false, misses = 0;

    for (let y = yBottom; y >= yTop; y--) {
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
    return centers;
  }

  // Average road centre in the look-ahead band, as -1 (far left) .. +1 (far right).
  // null if we can't see the road there.
  function steerError(centers) {
    const { W, H } = CFG;
    let sum = 0, n = 0;
    for (let y = Math.floor(H * CFG.LOOK_TOP); y < Math.floor(H * CFG.LOOK_BOTTOM); y++) {
      if (centers[y] >= 0) { sum += centers[y]; n++; }
    }
    return n ? (sum / n - W / 2) / (W / 2) : null;
  }

  // How much the road bends ahead, 0 (straight) .. 1 (sharp).
  // A straight road's centre line is a straight line in the picture (it runs
  // to the vanishing point); a bend curves it. So: fit a line through the near
  // half of the tracked centres and see how far the far third strays from it.
  // Measured in-game: straights stray under 1.5 px, a gentle bend 4-6 px, and
  // it shows up before the steering error grows.
  // If only a short stretch of road is visible (crest, tight bend), return
  // CFG.BEND.SHORT: be careful, but don't crawl.
  function bendAhead(centers) {
    const pts = [];
    for (let y = 0; y < CFG.H; y++) if (centers[y] >= 0) pts.push([y, centers[y]]);
    const n = pts.length;
    if (n < CFG.BEND.MIN_ROWS) return CFG.BEND.SHORT;
    const near = pts.slice(n >> 1), far = pts.slice(0, Math.floor(n / 3));
    let sy = 0, sx = 0, syy = 0, syx = 0;
    for (const [y, x] of near) { sy += y; sx += x; syy += y * y; syx += y * x; }
    const m = near.length;
    const slope = (m * syx - sy * sx) / (m * syy - sy * sy || 1), icpt = (sx - slope * sy) / m;
    let dev = 0;
    for (const [y, x] of far) dev += x - (icpt + slope * y);
    return Math.min(1, Math.abs(dev / far.length) / CFG.BEND.PX);
  }

  // ---------------------------------------------------------------------------
  // OpenCV road detection
  // ---------------------------------------------------------------------------
  // OpenCV.js comes from @require. Its WebAssembly needs a moment to start, so
  // `cvLib` stays null until it's ready and the plain detector is used meanwhile.
  let cvLib = null, cvWaiting = false, cvMs = 0;
  const cvm = {}; // Mats allocated once and reused every frame (they must be freed by hand)

  function initOpenCV() {
    if (cvWaiting) return;
    const lib = typeof cv !== 'undefined' ? cv : window.cv;
    if (!lib) return;
    cvWaiting = true;
    const ready = m => {
      cvLib = m;
      setupCV();
      console.log('[slorod] OpenCV ready');
    };
    if (lib.Mat) ready(lib);
    else if (typeof lib.then === 'function') lib.then(m => ready(m.Mat ? m : lib));
    else lib.onRuntimeInitialized = () => ready(lib);
  }

  function setupCV() {
    const c = cvLib, { W, H } = CFG, K = CFG.CV;
    cvm.src = new c.Mat(H, W, c.CV_8UC4);
    cvm.rgb = new c.Mat();
    cvm.lab = new c.Mat();
    cvm.lo = new c.Mat(H, W, c.CV_8UC3);
    cvm.hi = new c.Mat(H, W, c.CV_8UC3);
    cvm.mask = new c.Mat();
    cvm.labels = new c.Mat();
    cvm.bev = new c.Mat();
    cvm.kClose = c.getStructuringElement(c.MORPH_RECT, new c.Size(K.CLOSE[0], K.CLOSE[1]));
    cvm.kOpen = c.getStructuringElement(c.MORPH_RECT, new c.Size(K.OPEN[0], K.OPEN[1]));
    const s = c.matFromArray(4, 1, c.CV_32FC2, K.BEV_SRC), d = c.matFromArray(4, 1, c.CV_32FC2, K.BEV_DST);
    cvm.M = c.getPerspectiveTransform(s, d);
    s.delete(); d.delete();
    // Horizon row: where the trapezoid's two sides meet. A real road's width
    // in the picture grows in proportion to (row - horizon).
    const [x0, y0, x1, , x2, y2, x3] = K.BEV_SRC;
    const lSlope = (x3 - x0) / (y2 - y0), rSlope = (x2 - x1) / (y2 - y0);
    cvm.horizon = y0 + (x1 - x0) / (lSlope - rSlope);
  }

  // Road mask from OpenCV. The road colour is sampled fresh every frame (median
  // of the patch above the bonnet, in Lab). No memory is needed: off the road
  // the "road" blob fills the whole width and the off-road check catches it.
  // Returns a Uint8Array (1 = road), the same shape the plain detector gives.
  function cvRoadMask(img, hood, patch) {
    const c = cvLib, { W, H } = CFG, K = CFG.CV, t0 = performance.now();
    cvm.src.data.set(img.data);
    c.cvtColor(cvm.src, cvm.rgb, c.COLOR_RGBA2RGB);
    c.cvtColor(cvm.rgb, cvm.lab, c.COLOR_RGB2Lab);

    const lab = cvm.lab.data, ch = [[], [], []];
    for (let y = patch.y0; y <= patch.y1; y++)
      for (let x = patch.x0; x <= patch.x1; x++) {
        const i = (y * W + x) * 3;
        ch[0].push(lab[i]); ch[1].push(lab[i + 1]); ch[2].push(lab[i + 2]);
      }
    const [L, A, B] = ch.map(median);
    cvm.lo.setTo(new c.Scalar(L - K.L_TOL, A - K.AB_TOL, B - K.AB_TOL, 0));
    cvm.hi.setTo(new c.Scalar(L + K.L_TOL, A + K.AB_TOL, B + K.AB_TOL, 0));
    c.inRange(cvm.lab, cvm.lo, cvm.hi, cvm.mask);

    c.morphologyEx(cvm.mask, cvm.mask, c.MORPH_CLOSE, cvm.kClose);
    c.morphologyEx(cvm.mask, cvm.mask, c.MORPH_OPEN, cvm.kOpen);
    // Cut at the bonnet so the blob can't run around the car.
    cvm.mask.data.fill(0, hood * W);

    // Keep only the blob the car is on: label every blob, take the one under
    // the sample patch. Road-coloured rocks and hills elsewhere drop out.
    c.connectedComponents(cvm.mask, cvm.labels, 4, c.CV_32S);
    const lbl = cvm.labels.data32S, out = new Uint8Array(W * H);
    let seed = 0;
    for (let x = patch.x0; x <= patch.x1 && !seed; x++) seed = lbl[patch.y1 * W + x];
    if (seed) for (let p = 0; p < W * H; p++) out[p] = lbl[p] === seed ? 1 : 0;
    cvm.mask.data.set(out); // keep the clean blob for the bird's-eye debug view
    cvMs = performance.now() - t0;
    return out;
  }

  // How much the road bends ahead, 0..1, measured in the bird's-eye view:
  // map the tracked centres from the camera picture onto the ground
  // (perspectiveTransform), fit x = a*y^2 + b*y + c there, and use |a|.
  // On the ground a straight road is a straight line whatever the camera does.
  let bevFit = null; // last fit, for the debug view
  function bendBEV(centers, hood) {
    const c = cvLib, K = CFG.CV, pts = [];
    // Leave out rows where the road is much wider than its neighbours suggest:
    // width / (row - horizon) should be about the same on every row.
    const ratios = [];
    for (let y = K.BEV_TOP; y < hood; y++) if (centers[y] >= 0) ratios.push(widths[y] / (y - cvm.horizon));
    const usual = ratios.length ? median(ratios.slice()) : 0;
    for (let y = K.BEV_TOP; y < hood; y++) {
      if (centers[y] < 0 || widths[y] / (y - cvm.horizon) > usual * K.WIDTH_OUTLIER) continue;
      pts.push(centers[y], y);
    }
    const n = pts.length / 2;
    if (n < CFG.BEND.MIN_ROWS) { bevFit = null; return CFG.BEND.SHORT; }
    const src = c.matFromArray(n, 1, c.CV_32FC2, pts), dst = new c.Mat();
    c.perspectiveTransform(src, dst, cvm.M);
    const g = dst.data32F, A = new c.Mat(n, 3, c.CV_32F), Bv = new c.Mat(n, 1, c.CV_32F), sol = new c.Mat();
    for (let i = 0; i < n; i++) {
      const Y = g[2 * i + 1] / CFG.H;
      A.data32F.set([Y * Y, Y, 1], 3 * i);
      Bv.data32F[i] = g[2 * i];
    }
    c.solve(A, Bv, sol, c.DECOMP_SVD);
    bevFit = Array.from(sol.data32F);
    [src, dst, A, Bv, sol].forEach(m => m.delete());
    return Math.min(1, Math.abs(bevFit[0]) / K.BEV_CURVE);
  }

  // ---------------------------------------------------------------------------
  // Driving: turn the error into arrow key presses (steer, throttle, brake)
  // ---------------------------------------------------------------------------
  let autopilot = false;  // F9
  let errSmooth = 0;      // error smoothed over frames, so steering doesn't jitter
  let steer = 0;          // -1 (full left) .. +1 (full right), for the stats
  let pedal = null;       // 'THROTTLE', 'BRAKE' or null
  let lostFor = 0;        // frames in a row without road
  let speed = null;       // km/h from the speedometer
  let target = 0;         // target speed right now

  // Send a fake key event to the focused element, where real ones arrive.
  // Some games still read the old keyCode/which, which the constructor can't set.
  function sendKey(type, k) {
    const e = new KeyboardEvent(type, { key: k.key, code: k.code, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { get: () => k.keyCode });
    Object.defineProperty(e, 'which', { get: () => k.keyCode });
    (document.activeElement || document.body).dispatchEvent(e);
  }

  // Hold the throttle, the brake or neither, only sending events on a change.
  function setPedal(name) {
    if (pedal === name) return;
    if (pedal) sendKey('keyup', CFG.KEYS[pedal]);
    if (name) sendKey('keydown', CFG.KEYS[name]);
    pedal = name;
  }

  // Put the "mouse" at the steering position. The game reads mousemove on
  // its canvas (not window or document), position relative to the window.
  function setSteer(s, game) {
    steer = Math.max(-1, Math.min(1, s));
    game.dispatchEvent(new MouseEvent('mousemove', {
      clientX: innerWidth * (0.5 + CFG.STEER.BAR * steer),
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
    errSmooth = 0;
  }

  let bend = 0;           // bend ahead, for the stats

  // Called every frame with the steering error (-1..+1, or null if no road)
  // and how much the road bends far ahead (0..1).
  function drive(err, game, bendNow = 0) {
    const S = CFG.STEER, P = CFG.PEDAL;
    speed = readSpeed();
    if (!autopilot) return;

    // No road: brake to a stop and wait. Press R yourself to get back on the
    // road (a fake R press doesn't reset the car).
    if (err === null) {
      setPedal(speed > 1 ? 'BRAKE' : null);
      lostFor++;
      return;
    }
    lostFor = 0;

    errSmooth += (err - errSmooth) * S.SMOOTH;
    setSteer(errSmooth * S.GAIN, game);

    // Pedals: aim for a target speed, lower when a bend is coming.
    // Below target: throttle. Above by more than BRAKE_OVER: brake. In between: coast.
    // The bend estimate jumps around a bit, so drop the target fast, raise it slowly.
    bend = bendNow > bend ? bendNow : bend + (bendNow - bend) * 0.03;
    const slow = Math.min(1, Math.max(bend, Math.abs(errSmooth) * 2));
    target = P.TARGET_KMH - (P.TARGET_KMH - P.MIN_KMH) * slow;
    if (speed === null || speed < target) setPedal('THROTTLE');
    else if (speed > target + P.BRAKE_OVER) setPedal('BRAKE');
    else setPedal(null);
  }

  let overlay, octx, stats, visible = true, bevCanvas, bctx;
  
function buildOverlay() {
    const box = document.createElement('div');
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

    overlay = document.createElement('canvas');
    overlay.width = CFG.W;
    overlay.height = CFG.H;
    Object.assign(overlay.style, {
      width: `${CFG.W * 2}px`,   // show the tiny frame at 2x size
      height: `${CFG.H * 2}px`,
      imageRendering: 'pixelated', // sharp pixels, no blur when scaled
      display: 'block',
    });

    octx = overlay.getContext('2d');

    // Bird's-eye view of the road blob (OpenCV only), next to the frame.
    bevCanvas = document.createElement('canvas');
    bevCanvas.width = CFG.W;
    bevCanvas.height = CFG.H;
    Object.assign(bevCanvas.style, {
      width: `${CFG.W}px`,
      height: `${CFG.H}px`,
      imageRendering: 'pixelated',
      display: 'block',
      marginTop: '4px',
    });
    bctx = bevCanvas.getContext('2d');

    stats = document.createElement('div');
    stats.style.whiteSpace = 'pre'; // keep the \n line break in the stats text

    box.append(overlay, bevCanvas, stats);
    document.body.appendChild(box);
    window.addEventListener('keydown', e => {
      if (e.key === CFG.TOGGLE_KEY) { visible = !visible; box.style.display = visible ? '' : 'none'; }
    });
  }

  let frames = 0, lastT = performance.now(), fps = 0;
  const ARROWS = { THROTTLE: '↑', BRAKE: '↓' };

  function tick() {
    const game = getGameCanvas();
    if (!game || !overlay) return;

    const t0 = performance.now();
    const img = captureFrame(game);
    const ms = performance.now() - t0;

    let sum = 0;
    for (let i = 0; i < img.data.length; i += 4) sum += img.data[i] + img.data[i + 1] + img.data[i + 2];
    const avg = sum / (img.data.length / 4) / 3;

    const hood = findHood(img);
    const patch = samplePatch(hood);
    // No bonnet (title screen, menus): nothing to learn from, skip the frame.
    if (hood >= CFG.H) { drive(null, game); return; }

    if (CFG.VISION === 'opencv' && !cvLib) initOpenCV();
    const useCV = CFG.VISION === 'opencv' && cvLib;
    let mask, offRoad;
    if (useCV) {
      roadRef = sampleRoad(img, patch); // only for the swatch in the debug view
      mask = cvRoadMask(img, hood, patch);
      // Off road, the "road" blob fills (nearly) the whole row above the bonnet.
      let w = 0;
      for (let x = 0; x < CFG.W; x++) w += mask[patch.y0 * CFG.W + x];
      offRoad = w > CFG.SAMPLE.MAX_WIDTH * CFG.W;
    } else {
      updateRoadRef(sampleRoad(img, patch), img, patch);
      mask = roadMask(img, roadRef);
      // If the "road" fills nearly the whole row above the bonnet, we're in a
      // field (or the colour is wrong): don't steer on that.
      offRoad = rowMatches(img, roadRef, patch.y0) > CFG.SAMPLE.MAX_WIDTH * CFG.W;
    }
    const centers = trackRoad(mask, hood);
    const err = offRoad ? null : steerError(centers);
    let rows = 0;
    for (const c of centers) if (c >= 0) rows++;

    drive(err, game, useCV ? bendBEV(centers, hood) : bendAhead(centers));

    if (visible) {
      drawDebug(img, mask, centers, err, hood, patch);
      if (useCV) drawBEV();
      frames++;
      const now = performance.now();
      if (now - lastT > 1000) { fps = frames * 1000 / (now - lastT); frames = 0; lastT = now; }
      stats.textContent =
        `game ${game.width}x${game.height} | eye ${CFG.W}x${CFG.H} | ` +
        (useCV ? `OpenCV ${cvMs.toFixed(1)}ms` : CFG.VISION === 'opencv' ? 'plain (OpenCV loading)' : 'plain') + '\n' +
        ` fps ${fps.toFixed(0)} | capture ${ms.toFixed(1)}ms | brightness ${avg.toFixed(0)}\n` +
        ` road colour ${Math.round(roadRef.r)},${Math.round(roadRef.g)},${Math.round(roadRef.b)}` +
        (rejected ? ` (ignoring odd samples: ${rejected})` : '') + '\n' +
        ` hood row ${hood} | road ${rows} rows | ` +
        (offRoad ? 'off road?' : err === null ? 'no road ahead' :
          `err ${err >= 0 ? '+' : ''}${err.toFixed(2)} ${Math.abs(err) < 0.05 ? 'straight' : err < 0 ? 'LEFT' : 'RIGHT'}`) + '\n' +
        ` autopilot ${autopilot ? 'ON' : 'off'} (${CFG.AUTOPILOT_KEY})` +
        (autopilot ? ` | steer ${steer >= 0 ? '+' : ''}${steer.toFixed(2)}` +
          ` | bend ${bend.toFixed(2)} | ${speed === null ? '? ' : speed.toFixed(0)}/${target.toFixed(0)} km/h ${ARROWS[pedal] || '·'}` +
          (lostFor ? ` | lost ${lostFor}` : '') : '');
    }

    // Expose latest results for poking around in the console: window.slorod.err etc.
    window.slorod = { frame: img, mask, centers, err, hood, roadRef, autopilot, steer, speed, pedal, bend, target, game, CFG };
  }

  // Frame with road pixels tinted magenta, the tracked centre line in red,
  // the look-ahead band in yellow, the screen middle in white, the bonnet edge in
  // cyan, the sample patch outlined in orange with the road colour as a swatch.
  function drawDebug(img, mask, centers, err, hood, patch) {
    const { W, H } = CFG;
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
    octx.fillStyle = `rgb(${roadRef.r},${roadRef.g},${roadRef.b})`;
    octx.fillRect(2, 2, 10, 10);
    octx.strokeRect(1.5, 1.5, 11, 11);

    octx.fillStyle = '#f00';
    for (let y = 0; y < H; y++) if (centers[y] >= 0) octx.fillRect(centers[y], y, 1, 1);

    if (err !== null) {
      const tx = Math.round(W / 2 + err * W / 2);
      octx.fillStyle = '#0f0';
      octx.fillRect(tx - 1, lookTop, 3, lookBottom - lookTop);
    }
  }

  // The road blob warped to a top-down view (warpPerspective), road in grey,
  // with the fitted centre curve in red.
  function drawBEV() {
    const c = cvLib, { W, H } = CFG;
    c.warpPerspective(cvm.mask, cvm.bev, cvm.M, new c.Size(W, H));
    const out = bctx.createImageData(W, H), b = cvm.bev.data;
    for (let p = 0; p < W * H; p++) {
      const v = b[p] ? 140 : 20;
      out.data.set([v, v, v, 255], p * 4);
    }
    bctx.putImageData(out, 0, 0);
    if (bevFit) {
      bctx.fillStyle = '#f00';
      for (let y = 0; y < H; y++) {
        const Y = y / H, x = bevFit[0] * Y * Y + bevFit[1] * Y + bevFit[2];
        bctx.fillRect(Math.round(x), y, 1, 1);
      }
    }
  }

  function start() {
    buildOverlay();
    // Run once per screen repaint, the same timing the game draws on.
    // Pauses automatically while the tab is hidden.
    let n = 0;
    function loop(time) { 
      // time here is frame that starts in ms (same clock as performance.now) 
      if (n++ % CFG.EVERY_N === 0) tick();
      requestAnimationFrame(loop); // ask to be called again next frame
    }

    requestAnimationFrame(loop);

    // Autopilot on/off. Ignore our own fake events (isTrusted is false for them).
    window.addEventListener('keydown', e => {
      if (!e.isTrusted || e.key !== CFG.AUTOPILOT_KEY) return;
      autopilot = !autopilot;
      if (!autopilot) stop(getGameCanvas());
      console.log(`[slorod] autopilot ${autopilot ? 'ON' : 'off'}`);
    });

    // Never leave a key stuck down: the loop pauses while the tab is hidden,
    // so drive() wouldn't get a chance to let go.
    document.addEventListener('visibilitychange', () => { if (document.hidden) setPedal(null); });

    console.log('[slorod] loaded — F8: debug view, F9: autopilot');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
