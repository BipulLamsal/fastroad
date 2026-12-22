// Wires the modules together: once per screen frame, capture -> find the
// bonnet -> find the road -> follow it -> drive -> draw the debug view.
(S => {
  'use strict';
  const { CFG, capture, hood: Hood, plain, opencv, track, lanes, control, overlay, learn, record } = S;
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
    // OpenCV (or the plain detector) always runs: it drives, or it teaches.
    const cv = useCV ? opencv.detect(img, hood, patch) : plain.detect(img, patch);
    const cvLines = lanes.lineMask(img, cv.mask);
    // "Off road" means the road colour fills the whole width near the car.
    // That also happens on bridges with grey concrete walls, but those have
    // white edge lines and a field never does: markings near the car = on road.
    let marks = 0;
    for (let p = patch.y0 * CFG.W; p < hood * CFG.W; p++) marks += cvLines[p];
    const cvOffRoad = cv.offRoad && marks < CFG.LANE.ON_ROAD_MARKS;

    const net = CFG.DRIVE_WITH === 'roadnet' ? fromNet(hood, patch) : null;
    const mask = net ? net.mask : cv.mask, lines = net ? net.lines : cvLines;
    const offRoad = net ? net.offRoad : cvOffRoad;
    const { centers, widths } = track.follow(mask, hood);
    const se = track.steerError(centers, hood);

    // Lane keeping: steer by the middle of our lane where the centre line can
    // be seen in the look-ahead band, else by the middle of the road.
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

    // RoadNet: learn from OpenCV on frames where it's confident (and record
    // them for training outside the browser), and look at every few frames itself.
    // Labels always come from OpenCV, whoever is driving.
    const confident = useCV && !cvOffRoad && err !== null && rows >= CFG.LEARN.MIN_ROWS;
    if (confident) record.add(img, cv.mask, cvLines, err, bend);
    if (learn.ready()) {
      if (confident) learn.add(img, cv.mask, cvLines, err, bend);
      if (frameNo % CFG.LEARN.PREDICT_EVERY === 0) learn.predict(img, useCV ? cv.mask : null, useCV ? cvLines : null);
    }
    frameNo++;
    // Road colour swatch: the plain detector's learned colour, or (OpenCV)
    // just this frame's patch.
    const swatch = useCV ? plain.sampleRoad(img, patch) : plain.state.ref;
    overlay.draw({ img, mask, driver: net ? 'RoadNet' : (useCV ? 'OpenCV' : 'plain'), centers, err, hood, patch, swatch, useCV, offRoad, rows, lines, laneC, inLane,
      sight: se.sight, bright, captureMs, game });

    // Latest results, for poking around in the console: window.slorod.err etc.
    window.slorod = { frame: img, mask, centers, err, hood, offRoad, sight: se.sight, bend, inLane,
      ...control.state, game, CFG };
  }

  // The network's latest prediction (half resolution, 80x48) as full-size
  // road and lane masks, so the rest of the pipeline can't tell who made them.
  // Until a prediction exists, or if it's stale, null: OpenCV drives.
  function fromNet(hood, patch) {
    const st = learn.state;
    if (!st.trained || !st.pred || !st.lanes) return null;
    const { W, H } = CFG, T = CFG.NET_ROAD, half = S.learnShape.W;
    const mask = new Uint8Array(W * H), lines = new Uint8Array(W * H);
    for (let y = 0; y < hood; y++) {
      for (let x = 0; x < W; x++) {
        const h = (y >> 1) * half + (x >> 1);
        mask[y * W + x] = st.pred[h] > T ? 1 : 0;
        lines[y * W + x] = st.lanes[h] > T ? 1 : 0;
      }
    }
    // Lane lines are part of the road surface.
    for (let p = 0; p < W * H; p++) if (lines[p]) mask[p] = 1;
    // Off road if the network doesn't see road under the car.
    let on = 0, all = 0;
    for (let y = patch.y0; y <= patch.y1; y++) for (let x = patch.x0; x <= patch.x1; x++) { on += mask[y * W + x]; all++; }
    return { mask, lines, offRoad: on < all * 0.5 };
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
      if (e.key === CFG.RECORD.KEY) record.toggle();
      if (e.key === CFG.DRIVE_KEY) {
        CFG.DRIVE_WITH = CFG.DRIVE_WITH === 'roadnet' ? 'opencv' : 'roadnet';
        console.log(`[slorod] driving with ${CFG.DRIVE_WITH}`);
      }
    });

    // Never leave a key stuck down: the loop pauses while the tab is hidden,
    // so drive() wouldn't get a chance to let go.
    document.addEventListener('visibilitychange', () => { if (document.hidden) control.setPedal(null); });

    console.log('[slorod] loaded — F8: debug view, F9: autopilot, F10: RoadNet training, F6: record training frames, F4: drive with RoadNet/OpenCV');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})(window.__slorodMods = window.__slorodMods || {});
