#!/usr/bin/env python3
"""Training-curve figure and results table for the paper, from models/history.json."""
import json
import pathlib

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

ROOT = pathlib.Path(__file__).resolve().parent.parent
h = json.loads((ROOT / 'models/history.json').read_text())
ep = [e['epoch'] for e in h['epochs']]

fig, (a, b) = plt.subplots(1, 2, figsize=(9, 3.2))
a.plot(ep, [e['train_loss'] for e in h['epochs']], label='train', color='#3b6fb6')
a.plot(ep, [e['val_loss'] for e in h['epochs']], label='validation', color='#d9822b')
a.set_xlabel('epoch'); a.set_ylabel('loss'); a.set_title('Loss'); a.legend(frameon=False)
b.plot(ep, [e['road_iou'] for e in h['epochs']], label='road area', color='#3b6fb6')
b.plot(ep, [e['lane_iou'] for e in h['epochs']], label='lane lines', color='#d9822b')
b.set_xlabel('epoch'); b.set_ylabel('IoU vs. teacher'); b.set_ylim(0, 1); b.set_title('Validation IoU'); b.legend(frameon=False)
for ax in (a, b):
    ax.spines[['top', 'right']].set_visible(False)
fig.tight_layout()
fig.savefig(ROOT / 'paper/figures/training.png', dpi=160)

last = h['epochs'][-1]
best = max(h['epochs'], key=lambda e: e['road_iou'])
table = f"""![Figure 6. RoadNet training on {h['frames']:,} self-labelled frames: loss (left) and agreement with the classical pipeline on held-out frames (right).](figures/training.png)

| Metric (held-out frames) | RoadNet |
|---|---|
| Road-area IoU vs. teacher | **{last['road_iou']:.2f}** (best {best['road_iou']:.2f}, epoch {best['epoch']}) |
| Lane-line IoU vs. teacher | {last['lane_iou']:.2f} |
| Steering-error MAE | {last['steer_mae']:.3f} (on a −1…+1 scale) |
| Weights | {h['weights']:,} |
| Training | {len(ep)} epochs, ~{sum(e['secs'] for e in h['epochs']) / 60:.0f} min on a laptop CPU |"""
p = ROOT / 'paper/paper.md'
s = p.read_text()
if 'RESULTS_TABLE' in s:
    p.write_text(s.replace('RESULTS_TABLE', table))
print(table)
