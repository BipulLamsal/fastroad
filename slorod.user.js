// ==UserScript==
// @name         slorod — Slow Roads vision autopilot
// @namespace    slorod
// @version      0.2.0
// @description  capture frames from the Slow Roads WebGL canvas, find the road, show a debug view.
// @match        https://slowroads.io/*
// @run-at       document-start
// @grant        none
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
    MAX_JUMP: 20,    // a row's road must be at most this far from the previous row's centre
    MAX_MISSES: 4,   // rows in a row with no road before we stop tracking

    AUTOPILOT_KEY: 'F9', // autopilot on/off (starts off)

    // Keys the autopilot presses.
    KEYS: {
      LEFT:     { key: 'ArrowLeft',  code: 'ArrowLeft',  keyCode: 37 },
      RIGHT:    { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
      THROTTLE: { key: 'ArrowUp',    code: 'ArrowUp',    keyCode: 38 },
      BRAKE:    { key: 'ArrowDown',  code: 'ArrowDown',  keyCode: 40 },
    },

    // Keys are only on or off, so "a little left" or "half throttle" is done
    // by tapping: the key is held on a share of the frames ("duty").
    STEER: {
      GAIN: 1.5,         // error -> share of frames held (err 0.4 -> 60%)
      DEAD_ZONE: 0.04,   // errors smaller than this: don't steer at all
      SMOOTH: 0.3,       // how fast the steering follows the error (1 = instantly)
    },
    PEDAL: {
      THROTTLE: 0.6,     // throttle share on a straight; drops to 0 as the bend gets sharper
      BRAKE_ABOVE: 0.5,  // brake when the (smoothed) error is bigger than this
      BRAKE: 0.4,        // brake share while braking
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
  function updateRoadRef(sample) {
    const S = CFG.SAMPLE;
    if (!roadRef || ++rejected > S.RESET_AFTER) {
      roadRef = { ...sample };
      rejected = 0;
      return;
    }
    if (colourDist(sample, roadRef) > S.MAX_JUMP) return; // `rejected` already counted
    rejected = 0;
    for (const k of ['r', 'g', 'b']) roadRef[k] += (sample[k] - roadRef[k]) * S.SMOOTH;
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
  function runNear(mask, y, near) {
    const W = CFG.W, row = y * W;
    let best = null, bestDist = Infinity;
    let x = 0;
    while (x < W) {
      if (!mask[row + x]) { x++; continue; }
      const left = x;
      while (x < W && mask[row + x]) x++;
      const right = x - 1;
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
  function trackRoad(mask, hood) {
    const { W, H } = CFG;
    const centers = new Int16Array(H).fill(-1);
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

  // ---------------------------------------------------------------------------
  // Driving: turn the error into arrow key presses (steer, throttle, brake)
  // ---------------------------------------------------------------------------
  let autopilot = false;  // F9
  let errSmooth = 0;      // error smoothed over frames, so steering doesn't jitter

  // Two independent "axes": steering (left/right) and pedals (throttle/brake).
  // Each holds at most one key and remembers its tapping state.
  const axes = {
    steer: { held: null, acc: 0, duty: 0 },
    pedal: { held: null, acc: 0, duty: 0 },
  };

  // Send a fake key event the same way a real one arrives: on the focused
  // element, bubbling up to document and window. Some games still read the
  // old keyCode/which, which the KeyboardEvent constructor can't set.
  function sendKey(type, k) {
    const e = new KeyboardEvent(type, { key: k.key, code: k.code, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { get: () => k.keyCode });
    Object.defineProperty(e, 'which', { get: () => k.keyCode });
    (document.activeElement || document.body).dispatchEvent(e);
  }

  // Hold one key on an axis (or none), only sending events when that changes.
  function hold(axis, name) {
    const a = axes[axis];
    if (a.held === name) return;
    if (a.held) sendKey('keyup', CFG.KEYS[a.held]);
    if (name) sendKey('keydown', CFG.KEYS[name]);
    a.held = name;
  }

  // Tap a key so it's down on `duty` (0..1) of the frames: add the duty every
  // frame and press on the frames where the total passes 1.
  // Duty 0.25 -> down 1 frame in 4, duty 1 -> down every frame.
  function tap(axis, name, duty) {
    const a = axes[axis];
    a.duty = duty;
    a.acc += duty;
    if (a.acc >= 1) { a.acc -= 1; hold(axis, name); }
    else hold(axis, null);
  }

  function release(axis) {
    hold(axis, null);
    axes[axis].acc = 0;
    axes[axis].duty = 0;
  }

  function releaseAll() {
    release('steer');
    release('pedal');
  }

  // Called every frame with the steering error (-1..+1, or null if no road).
  function drive(err) {
    const S = CFG.STEER, P = CFG.PEDAL;
    if (!autopilot) { releaseAll(); return; }

    // Road lost: let go of everything and coast. Usually it's back in a few frames.
    if (err === null) { releaseAll(); return; }

    errSmooth += (err - errSmooth) * S.SMOOTH;
    const mag = Math.abs(errSmooth);

    // Steering: ignore tiny errors, otherwise tap harder the bigger the error.
    if (mag < S.DEAD_ZONE) release('steer');
    else tap('steer', errSmooth < 0 ? 'LEFT' : 'RIGHT', Math.min(1, mag * S.GAIN));

    // Pedals: full throttle on straights, less the sharper the bend,
    // and brake once the bend is sharper than BRAKE_ABOVE.
    if (mag > P.BRAKE_ABOVE) {
      tap('pedal', 'BRAKE', P.BRAKE);
    } else {
      tap('pedal', 'THROTTLE', P.THROTTLE * (1 - mag / P.BRAKE_ABOVE));
    }
  }

  let overlay, octx, stats, visible = true;
  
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

    stats = document.createElement('div');
    stats.style.whiteSpace = 'pre'; // keep the \n line break in the stats text

    box.append(overlay, stats);
    document.body.appendChild(box);
    window.addEventListener('keydown', e => {
      if (e.key === CFG.TOGGLE_KEY) { visible = !visible; box.style.display = visible ? '' : 'none'; }
    });
  }

  let frames = 0, lastT = performance.now(), fps = 0;
  const ARROWS = { LEFT: '←', RIGHT: '→', THROTTLE: '↑', BRAKE: '↓' };
  const pct = a => `${(a.duty * 100).toFixed(0)}%`;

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
    updateRoadRef(sampleRoad(img, patch));
    const mask = roadMask(img, roadRef);
    const centers = trackRoad(mask, hood);
    const err = steerError(centers);
    let rows = 0;
    for (const c of centers) if (c >= 0) rows++;

    drive(err);

    if (visible) {
      drawDebug(img, mask, centers, err, hood, patch);
      frames++;
      const now = performance.now();
      if (now - lastT > 1000) { fps = frames * 1000 / (now - lastT); frames = 0; lastT = now; }
      stats.textContent =
        `game ${game.width}x${game.height} | eye ${CFG.W}x${CFG.H}\n` +
        ` fps ${fps.toFixed(0)} | capture ${ms.toFixed(1)}ms | brightness ${avg.toFixed(0)}\n` +
        ` road colour ${Math.round(roadRef.r)},${Math.round(roadRef.g)},${Math.round(roadRef.b)}` +
        (rejected ? ` (ignoring odd samples: ${rejected})` : '') + '\n' +
        ` hood row ${hood} | road ${rows} rows | ` +
        (err === null ? 'no road ahead' :
          `err ${err >= 0 ? '+' : ''}${err.toFixed(2)} ${Math.abs(err) < 0.05 ? 'straight' : err < 0 ? 'LEFT' : 'RIGHT'}`) + '\n' +
        ` autopilot ${autopilot ? 'ON' : 'off'} (${CFG.AUTOPILOT_KEY})` +
        (autopilot ? ` | steer ${pct(axes.steer)} ${errSmooth < 0 ? '←' : '→'}` +
          ` | ${Math.abs(errSmooth) > CFG.PEDAL.BRAKE_ABOVE ? 'brake' : 'gas'} ${pct(axes.pedal)}` +
          ` | keys ${ARROWS[axes.steer.held] || '·'}${ARROWS[axes.pedal.held] || '·'}` : '');
    }

    // Expose latest results for poking around in the console: window.slorod.err etc.
    window.slorod = { frame: img, mask, centers, err, hood, roadRef, autopilot, axes, game, CFG };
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
      if (!autopilot) releaseAll();
      console.log(`[slorod] autopilot ${autopilot ? 'ON' : 'off'}`);
    });

    // Never leave a key stuck down: the loop pauses while the tab is hidden,
    // so drive() wouldn't get a chance to let go.
    document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });

    console.log('[slorod] loaded — F8: debug view, F9: autopilot');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
