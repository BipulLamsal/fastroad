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
    state.lastT = 0;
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

    // PD steering. Proportional alone weaves: by the time the car is centred
    // it's still pointing across the road, so it overshoots, and again the
    // other way. The damping term steers against how fast the error is
    // changing, which is roughly where the car is pointing, so it eases off
    // before it gets there. Then the wheel may only turn so fast.
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0.005, (now - (state.lastT || now - 33)) / 1000));
    state.lastT = now;
    const prev = state.errSmooth;
    state.errSmooth += (err - state.errSmooth) * St.SMOOTH;
    // The rate is noisy frame to frame (a few pixels of mask jitter), and
    // damping on raw noise makes the wheel twitch: smooth it as well.
    state.rate = (state.rate || 0) + ((state.errSmooth - prev) / dt - (state.rate || 0)) * St.RATE_SMOOTH;
    const want = state.errSmooth * St.GAIN + state.rate * St.DAMP;
    const maxStep = St.MAX_RATE * dt;
    setSteer(state.steer + Math.max(-maxStep, Math.min(maxStep, want - state.steer)), game);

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
