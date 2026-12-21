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
