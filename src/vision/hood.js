// The bonnet. The bonnet camera puts the car exactly at the screen's centre
// column, and the bonnet's top edge is where visible road starts. The patch
// just above it is always road: that's where the road colour is learned.
(S => {
  'use strict';
  const { CFG } = S;

  // First row of the bonnet, found from the bottom up along the centre column:
  // the flat colourless area whose shade stays close to the bottom row's.
  // Uses the remembered edge when the bonnet can't be seen clearly (shade),
  // and the bottom of the screen if no bonnet was ever seen (the bus has none).
  let hoodRow = null, hoodOdd = 0;
  function find(img) {
    const { W, H } = CFG, d = img.data, x = W >> 1, K = CFG.HOOD;
    const bi = ((H - 1) * W + x) * 4, ref = (d[bi] + d[bi + 1] + d[bi + 2]) / 3;
    let y = H - 1;
    if (ref >= K.MIN_BRIGHT) {
      for (; y >= 0; y--) {
        const i = (y * W + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        if (chroma > K.MAX_CHROMA || Math.abs((r + g + b) / 3 - ref) > K.SAME) break;
      }
    }
    const top = y + 1;
    if (top < H && top >= K.MIN_ROW) {
      if (hoodRow === null || Math.abs(top - hoodRow) <= K.NEAR || ++hoodOdd > K.RELEARN) {
        hoodRow = top;
        hoodOdd = 0;
        return top;
      }
    }
    return hoodRow ?? H;
  }

  // The sample patch, as { x0, x1, y0, y1 } (inclusive), just above the bonnet.
  function patch(hood) {
    const P = CFG.SAMPLE, cx = CFG.W >> 1;
    const y1 = Math.max(0, hood - 1 - P.GAP);
    return { x0: cx - P.HALF_WIDTH, x1: cx + P.HALF_WIDTH, y0: Math.max(0, y1 - P.ROWS + 1), y1 };
  }

  function median(arr) {
    arr.sort((a, b) => a - b);
    return arr[arr.length >> 1];
  }

  S.hood = { find, patch, median };
})(window.__slorodMods = window.__slorodMods || {});
