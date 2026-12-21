// RoadNet: the neural network that learns to see the road and its lanes.
//
// Design borrowed from two lightweight driving/segmentation papers:
//  - TwinLiteNet / TwinLiteNet+ (2023/2024): one small encoder, separate heads
//    for the drivable area and the lane lines, ~0.03-2 M weights.
//  - PP-LiteSeg (2022): SPPM, a cheap pyramid-pooling block for global context
//    (branches added, not concatenated), and UAFM, attention-weighted fusion
//    of the decoder with the encoder's skip connections.
//
//   frame 48x80x3 ─ conv16 ─────────────────────────────────── e1 ─┐
//         pool → 24x40 ─ sep24, sep24 ───────────────────── e2 ─┐   │
//         pool → 12x20 ─ sep40, sep40 ─────────────── e3 ─┐     │   │
//         pool →  6x10 ─ sep56                            │     │   │
//                 │                                       │     │   │
//   SPPM:  pool 6x10 (whole frame)  ─ 1x1 ─ up ─┐         │     │   │
//          pool 3x5 (quarters)      ─ 1x1 ─ up ─┼ add ─ sep56 = context
//          pool 2x2                 ─ 1x1 ─ up ─┘         │     │   │
//                 │                                       │     │   │
//   decoder: up, fuse(e3) ─ sep32, up, fuse(e2) ─ sep24, up, fuse(e1) ─ sep16
//            fuse(a, b) = a·gate_a + b·gate_b, gates = sigmoid(1x1 of [a, b])  (UAFM-style)
//                 │
//   heads:  ├─ 1x1 sigmoid → road area 48x80
//           ├─ 1x1 sigmoid → lane lines 48x80
//           └─ (from context) global avg pool ─ dense32 ─ dense2 → [steering error, bend]
//
// Every block uses operations tf.js can train in the browser (it has no
// gradient for dilated separable convolutions, which ASPP would need).
// It runs at half the eye's resolution (80x48) in a Web Worker on the CPU,
// so the game keeps the GPU and the main thread: trained on the GPU next to
// the game, one step took 1.5 s and the game dropped to 4 fps.
// build() is also sent as source text into the worker, so it must only use
// its arguments (tf, shape), nothing else from this file.
(S => {
  'use strict';

  function build(tf, shape) {
    const L = tf.layers;
    let k = 0;
    const id = n => `${n}_${k++}`;
    const sep = (x, filters) => {
      x = L.separableConv2d({ filters, kernelSize: 3, padding: 'same', useBias: false, name: id('sep') }).apply(x);
      x = L.batchNormalization({ name: id('bn') }).apply(x);
      return L.reLU({ name: id('relu') }).apply(x);
    };
    const conv1 = (x, filters, activation = 'relu') =>
      L.conv2d({ filters, kernelSize: 1, activation, name: id('c1') }).apply(x);
    const pool = (x, size) => L.averagePooling2d({ poolSize: size, strides: size, name: id('pool') }).apply(x);
    const maxp = x => L.maxPooling2d({ poolSize: 2, name: id('maxp') }).apply(x);
    const up = (x, size) => L.upSampling2d({ size, name: id('up') }).apply(x);

    // UAFM-style fusion: each input gets its own sigmoid gate computed from both.
    const fuse = (a, b) => {
      const ch = a.shape[a.shape.length - 1];
      const both = L.concatenate({ name: id('cat') }).apply([a, b]);
      const ga = conv1(both, ch, 'sigmoid'), gb = conv1(both, ch, 'sigmoid');
      return L.add({ name: id('fuse') }).apply([
        L.multiply({ name: id('ga') }).apply([a, ga]),
        L.multiply({ name: id('gb') }).apply([b, gb]),
      ]);
    };

    const { H, W } = shape;
    const input = tf.input({ shape: [H, W, 3], name: 'frame' });
    const e1 = L.conv2d({ filters: 16, kernelSize: 3, padding: 'same', activation: 'relu', name: 'e1' }).apply(input);
    const e2 = sep(sep(maxp(e1), 24), 24);
    const e3 = sep(sep(maxp(e2), 40), 40);
    const b = sep(maxp(e3), 56); // 12x20

    // SPPM: context from the whole frame, quarters and halves, added up.
    const g = H / 8, w = W / 8;
    const sppm = L.add({ name: 'sppm' }).apply([
      up(conv1(pool(b, [g, w]), 56), [g, w]),
      up(conv1(pool(b, [g / 2, w / 2]), 56), [g / 2, w / 2]),
      up(conv1(pool(b, [2, 2]), 56), [2, 2]),
    ]);
    const context = sep(sppm, 56);

    const d3 = sep(fuse(up(context, [2, 2]), conv1(e3, 56)), 32);
    const d2 = sep(fuse(up(d3, [2, 2]), conv1(e2, 32)), 24);
    const d1 = sep(fuse(up(d2, [2, 2]), conv1(e1, 24)), 16);

    const area = L.conv2d({ filters: 1, kernelSize: 1, activation: 'sigmoid', name: 'area' }).apply(d1);
    const lanes = L.conv2d({ filters: 1, kernelSize: 1, activation: 'sigmoid', name: 'lanes' }).apply(d1);
    let h = L.globalAveragePooling2d({ name: 'gap' }).apply(context);
    h = L.dense({ units: 32, activation: 'relu', name: 'drive_fc' }).apply(h);
    const drive = L.dense({ units: 2, name: 'drive' }).apply(h);

    return tf.model({ inputs: input, outputs: [area, lanes, drive], name: 'roadnet_v2' });
  }

  // The eye's 160x90 halved and padded to 48 rows, so three 2x poolings
  // divide evenly (48/8 = 6, 80/8 = 10).
  S.learnShape = { H: 48, W: 80 };
  S.roadnet = { build };
})(window.__slorodMods = window.__slorodMods || {});
