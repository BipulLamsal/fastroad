// From a road mask to driving numbers: follow the road up from the bonnet,
// then say where it's heading (steering error), how far it can be seen
// (sight) and how much it bends (plain detector's bend measure).
(S => {
  'use strict';
  const { CFG } = S;

  // In one row, find the stretch of road pixels closest to x = near.
  // Returns { left, right, dist } or null. dist is 0 if `near` is inside it.
  // Holes up to MAX_GAP wide are bridged, so a centre strip or lane marking
  // doesn't split the road in two.
  function runNear(mask, y, near) {
    const W = CFG.W, row = y * W;
    let best = null, bestDist = Infinity;
    let x = 0;
    while (x < W) {
      if (!mask[row + x]) { x++; continue; }
      const left = x;
      let right = x;
      while (x < W) {
        if (mask[row + x]) { right = x; x++; continue; }
        let gap = 0;
        while (x + gap < W && !mask[row + x + gap] && gap <= CFG.MAX_GAP) gap++;
        if (gap > CFG.MAX_GAP || x + gap >= W) break;
        x += gap;
      }
      x = right + 1;
      if (right - left + 1 < CFG.MIN_RUN) continue;
      const dist = near < left ? left - near : near > right ? near - right : 0;
      if (dist < bestDist) { best = { left, right, dist }; bestDist = dist; }
    }
    return best;
  }

  // Walk up from just above the bonnet, following the road.
  // Returns { centers, widths }: road middle and width per row (-1 / 0 if none).
  function follow(mask, hood) {
    const { W, H } = CFG;
    const centers = new Int16Array(H).fill(-1);
    const widths = new Int16Array(H);
    const yTop = Math.floor(H * CFG.SCAN_TOP);
    let prev = W / 2, found = false, misses = 0;

    for (let y = hood - 1; y >= yTop; y--) {
      const run = runNear(mask, y, prev);
      // Accept the run if it touches (or nearly touches) where the road was
      // one row down. Comparing centres instead would break where the car
      // splits the road in two and the full road starts just above it.
      if (run && (!found || run.dist <= CFG.MAX_JUMP)) {
        const c = Math.round((run.left + run.right) / 2);
        centers[y] = c;
        widths[y] = run.right - run.left + 1;
        prev = c;
        found = true;
        misses = 0;
      } else if (found && ++misses > CFG.MAX_MISSES) {
        break; // lost the road (horizon, a bend out of view, ...)
      }
    }
    return { centers, widths };
  }

  // { err, sight }.
  // err: average road centre in the look-ahead band, -1 (far left) .. +1 (far
  // right), or null if the road can't be seen.
  // sight: how much of the road ahead is visible, 0..1. At night only the
  // headlight pool is lit (~6 rows) and the look-ahead band is black, so then
  // steer from the farthest rows that can be seen instead.
  function steerError(centers, hood) {
    const { W, H } = CFG;
    let top = -1;
    for (let y = 0; y < H; y++) if (centers[y] >= 0) { top = y; break; }
    if (top < 0) return { err: null, sight: 0 };
    const horizon = H * CFG.SCAN_TOP;
    const sight = Math.min(1, (hood - top) / (CFG.SIGHT.FULL * (hood - horizon)));

    let sum = 0, n = 0;
    for (let y = Math.floor(H * CFG.LOOK_TOP); y < Math.floor(H * CFG.LOOK_BOTTOM); y++) {
      if (centers[y] >= 0) { sum += centers[y]; n++; }
    }
    if (n < CFG.SIGHT.MIN_LOOK_ROWS) {
      sum = 0; n = 0;
      for (let y = top; y < top + CFG.SIGHT.FAR_ROWS; y++) if (centers[y] >= 0) { sum += centers[y]; n++; }
    }
    return { err: n ? (sum / n - W / 2) / (W / 2) : null, sight };
  }

  // How much the road bends ahead, 0 (straight) .. 1 (sharp), without OpenCV.
  // A straight road's centre line is a straight line in the picture (it runs
  // to the vanishing point); a bend curves it. So: fit a line through the near
  // half of the tracked centres and see how far the far third strays from it.
  // Measured in-game: straights stray under 1.5 px, a gentle bend 4-6 px.
  // Too little road visible (crest, tight bend): CFG.BEND.SHORT.
  function bendAhead(centers) {
    const pts = [];
    for (let y = 0; y < CFG.H; y++) if (centers[y] >= 0) pts.push([y, centers[y]]);
    const n = pts.length;
    if (n < CFG.BEND.MIN_ROWS) return CFG.BEND.SHORT;
    const near = pts.slice(n >> 1), far = pts.slice(0, Math.floor(n / 3));
    let sy = 0, sx = 0, syy = 0, syx = 0;
    for (const [y, x] of near) { sy += y; sx += x; syy += y * y; syx += y * x; }
    const k = near.length;
    const slope = (k * syx - sy * sx) / (k * syy - sy * sy || 1), icpt = (sx - slope * sy) / k;
    let dev = 0;
    for (const [y, x] of far) dev += x - (icpt + slope * y);
    return Math.min(1, Math.abs(dev / far.length) / CFG.BEND.PX);
  }

  S.track = { follow, steerError, bendAhead };
})(window.__slorodMods = window.__slorodMods || {});
