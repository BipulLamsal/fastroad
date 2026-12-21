// The debug view in the top-right corner: what the "eye" sees, the bird's-eye
// road and a few lines of numbers. Only for looking at; nothing reads it back.
(S => {
  'use strict';
  const { CFG } = S;

  let box, octx, bctx, stats;
  const view = { visible: true };
  const ARROWS = { THROTTLE: '↑', BRAKE: '↓' };
  let frames = 0, lastT = performance.now(), fps = 0;

  function canvas(scale, extra = {}) {
    const c = document.createElement('canvas');
    c.width = CFG.W;
    c.height = CFG.H;
    Object.assign(c.style, {
      width: `${CFG.W * scale}px`,
      height: `${CFG.H * scale}px`,
      imageRendering: 'pixelated', // sharp pixels, no blur when scaled
      display: 'block',
      ...extra,
    });
    S.capture.own.add(c); // so it's never mistaken for the game canvas
    return c;
  }

  function build() {
    box = document.createElement('div');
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
    const frame = canvas(2), bev = canvas(1, { marginTop: '4px' });
    octx = frame.getContext('2d');
    bctx = bev.getContext('2d');
    stats = document.createElement('div');
    stats.style.whiteSpace = 'pre'; // keep the \n line breaks
    box.append(frame, bev, stats);
    document.body.appendChild(box);
  }

  function toggle() {
    view.visible = !view.visible;
    box.style.display = view.visible ? '' : 'none';
  }

  // Frame with road pixels tinted magenta, the tracked centre line in red,
  // the look-ahead band in yellow, the screen middle in white, the bonnet edge
  // in cyan, the sample patch outlined in orange with the road colour swatch.
  function drawFrame(f) {
    const { W, H } = CFG, { img, mask, centers, err, hood, patch, swatch } = f;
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
    octx.fillStyle = `rgb(${swatch.r},${swatch.g},${swatch.b})`;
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

  function draw(f) {
    if (!view.visible) return;
    drawFrame(f);
    if (f.useCV) S.opencv.drawBEV(bctx);

    frames++;
    const now = performance.now();
    if (now - lastT > 1000) { fps = frames * 1000 / (now - lastT); frames = 0; lastT = now; }

    const c = S.control.state, { err, swatch } = f, sign = v => (v >= 0 ? '+' : '') + v.toFixed(2);
    const vision = f.useCV ? `OpenCV ${S.opencv.info.ms.toFixed(1)}ms`
      : CFG.VISION === 'opencv' ? 'plain (OpenCV loading)' : 'plain';
    const road = f.offRoad ? 'off road?' : err === null ? 'no road ahead'
      : `err ${sign(err)} ${Math.abs(err) < 0.05 ? 'straight' : err < 0 ? 'LEFT' : 'RIGHT'}`;
    const rejected = S.plain.state.rejected;
    stats.textContent =
      `game ${f.game.width}x${f.game.height} | eye ${CFG.W}x${CFG.H} | ${vision}\n` +
      ` fps ${fps.toFixed(0)} | capture ${f.captureMs.toFixed(1)}ms | brightness ${f.bright.toFixed(0)}\n` +
      ` road colour ${Math.round(swatch.r)},${Math.round(swatch.g)},${Math.round(swatch.b)}` +
      (rejected && !f.useCV ? ` (ignoring odd samples: ${rejected})` : '') + '\n' +
      ` hood row ${f.hood} | road ${f.rows} rows | ${road}\n` +
      ` autopilot ${c.autopilot ? 'ON' : 'off'} (${CFG.AUTOPILOT_KEY})` +
      (c.autopilot ? ` | steer ${sign(c.steer)} | bend ${c.bend.toFixed(2)} | sight ${f.sight.toFixed(2)}` +
        ` | ${c.speed === null ? '? ' : c.speed.toFixed(0)}/${c.target.toFixed(0)} km/h ${ARROWS[c.pedal] || '·'}` +
        (c.lostFor ? ` | lost ${c.lostFor}` : '') : '');
  }

  S.overlay = { build, draw, toggle, view };
})(window.__slorodMods = window.__slorodMods || {});
