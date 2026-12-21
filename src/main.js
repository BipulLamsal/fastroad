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

    // RoadNet: learn from OpenCV on frames where it's confident (and record
    // them for training outside the browser), and look at every few frames itself.
    const confident = useCV && !offRoad && err !== null && rows >= CFG.LEARN.MIN_ROWS;
    if (confident) record.add(img, mask, lines, err, bend);
    if (learn.ready()) {
      if (confident) learn.add(img, mask, lines, err, bend);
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
      if (e.key === CFG.RECORD.KEY) record.toggle();
    });

    // Never leave a key stuck down: the loop pauses while the tab is hidden,
    // so drive() wouldn't get a chance to let go.
    document.addEventListener('visibilitychange', () => { if (document.hidden) control.setPedal(null); });

    console.log('[slorod] loaded — F8: debug view, F9: autopilot, F10: RoadNet training, F6: record training frames');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})(window.__slorodMods = window.__slorodMods || {});
