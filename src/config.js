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
    // Which eye drives: 'opencv', or 'roadnet' (the trained network's masks).
    // OpenCV keeps running either way, as the network's teacher and yardstick.
    DRIVE_WITH: 'opencv',
    DRIVE_KEY: 'F4',       // switch between the two while driving
    NET_ROAD: 0.5,         // network probability that counts as road / lane line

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
      SMOOTH: 0.35,      // how fast the smoothed error follows the measured one (1 = instantly)
      DAMP: 0.35,        // steer against the error's rate of change (per second): stops the weaving
      RATE_SMOOTH: 0.15, // smoothing of that rate (1 = raw)
      MAX_RATE: 2.0,     // the wheel turns at most this much per second (full lock = 1)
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
      WIDE: 1.3,
      WIDTH_TRUST: 0.25,   // without a centre line, trust the road's middle if its width is within 25% of usual           // a frame whose road is this much wider than usual (bridge walls) doesn't teach the usual width
      MIN_ROWS: 4,         // lane centres needed in the look-ahead band to steer by them
      ON_ROAD_MARKS: 3,    // this many marking pixels just above the bonnet = on a road, even if it looks wall-to-wall grey
    },

    // RoadNet, the neural network that learns from OpenCV while driving.
    LEARN: {
      ON: false,           // train in the browser? Too slow (12-25 s a step in the CPU worker): train with tools/train.py
      RUN: true,           // run the trained network (weights from tools/train.py, embedded by build.js)
      WASM_URL: 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs-backend-wasm@4.22.0/dist/',
      KEY: 'F10',          // pause/resume training
      TFJS_URL: 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js',
      CAP: 600,            // replay buffer size (frames)
      MIN_SAMPLES: 48,     // start training once this many frames are in
      ADD_EVERY: 6,        // keep every Nth confident frame (neighbours are near copies)
      MIN_ROWS: 15,        // "confident" = OpenCV tracked at least this many road rows
      BATCH: 4,
      LR: 0.001,           // Adam learning rate
      TRAIN_GAP: 20,       // ms pause between training steps (it runs in a worker, so short is fine)
      PREDICT_EVERY: 1,    // offer every Nth frame to the network (skipped while it's still busy)
      SAVE_EVERY: 200,     // steps between saving the weights to the browser
      LANE_WEIGHT: 8,      // lane pixels are rare, so a missed one costs this much more
    },
    // Recording a training set for RoadNet (tools/recorder.py must be running).
    RECORD: {
      KEY: 'F6',           // start/stop recording
      URL: 'http://127.0.0.1:8765/',
      EVERY: 4,            // keep every Nth confident frame (neighbours are near copies)
      BATCH: 16,           // frames per request
    },
    BEND: {
      PX: 16,            // far road this many pixels off the near road's line = sharpest bend
      MIN_ROWS: 10,      // fewer tracked rows than this: can't judge, use SHORT
      SHORT: 0.5,
    },
  };
})(window.__slorodMods = window.__slorodMods || {});
