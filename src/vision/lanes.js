// Lane lines and lane keeping. Road markings are white: much brighter than
// the asphalt around them and colourless. The centre line is the marking in
// the middle half of the road; the lane to drive in is between it and the
// road's edge. Also the "teacher" for RoadNet's lane head.
(S => {
  'use strict';
  const { CFG } = S;

  // 1 where a pixel looks like a road marking: inside (or right at the edge
  // of) the road in its row, LINE_BRIGHT brighter than that row's road, and
  // nearly colourless.
  function lineMask(img, mask) {
    const { W, H } = CFG, K = CFG.LANE, d = img.data, out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const row = y * W;
      let x0 = W, x1 = -1, sum = 0, n = 0;
      for (let x = 0; x < W; x++) {
        if (!mask[row + x]) continue;
        if (x < x0) x0 = x;
        x1 = x;
        const i = (row + x) * 4;
        sum += d[i] + d[i + 1] + d[i + 2];
        n++;
      }
      if (n < CFG.MIN_RUN) continue;
      const road = sum / n / 3;
      for (let x = Math.max(0, x0 - 2); x <= Math.min(W - 1, x1 + 2); x++) {
        const i = (row + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
        if ((r + g + b) / 3 > road + K.LINE_BRIGHT && Math.max(r, g, b) - Math.min(r, g, b) < K.LINE_CHROMA) out[row + x] = 1;
      }
    }
    return out;
  }

  // How wide the road normally is in the picture. A road's width grows in
  // proportion to the distance below the horizon, so width / (row - horizon)
  // is about one number for every row. Learned slowly, and only from frames
  // where it doesn't suddenly jump: on a bridge the grey concrete walls look
  // like road and make it ~2x wider, and those frames must not teach it.
  let ratio = CFG.LANE.RATIO_START;
  function expectedWidth(centers, widths) {
    const { H } = CFG, hz = CFG.LANE.HORIZON, rs = [];
    for (let y = 0; y < H; y++) if (centers[y] >= 0 && y > hz + 4) rs.push(widths[y] / (y - hz));
    if (rs.length >= CFG.LANE.MIN_ROWS) {
      rs.sort((a, b) => a - b);
      const r = rs[rs.length >> 1];
      if (ratio === null) ratio = r;
      else if (r < ratio * CFG.LANE.WIDE) ratio += (r - ratio) * 0.02;
    }
    return y => (ratio === null ? null : ratio * (y - hz));
  }

  // Middle of the lane we drive in, per row (-1 where neither a centre line
  // nor a believable road width gives it). The centre line is
  // the markings within a quarter road width of the road's middle; our lane's
  // middle is a quarter of the *expected* road width beside it. Using the
  // road's measured edges instead put the lane on the bridge wall.
  function laneCenters(lines, centers, widths) {
    const { W, H } = CFG, side = CFG.LANE.SIDE, out = new Int16Array(H).fill(-1);
    const exp = expectedWidth(centers, widths);
    for (let y = 0; y < H; y++) {
      const ew = exp(y);
      if (centers[y] < 0 || ew === null || ew < CFG.LANE.MIN_WIDTH) continue;
      let sum = 0, n = 0;
      for (let x = Math.max(0, Math.ceil(centers[y] - ew / 4)); x <= Math.min(W - 1, Math.floor(centers[y] + ew / 4)); x++) {
        if (lines[y * W + x]) { sum += x; n++; }
      }
      // No centre line in this row (a gap in the dashes, faded paint, no
      // marking at all): the road's own middle stands in for it, but only
      // where the road is about as wide as a road should be here, so a mask
      // that leaked into the verge or a field can't drag the lane sideways.
      if (!n && Math.abs(widths[y] - ew) > ew * CFG.LANE.WIDTH_TRUST) continue;
      const mid = n ? sum / n : centers[y];
      out[y] = Math.round(side === 'left' ? mid - ew / 4 : mid + ew / 4);
    }
    return out;
  }

  S.lanes = { lineMask, laneCenters };
})(window.__slorodMods = window.__slorodMods || {});
