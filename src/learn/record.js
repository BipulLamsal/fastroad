// Records a training set for RoadNet: frames where OpenCV is confident, with
// its road mask, the lane markings and the driving numbers, sent to the local
// recorder (tools/recorder.py) which appends them to data/. Training then
// happens outside the browser (tools/train.py), where it's many times faster.
// F6 starts/stops recording.
(S => {
  'use strict';
  const { CFG } = S, R = CFG.RECORD;
  const { H, W } = S.learnShape;
  const SIZE = H * W * 3 + H * W + H * W + 8; // must match tools/recorder.py

  const st = { on: false, sent: 0, saved: 0, status: 'off', pending: [], via: 'fetch' };
  let since = 0, busy = false, nextId = 0;

  // Chrome blocks a public page from reaching 127.0.0.1 unless the site is
  // allowed "local network access". tools/recorder-bridge.user.js (a second,
  // tiny Tampermonkey script) relays the frames instead; use it if it's there.
  const waiting = new Map();
  window.addEventListener('message', e => {
    const m = e.source === window && e.data && e.data.slorodBridge;
    if (!m) return;
    if (m.hello) st.via = 'bridge';
    else if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  });
  window.postMessage({ slorodBridgePing: true }, location.origin);

  function viaBridge(body) {
    return new Promise(resolve => {
      const id = nextId++;
      waiting.set(id, resolve);
      window.postMessage({ slorodRecord: { id, body } }, location.origin);
    });
  }

  function pack(img, mask, lines, err, bend) {
    const L = S.learnPack, rec = new Uint8Array(SIZE);
    rec.set(L.frame(img), 0);
    rec.set(L.mask(mask, 2), H * W * 3);
    rec.set(L.mask(lines, 1), H * W * 4);
    new DataView(rec.buffer).setFloat32(H * W * 5, err, true);
    new DataView(rec.buffer).setFloat32(H * W * 5 + 4, bend, true);
    return rec;
  }

  // Send what's queued as one POST; never more than one request in flight.
  async function flush() {
    if (busy || !st.pending.length) return;
    busy = true;
    const batch = st.pending.splice(0);
    const body = new Uint8Array(batch.length * SIZE);
    batch.forEach((r, k) => body.set(r, k * SIZE));
    try {
      const res = st.via === 'bridge' ? await viaBridge(body) : await (await fetch(R.URL, { method: 'POST', body, targetAddressSpace: 'loopback' })).json();
      if (res.error) throw new Error(res.error);
      st.saved = res.frames;
      st.status = 'recording via ' + st.via;
    } catch (e) {
      st.status = st.via === 'bridge' ? e.message : 'blocked: allow local network access, or install tools/recorder-bridge.user.js';
    }
    st.sent += batch.length;
    busy = false;
  }

  function add(img, mask, lines, err, bend) {
    if (!st.on || ++since < R.EVERY) return;
    since = 0;
    st.pending.push(pack(img, mask, lines, err, bend));
    if (st.pending.length >= R.BATCH) flush();
  }

  function toggle() {
    st.on = !st.on;
    st.status = st.on ? 'starting' : 'off';
    if (!st.on) flush();
    console.log(`[slorod] recording ${st.on ? 'on' : 'off'}`);
  }

  S.record = { add, toggle, state: st };
})(window.__slorodMods = window.__slorodMods || {});
