// The hand-written road detector (no OpenCV). Used until OpenCV has loaded,
// or always with CFG.VISION = 'plain'.
// A pixel is road if its tint (R-G, G-B) and brightness are close to the road
// colour, which is learned from the patch above the bonnet and kept between
// frames.
(S => {
  'use strict';
  const { CFG } = S;
  const { median } = S.hood;

  // Median R, G and B of the patch. The median ignores a lane marking or a
  // shadow as long as it covers less than half the patch.
  function sampleRoad(img, patch) {
    const d = img.data, rs = [], gs = [], bs = [];
    for (let y = patch.y0; y <= patch.y1; y++) {
      for (let x = patch.x0; x <= patch.x1; x++) {
        const i = (y * CFG.W + x) * 4;
        rs.push(d[i]); gs.push(d[i + 1]); bs.push(d[i + 2]);
      }
    }
    return { r: median(rs), g: median(gs), b: median(bs) };
  }

  // How different two colours are: tint difference + brightness difference.
  function colourDist(a, b) {
    const tint = Math.abs((a.r - a.g) - (b.r - b.g)) + Math.abs((a.g - a.b) - (b.g - b.b));
    const bright = Math.abs((a.r + a.g + a.b) - (b.r + b.g + b.b)) / 3;
    return tint + bright;
  }

  // Is this pixel close enough to the road colour? (ref* precomputed by callers)
  function matches(d, i, refRG, refGB, refBright) {
    const M = CFG.MATCH, r = d[i], g = d[i + 1], b = d[i + 2];
    return Math.abs(r - g - refRG) + Math.abs(g - b - refGB) <= M.TINT_TOL &&
      Math.abs((r + g + b) / 3 - refBright) <= M.BRIGHT_TOL;
  }

  // Does colour `ref` stop somewhere left AND right of the centre in row y,
  // and cover less than MAX_WIDTH of it? That's what a road looks like.
  function hasEdges(img, ref, y) {
    const d = img.data, rg = ref.r - ref.g, gb = ref.g - ref.b, br = (ref.r + ref.g + ref.b) / 3;
    const W = CFG.W, row = y * W * 4, cx = W >> 1;
    let l = cx, r = cx;
    while (l > 0 && matches(d, row + (l - 1) * 4, rg, gb, br)) l--;
    while (r < W - 1 && matches(d, row + (r + 1) * 4, rg, gb, br)) r++;
    return l > 0 && r < W - 1 && r - l < CFG.SAMPLE.MAX_WIDTH * W;
  }

  // How many pixels in row y match colour `ref`.
  function rowMatches(img, ref, y) {
    const d = img.data, rg = ref.r - ref.g, gb = ref.g - ref.b, br = (ref.r + ref.g + ref.b) / 3;
    let n = 0;
    for (let x = 0, i = y * CFG.W * 4; x < CFG.W; x++, i += 4) if (matches(d, i, rg, gb, br)) n++;
    return n;
  }

  // The road colour we match against, kept between frames.
  const state = { ref: null, rejected: 0 };

  // Move the reference a little toward the new sample. Ignore samples that are
  // suddenly very different (we drove onto grass, a big shadow), but if they
  // keep coming, accept them: the scenery really changed, or the first
  // reference was wrong.
  function updateRef(sample, img, patch) {
    const P = CFG.SAMPLE;
    if (!state.ref || ++state.rejected > P.RESET_AFTER) {
      // Only switch to the new colour if it looks like a road: it has to
      // stop on both sides of the car. Otherwise, sitting in a field, we'd
      // learn grass as the road colour and happily drive across it.
      if (state.ref && !hasEdges(img, sample, patch.y0)) return;
      state.ref = { ...sample };
      state.rejected = 0;
      return;
    }
    if (colourDist(sample, state.ref) > P.MAX_JUMP) return; // `rejected` already counted
    state.rejected = 0;
    for (const k of ['r', 'g', 'b']) state.ref[k] += (sample[k] - state.ref[k]) * P.SMOOTH;
  }

  // 1 for every pixel close to the road colour, 0 otherwise.
  function roadMask(img, ref) {
    const d = img.data;
    const refRG = ref.r - ref.g, refGB = ref.g - ref.b, refBright = (ref.r + ref.g + ref.b) / 3;
    const mask = new Uint8Array(CFG.W * CFG.H);
    for (let p = 0, i = 0; p < mask.length; p++, i += 4) mask[p] = matches(d, i, refRG, refGB, refBright) ? 1 : 0;
    return mask;
  }

  // { mask, offRoad }. Off road = the "road" fills nearly the whole row above
  // the bonnet: we're in a field (or the colour is wrong), don't steer on it.
  function detect(img, patch) {
    updateRef(sampleRoad(img, patch), img, patch);
    const mask = roadMask(img, state.ref);
    const offRoad = rowMatches(img, state.ref, patch.y0) > CFG.SAMPLE.MAX_WIDTH * CFG.W;
    return { mask, offRoad };
  }

  S.plain = { detect, sampleRoad, state };
})(window.__slorodMods = window.__slorodMods || {});
