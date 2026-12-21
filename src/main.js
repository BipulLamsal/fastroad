// Wires the modules together: once per screen frame, capture -> find the
// bonnet -> find the road -> follow it -> drive -> draw the debug view.
(S => {
  'use strict';
  const { CFG, capture, hood: Hood, plain, opencv, track, control, overlay } = S;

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
    const { mask, offRoad } = useCV ? opencv.detect(img, hood, patch) : plain.detect(img, patch);
    const { centers, widths } = track.follow(mask, hood);
    const se = track.steerError(centers, hood);
    const err = offRoad ? null : se.err;
    const bend = useCV ? opencv.bend(centers, widths, hood) : track.bendAhead(centers);

    control.drive({ err, bend, sight: se.sight, bright }, game);

    let rows = 0;
    for (const c of centers) if (c >= 0) rows++;
    // Road colour swatch: the plain detector's learned colour, or (OpenCV)
    // just this frame's patch.
    const swatch = useCV ? plain.sampleRoad(img, patch) : plain.state.ref;
    overlay.draw({ img, mask, centers, err, hood, patch, swatch, useCV, offRoad, rows,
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
    });

    // Never leave a key stuck down: the loop pauses while the tab is hidden,
    // so drive() wouldn't get a chance to let go.
    document.addEventListener('visibilitychange', () => { if (document.hidden) control.setPedal(null); });

    console.log('[slorod] loaded — F8: debug view, F9: autopilot');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})(window.__slorodMods = window.__slorodMods || {});
