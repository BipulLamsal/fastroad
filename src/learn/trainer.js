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

    // Trained weights from tools/train.py: set them layer by layer (the layer
    // names match), then run the test frame from training and compare.
    function loadTrained(w) {
      const raw = Uint8Array.from(atob(w.b64), c => c.charCodeAt(0));
      const all = new Float32Array(raw.buffer);
      for (const [name, arrs] of Object.entries(w.meta.layers)) {
        model.getLayer(name).setWeights(arrs.map(a => tf.tensor(all.subarray(a.offset, a.offset + a.shape.reduce((p, q) => p * q, 1)), a.shape)));
      }
      const t = w.meta.test;
      const [area, lanes, drive] = tf.tidy(() =>
        model.predict(tf.tensor4d(Uint8Array.from(t.input), [1, H, W, 3], 'int32').toFloat().div(255)).map(x => x.dataSync()));
      const sum = a => a.reduce((p, q) => p + q, 0);
      const diff = Math.max(Math.abs(sum(area) - t.area_sum) / (t.area_sum + 1), Math.abs(sum(lanes) - t.lanes_sum) / (t.lanes_sum + 1),
        Math.abs(drive[0] - t.drive[0]), Math.abs(drive[1] - t.drive[1]));
      return diff;
    }

    async function start(trained) {
      importScripts(cfg.TFJS_URL);
      tf = self.tf;
      if (trained) {
        // Only running it: the WASM backend is fast on the CPU (it can't train).
        try {
          importScripts(cfg.WASM_URL + 'tf-backend-wasm.min.js');
          tf.wasm.setWasmPaths(cfg.WASM_URL);
          await tf.setBackend('wasm');
        } catch { await tf.setBackend('cpu'); }
      } else {
        await tf.setBackend('cpu');
      }
      await tf.ready();
      let check = null;
      if (trained) {
        model = self.build(tf, { H, W });
        check = loadTrained(trained);
        on = false;
      } else {
        try {
          model = await tf.loadLayersModel(SAVE);
          steps = await loadSteps();
        } catch {
          model = self.build(tf, { H, W });
        }
        compile(model);
      }
      postMessage({ type: 'ready', steps, params: model.countParams(), backend: tf.getBackend(), trained: !!trained, check });
      if (!trained) train();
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
      if (m.type === 'start') {
        self.startWith(m.trained);
      } else if (m.type === 'add') {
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

    self.startWith = trained => start(trained).catch(e => postMessage({ type: 'error', text: e.message }));
  };

  // Start the worker once; true when the network is ready.
  function ready() {
    if (st.status === 'ready') return true;
    const trained = L.RUN && S.roadnetWeights;
    if (worker || !(L.ON || trained)) return false;
    st.status = 'starting';
    const src = `self.build = ${S.roadnet.build.toString()};\n(${workerMain.toString()})(${JSON.stringify(L)}, ${H}, ${W});`;
    try {
      worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    } catch (e) {
      st.status = 'error: no worker (' + e.message + ')';
      return false;
    }
    worker.onerror = e => { st.status = 'error: ' + e.message; };
    worker.postMessage({ type: 'start', trained: trained || null });
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'ready') {
        Object.assign(st, { status: 'ready', steps: m.steps, backend: m.backend, trained: m.trained, check: m.check, on: m.trained ? false : st.on });
        console.log(`[slorod] RoadNet ready in a worker (${m.backend}), ${m.params} weights` +
          (m.trained ? `, trained weights loaded (check: off by ${m.check.toExponential(1)})` : `, step ${m.steps}`));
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

  S.learnPack = { frame: packFrame, mask: packMask }; // also used by the recorder
  S.learn = { ready, add, predict, toggle, reset, state: st };
})(window.__slorodMods = window.__slorodMods || {});
