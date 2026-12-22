// The debug view in the top-right corner: what the "eye" sees, the bird's-eye
// road and a few lines of numbers. Only for looking at; nothing reads it back.
(S => {
  'use strict';
  const { CFG } = S;

  let box, octx, bctx, nctx, stats;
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
    const frame = canvas(2), bev = canvas(1), nn = canvas(1);
    octx = frame.getContext('2d');
    bctx = bev.getContext('2d');
    nctx = nn.getContext('2d');
    // Bird's-eye road (OpenCV) and what RoadNet sees, side by side under the frame.
    const row = document.createElement('div');
    Object.assign(row.style, { display: 'flex', gap: '4px', marginTop: '4px' });
    row.append(bev, nn);
    stats = document.createElement('div');
    stats.style.whiteSpace = 'pre'; // keep the \n line breaks
    box.append(frame, row, stats);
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

    // Lane markings in yellow, the middle of our lane in blue.
    octx.fillStyle = '#ff0';
    for (let p = 0; p < W * H; p++) if (f.lines[p]) octx.fillRect(p % W, (p / W) | 0, 1, 1);
    octx.fillStyle = '#39f';
    for (let y = 0; y < H; y++) if (f.laneC[y] >= 0) octx.fillRect(f.laneC[y], y, 1, 1);

    if (err !== null) {
      const tx = Math.round(W / 2 + err * W / 2);
      octx.fillStyle = '#0f0';
      octx.fillRect(tx - 1, lookTop, 3, lookBottom - lookTop);
    }
  }

  // What RoadNet sees: the frame dimmed, road probability painted in cyan
  // (brighter = surer), its steering guess as a yellow tick.
  function drawNN(img) {
    const { W, H } = CFG, n = S.learn.state, out = nctx.createImageData(W, H), d = img.data, o = out.data;
    for (let p = 0, i = 0; p < W * H; p++, i += 4) {
      // The network works at half resolution: pixel (x, y) is its (x/2, y/2).
      const h = ((((p / W) | 0) >> 1) * S.learnShape.W) + ((p % W) >> 1);
      const q = n.pred ? n.pred[h] : 0, l = n.lanes ? n.lanes[h] : 0;
      o[i] = d[i] * 0.35 + 255 * l; o[i + 1] = d[i + 1] * 0.35 + 220 * q + 255 * l; o[i + 2] = d[i + 2] * 0.35 + 255 * q * (1 - l); o[i + 3] = 255;
    }
    nctx.putImageData(out, 0, 0);
    if (n.drive) {
      nctx.fillStyle = '#ff0';
      nctx.fillRect(Math.round(W / 2 + n.drive[0] * W / 2) - 1, Math.floor(H * CFG.LOOK_TOP), 3, 8);
    }
  }

  function draw(f) {
    if (!view.visible) return;
    drawFrame(f);
    if (f.useCV) S.opencv.drawBEV(bctx);
    drawNN(f.img);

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
      ` ${f.driver} drives (${CFG.DRIVE_KEY}) | hood row ${f.hood} | road ${f.rows} rows | ${f.inLane ? CFG.LANE.SIDE + ' lane' : 'road middle'} | ${road}\n` +
      ` autopilot ${c.autopilot ? 'ON' : 'off'} (${CFG.AUTOPILOT_KEY})` +
      (c.autopilot ? ` | steer ${sign(c.steer)} | bend ${c.bend.toFixed(2)} | sight ${f.sight.toFixed(2)}` +
        ` | ${c.speed === null ? '? ' : c.speed.toFixed(0)}/${c.target.toFixed(0)} km/h ${ARROWS[c.pedal] || '·'}` +
        (c.lostFor ? ` | lost ${c.lostFor}` : '') : '') + '\n' + nnLine();
  }

  function nnLine() {
    const n = S.learn.state;
    const r = S.record.state;
    const rec = r.on ? ` | REC ${r.saved} saved (${r.status})` : ` | rec off (${CFG.RECORD.KEY})`;
    if (n.status !== 'ready') return ` RoadNet ${n.status}` + rec;
    const guess = n.drive ? ` | err ${n.drive[0] >= 0 ? '+' : ''}${n.drive[0].toFixed(2)}` : '';
    if (n.trained) {
      return ` RoadNet trained, ${n.backend} ${n.predMs.toFixed(0)}ms | road IoU vs OpenCV ${(n.iou * 100).toFixed(0)}%` +
        ` | lanes ${(n.laneIou * 100).toFixed(0)}%` + guess + rec;
    }
    return ` RoadNet ${n.on ? 'learning' : 'paused'} (${CFG.LEARN.KEY}) | step ${n.steps} | loss ${n.loss.toFixed(3)}` +
      ` | road IoU ${(n.iou * 100).toFixed(0)}% | lanes ${(n.laneIou * 100).toFixed(0)}% | memory ${n.buffer}/${CFG.LEARN.CAP}` +
      guess + ` | ${n.backend} worker: look ${n.predMs.toFixed(0)}ms, learn ${n.trainMs.toFixed(0)}ms` + rec;
  }

  S.overlay = { build, draw, toggle, view };
})(window.__slorodMods = window.__slorodMods || {});
