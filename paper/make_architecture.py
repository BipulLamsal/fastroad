#!/usr/bin/env python3
"""Figure: RoadNet's architecture, with a real frame going through it.

Top: the layers as blocks (shape under each). Bottom: one recorded frame,
the trained network's road and lane predictions, and the OpenCV labels it
learned from. Uses models/roadnet.pt and data/ (frame index as argument).
"""
import pathlib
import sys

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch
import numpy as np
import torch

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'tools'))
import train  # noqa: E402

H, W = train.H, train.W
idx = int(sys.argv[1]) if len(sys.argv) > 1 else 400
f = sorted((ROOT / 'data').glob('session-*.bin'))[0]
raw = np.fromfile(f, np.uint8)
r = raw[idx * train.RECORD:(idx + 1) * train.RECORD]
x = r[:train.N_X].reshape(H, W, 3)
m = r[train.N_X:train.N_X + train.N_M].reshape(H, W)
l = r[train.N_X + train.N_M:train.N_X + 2 * train.N_M].reshape(H, W)

model = train.RoadNet()
model.load_state_dict(torch.load(ROOT / 'models/roadnet.pt'))
model.eval()
with torch.no_grad():
    area, lanes, drive = model(torch.from_numpy(x).permute(2, 0, 1)[None].float() / 255)
area, lanes = area[0, 0].numpy(), lanes[0, 0].numpy()

fig = plt.figure(figsize=(11, 5.0))
ax = fig.add_axes([0, 0.47, 1, 0.53]); ax.set_xlim(0, 22); ax.set_ylim(2.3, 6.4); ax.axis('off')

def box(x0, y0, w, h, text, sub, color):
    ax.add_patch(FancyBboxPatch((x0, y0), w, h, boxstyle='round,pad=0.05,rounding_size=0.15', fc=color, ec='#444', lw=0.8))
    ax.text(x0 + w / 2, y0 + h / 2 + 0.12, text, ha='center', va='center', fontsize=8.5, weight='bold')
    ax.text(x0 + w / 2, y0 + h / 2 - 0.28, sub, ha='center', va='center', fontsize=7, color='#333')

def arrow(x0, y0, x1, y1):
    ax.annotate('', (x1, y1), (x0, y0), arrowprops=dict(arrowstyle='->', color='#555', lw=1))

enc, ctx, dec, head = '#cfe0f5', '#f5dfc0', '#d7efd2', '#f3cfe0'
# encoder (going down in resolution)
blocks = [(0.2, 'input', '80×48×3', '#eeeeee'), (2.2, 'conv 3×3', '80×48×16', enc), (4.2, '2× sep-conv', '40×24×24', enc),
          (6.2, '2× sep-conv', '20×12×40', enc), (8.2, 'sep-conv', '10×6×56', enc), (10.2, 'pyramid pool', '10×6×56, 3 scales', ctx)]
for i, (x0, t, s, c) in enumerate(blocks):
    box(x0, 4.3, 1.7, 1.1, t, s, c)
    if i: arrow(x0 - 0.3, 4.85, x0, 4.85)
# decoder (back up, with gated skips)
dblocks = [(12.4, 'gated fuse ↑', '20×12×32'), (14.4, 'gated fuse ↑', '40×24×24'), (16.4, 'gated fuse ↑', '80×48×16')]
arrow(11.9, 4.85, 12.4, 4.85)
for i, (x0, t, s) in enumerate(dblocks):
    box(x0, 4.3, 1.7, 1.1, t, s, dec)
    if i: arrow(x0 - 0.3, 4.85, x0, 4.85)
# skip connections from encoder stages to decoder stages
for src, dst in ((6.2, 12.4), (4.2, 14.4), (2.2, 16.4)):
    ax.annotate('', (dst + 0.85, 5.4), (src + 0.85, 5.4), arrowprops=dict(arrowstyle='->', color='#7a9', lw=0.8, connectionstyle='arc3,rad=-0.18'))
ax.text(9.3, 5.95, 'skip connections (gated: each input weighted by a learned sigmoid)', ha='center', fontsize=7.5, color='#575')
# heads
box(18.8, 5.0, 2.9, 0.75, 'road head', '1×1 conv → sigmoid, 80×48', head)
box(18.8, 4.05, 2.9, 0.75, 'lane head', '1×1 conv → sigmoid, 80×48', head)
box(12.2, 2.6, 3.8, 0.9, 'driving head', 'avg-pool → dense 32 → [err, bend]', head)
arrow(18.1, 4.95, 18.8, 5.35); arrow(18.1, 4.75, 18.8, 4.4); arrow(11.05, 4.3, 12.9, 3.5)
ax.text(0.2, 3.3, f'49,892 weights (≈200 KB) · depthwise-separable convolutions · runs in the browser in ~17 ms', fontsize=8.5, color='#333')
ax.text(0.2, 2.8, 'encoder', color='#3b6fb6', fontsize=8); ax.text(1.4, 2.8, 'context', color='#b07a2a', fontsize=8)
ax.text(2.6, 2.8, 'decoder', color='#3a8a3a', fontsize=8); ax.text(3.8, 2.8, 'outputs', color='#a0406f', fontsize=8)

# worked example
panels = [(x, 'input frame (80×48)'), (area, 'RoadNet: road probability'), (lanes, 'RoadNet: lane lines'),
          (m, 'OpenCV label: road'), (l, 'OpenCV label: lanes')]
for k, (img, title) in enumerate(panels):
    a = fig.add_axes([0.01 + k * 0.198, 0.02, 0.185, 0.36])
    a.imshow(img if img.ndim == 3 else img, cmap=None if img.ndim == 3 else 'magma', vmin=0, vmax=1 if img.ndim == 2 else None, interpolation='nearest')
    a.set_title(title, fontsize=8.5); a.axis('off')
fig.text(0.01, 0.43, f'Example (recorded frame {idx}): driving head says err {drive[0, 0]:+.2f}, bend {drive[0, 1]:.2f}', fontsize=8.5)
fig.savefig(ROOT / 'paper/figures/architecture.png', dpi=160)
print('saved paper/figures/architecture.png')
