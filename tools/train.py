#!/usr/bin/env python3
"""Train RoadNet on the recorded frames, then export it for the browser.

  .venv/bin/python tools/train.py [--epochs 30] [--batch 32]

Reads every data/session-*.bin (written by tools/recorder.py), trains the
same network as src/learn/roadnet.js, and writes:
  models/roadnet.pt         PyTorch weights
  models/roadnet.json/.bin  the weights in tf.js layout, by tf.js layer name,
                            plus a test input and its expected outputs so the
                            browser can check it loaded them correctly
  models/history.json       loss and IoU per epoch, for the paper

The layer names have to match the ones tf.js gives the layers in
roadnet.js (sep_1, bn_2, c1_19, ...), so this file builds the layers in the
same order with the same counter.
"""
import argparse
import json
import pathlib
import time

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

H, W = 48, 80
N_X, N_M = H * W * 3, H * W
RECORD = N_X + 2 * N_M + 8
ROOT = pathlib.Path(__file__).resolve().parent.parent
BN_EPS = 1e-3  # tf.js BatchNormalization default


# ---------------------------------------------------------------- data

def load_sessions(only_ok=True):
    """All recorded frames. With data/conditions.json, only the conditions
    where the teacher's labels are trustworthy (only_ok), and a condition name
    per frame."""
    cond_file = ROOT / 'data/conditions.json'
    conds = json.loads(cond_file.read_text()) if cond_file.exists() else {}
    xs, ms, ls, ds, names = [], [], [], [], []
    for f in sorted((ROOT / 'data').glob('session-*.bin')):
        raw = np.fromfile(f, dtype=np.uint8)
        n = len(raw) // RECORD
        if not n:
            continue
        r = raw[:n * RECORD].reshape(n, RECORD)
        xs.append(r[:, :N_X].reshape(n, H, W, 3))
        ms.append(r[:, N_X:N_X + N_M].reshape(n, H, W))
        ls.append(r[:, N_X + N_M:N_X + 2 * N_M].reshape(n, H, W))
        ds.append(r[:, N_X + 2 * N_M:].copy().view(np.float32).reshape(n, 2))
        name = np.array(['unlabelled'] * n, dtype=object)
        keep = np.ones(n, bool)
        for c in conds.get(f.name, []):
            name[c['from']:c['to']] = c['name']
            if only_ok and not c['teacher_ok']:
                keep[c['from']:c['to']] = False
        for lst in (xs, ms, ls, ds):
            lst[-1] = lst[-1][keep]
        names.append(name[keep])
        print(f'{f.name}: {n} frames, {int(keep.sum())} from conditions with good labels')
    if not xs:
        raise SystemExit('no frames in data/ yet: record some with F6 first')
    return np.concatenate(xs), np.concatenate(ms), np.concatenate(ls), np.concatenate(ds), np.concatenate(names)


def clean(X, M, Lm, D, limit=0.3):
    """Drop frames where the teacher (OpenCV) was visibly wrong.

    A road can't be much wider than the usual road at that row, nor fill the
    frame edge to edge: rows like that are snow, fog or grass leaking into the
    mask. Snow sparkle also shows up as 'lane markings' everywhere, so frames
    with several times the usual amount of lane pixels go too.
    """
    widths = M.sum(2)
    med = np.array([np.median(c[c > 0]) if (c > 0).any() else 0 for c in widths.T])
    wide = (widths > 1.5 * med[None] + 2) & (widths > 0)
    edge = (M[:, :, 0] > 0) & (M[:, :, -1] > 0)
    bad_road = (wide | edge).sum(1) / np.maximum((widths > 0).sum(1), 1) > limit
    lane_px = Lm.reshape(len(Lm), -1).sum(1)
    bad_lane = lane_px > 3 * np.median(lane_px) + 20
    keep = ~(bad_road | bad_lane)
    print(f'teacher filter: dropped {int(bad_road.sum())} frames with road leaks, '
          f'{int((bad_lane & ~bad_road).sum())} more with noisy lane labels; {int(keep.sum())} left')
    return X[keep], M[keep], Lm[keep], D[keep], {'road_leak': int(bad_road.sum()), 'lane_noise': int((bad_lane & ~bad_road).sum())}, keep


def dice_loss(p, t, eps=1.0):
    """1 - overlap/size, per frame: rewards getting thin lane lines right even
    though they're ~2% of the pixels, where plain cross-entropy mostly learns 'no'."""
    inter = (p * t).sum((1, 2, 3))
    return (1 - (2 * inter + eps) / (p.sum((1, 2, 3)) + t.sum((1, 2, 3)) + eps)).mean()


# ---------------------------------------------------------------- model

class RoadNet(nn.Module):
    """Same graph and layer names as roadnet.js build()."""

    def __init__(self):
        super().__init__()
        self.k = 0
        self.layers = nn.ModuleDict()
        L = self.layers

        def nm(prefix):
            name = f'{prefix}_{self.k}'
            self.k += 1
            return name

        def sep(cin, cout):
            s, b = nm('sep'), nm('bn')
            nm('relu')
            L[s] = nn.ModuleDict({
                'dw': nn.Conv2d(cin, cin, 3, padding=1, groups=cin, bias=False),
                'pw': nn.Conv2d(cin, cout, 1, bias=False),
            })
            L[b] = nn.BatchNorm2d(cout, eps=BN_EPS, momentum=0.01)
            return ('sep', s, b)

        def conv1(cin, cout, act='relu'):
            c = nm('c1')
            L[c] = nn.Conv2d(cin, cout, 1)
            return ('c1', c, act)

        L['e1'] = nn.Conv2d(3, 16, 3, padding=1)
        g, w = H // 8, W // 8
        # Same order of name-counter calls as the JS.
        nm('maxp'); self.e2 = [sep(16, 24), sep(24, 24)]
        nm('maxp'); self.e3 = [sep(24, 40), sep(40, 40)]
        nm('maxp'); self.b = sep(40, 56)
        self.sppm = []
        for size in ([g, w], [g // 2, w // 2], [2, 2]):
            nm('pool'); c = conv1(56, 56); nm('up')
            self.sppm.append((size, c))
        self.ctx = sep(56, 56)

        def fuse_block(cin_up, cin_skip, cout_skip, cout):
            nm('up')
            skip = conv1(cin_skip, cout_skip)
            nm('cat')
            ga, gb = conv1(2 * cout_skip, cout_skip, 'sigmoid'), conv1(2 * cout_skip, cout_skip, 'sigmoid')
            nm('fuse'); nm('ga'); nm('gb')
            return {'skip': skip, 'ga': ga, 'gb': gb, 'sep': sep(cout_skip, cout)}

        self.d3 = fuse_block(56, 40, 56, 32)
        self.d2 = fuse_block(32, 24, 32, 24)
        self.d1 = fuse_block(24, 16, 24, 16)
        L['area'] = nn.Conv2d(16, 1, 1)
        L['lanes'] = nn.Conv2d(16, 1, 1)
        L['drive_fc'] = nn.Linear(56, 32)
        L['drive'] = nn.Linear(32, 2)

    def run(self, spec, x):
        kind = spec[0]
        if kind == 'sep':
            m = self.layers[spec[1]]
            return F.relu(self.layers[spec[2]](m['pw'](m['dw'](x))))
        conv = self.layers[spec[1]](x)
        return torch.sigmoid(conv) if spec[2] == 'sigmoid' else F.relu(conv)

    def fuse(self, blk, up, skip_in):
        a = up
        b = self.run(blk['skip'], skip_in)
        both = torch.cat([a, b], 1)
        fused = a * self.run(blk['ga'], both) + b * self.run(blk['gb'], both)
        return self.run(blk['sep'], fused)

    def forward(self, x):
        e1 = F.relu(self.layers['e1'](x))
        e2 = F.max_pool2d(e1, 2)
        for s in self.e2: e2 = self.run(s, e2)
        e3 = F.max_pool2d(e2, 2)
        for s in self.e3: e3 = self.run(s, e3)
        b = self.run(self.b, F.max_pool2d(e3, 2))
        sppm = 0
        for size, c in self.sppm:
            p = F.avg_pool2d(b, size, stride=size)
            sppm = sppm + F.interpolate(self.run(c, p), scale_factor=tuple(size), mode='nearest')
        ctx = self.run(self.ctx, sppm)
        up = lambda t: F.interpolate(t, scale_factor=2, mode='nearest')
        d3 = self.fuse(self.d3, up(ctx), e3)
        d2 = self.fuse(self.d2, up(d3), e2)
        d1 = self.fuse(self.d1, up(d2), e1)
        area = torch.sigmoid(self.layers['area'](d1))
        lanes = torch.sigmoid(self.layers['lanes'](d1))
        h = F.relu(self.layers['drive_fc'](ctx.mean((2, 3))))
        return area, lanes, self.layers['drive'](h)


# ---------------------------------------------------------------- export

def tfjs_weights(model):
    """{tf.js layer name: [arrays in tf.js order and layout]}."""
    out = {}
    for name, m in model.layers.items():
        if isinstance(m, nn.ModuleDict):  # separable conv
            dw = m['dw'].weight.detach().numpy()        # [C,1,3,3]  -> [3,3,C,1]
            pw = m['pw'].weight.detach().numpy()        # [O,C,1,1]  -> [1,1,C,O]
            out[name] = [dw.transpose(2, 3, 0, 1), pw.transpose(2, 3, 1, 0)]
        elif isinstance(m, nn.BatchNorm2d):             # gamma, beta, moving mean, moving variance
            out[name] = [m.weight.detach().numpy(), m.bias.detach().numpy(),
                         m.running_mean.numpy(), m.running_var.numpy()]
        elif isinstance(m, nn.Conv2d):                  # [O,I,kh,kw] -> [kh,kw,I,O]
            out[name] = [m.weight.detach().numpy().transpose(2, 3, 1, 0), m.bias.detach().numpy()]
        elif isinstance(m, nn.Linear):                  # [O,I] -> [I,O]
            out[name] = [m.weight.detach().numpy().T, m.bias.detach().numpy()]
    return out


def export(model, x_test):
    model.eval()
    weights = tfjs_weights(model)
    blobs, spec, offset = [], {}, 0
    for name, arrs in weights.items():
        spec[name] = []
        for a in arrs:
            a = np.ascontiguousarray(a, dtype=np.float32)
            spec[name].append({'shape': list(a.shape), 'offset': offset})
            blobs.append(a.tobytes())
            offset += a.size
    with torch.no_grad():
        area, lanes, drive = model(x_test)
    test = {
        'input': (x_test[0].permute(1, 2, 0).numpy() * 255).round().astype(np.uint8).flatten().tolist(),
        'area_sum': float(area[0].sum()), 'lanes_sum': float(lanes[0].sum()), 'drive': drive[0].tolist(),
    }
    (ROOT / 'models').mkdir(exist_ok=True)
    (ROOT / 'models/roadnet.bin').write_bytes(b''.join(blobs))
    (ROOT / 'models/roadnet.json').write_text(json.dumps({'H': H, 'W': W, 'layers': spec, 'test': test}))
    print(f'exported {offset} weights to models/roadnet.json/.bin')


# ---------------------------------------------------------------- train

def iou(p, t):
    p, t = p > 0.5, t > 0.5
    inter, union = (p & t).sum().item(), (p | t).sum().item()
    return inter / union if union else float('nan')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--epochs', type=int, default=30)
    ap.add_argument('--batch', type=int, default=32)
    ap.add_argument('--lr', type=float, default=2e-3)
    ap.add_argument('--lane-weight', type=float, default=8.0)
    ap.add_argument('--no-clean', action='store_true', help="keep frames the teacher got wrong")
    ap.add_argument('--no-dice', action='store_true', help='lanes with weighted cross-entropy only')
    ap.add_argument('--all-conditions', action='store_true', help='also train on conditions where the teacher is wrong')
    a = ap.parse_args()
    torch.manual_seed(0)

    X, M, Lm, D, names = load_sessions(only_ok=not a.all_conditions)
    recorded = len(X)
    dropped = {}
    if not a.no_clean:
        X, M, Lm, D, dropped, kept = clean(X, M, Lm, D)
        names = names[kept]
    n = len(X)
    # Validation: random blocks of 50 neighbouring frames (15% of them), so it
    # covers every season but never sits right next to a training frame
    # (neighbours are near copies, so a frame-by-frame split would flatter it).
    blocks = np.arange(n) // 50
    rng = np.random.default_rng(0)
    vb = rng.permutation(blocks.max() + 1)[:max(1, int((blocks.max() + 1) * 0.15))]
    is_val = np.isin(blocks, vb)
    nv = int(is_val.sum())
    to_t = lambda x, m, l, d: (torch.from_numpy(x).permute(0, 3, 1, 2).float() / 255,
                               torch.from_numpy(m).unsqueeze(1).float(),
                               torch.from_numpy(l).unsqueeze(1).float(), torch.from_numpy(d))
    tr = to_t(X[~is_val], M[~is_val], Lm[~is_val], D[~is_val])
    va = to_t(X[is_val], M[is_val], Lm[is_val], D[is_val])
    print(f'{n} frames: {n - nv} train, {nv} validation')

    model = RoadNet()
    params = sum(p.numel() for p in model.parameters())
    print(f'RoadNet: {params} weights')
    opt = torch.optim.AdamW(model.parameters(), lr=a.lr, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=a.lr, total_steps=a.epochs * ((n - nv) // a.batch + 1))

    def losses(out, m, l, d):
        area, lanes, drive = out
        la = F.binary_cross_entropy(area, m)
        w = 1 + (a.lane_weight - 1) * l
        ll = F.binary_cross_entropy(lanes, l, weight=w)
        if not a.no_dice:
            ll = ll + dice_loss(lanes, l)
        ld = F.mse_loss(drive, d)
        return la, ll, ld

    history = []
    for ep in range(a.epochs):
        model.train()
        t0, perm, tot = time.time(), torch.randperm(n - nv), 0.0
        for i in range(0, n - nv, a.batch):
            idx = perm[i:i + a.batch]
            x, m, l, d = (t[idx] for t in tr)
            if torch.rand(1) < 0.5:  # mirror: left and right swap, steering flips
                x, m, l = x.flip(3), m.flip(3), l.flip(3)
                d = d * torch.tensor([-1.0, 1.0])
            x = x * (0.75 + 0.5 * torch.rand(len(x), 1, 1, 1))  # lighting: darker/brighter frames
            la, ll, ld = losses(model(x.clamp(0, 1)), m, l, d)
            loss = la + ll + ld
            opt.zero_grad()
            loss.backward()
            opt.step()
            sched.step()
            tot += loss.item() * len(idx)
        model.eval()
        with torch.no_grad():
            out = model(va[0])
            la, ll, ld = losses(out, *va[1:])
            rec = {'epoch': ep + 1, 'train_loss': tot / (n - nv), 'val_loss': (la + ll + ld).item(),
                   'road_iou': iou(out[0], va[1]), 'lane_iou': iou(out[1], va[2]),
                   'steer_mae': (out[2][:, 0] - va[3][:, 0]).abs().mean().item(), 'secs': time.time() - t0}
        history.append(rec)
        print(f"epoch {rec['epoch']:3d}  train {rec['train_loss']:.4f}  val {rec['val_loss']:.4f}  "
              f"road IoU {rec['road_iou']:.3f}  lane IoU {rec['lane_iou']:.3f}  steer MAE {rec['steer_mae']:.3f}  "
              f"({rec['secs']:.1f}s)", flush=True)

    # Per condition, on the validation blocks.
    per_cond = {}
    with torch.no_grad():
        out = model(va[0])
        vn = names[is_val]
        for c in sorted(set(vn)):
            k = torch.from_numpy(vn == c)
            per_cond[c] = {'frames': int(k.sum()), 'road_iou': iou(out[0][k], va[1][k]), 'lane_iou': iou(out[1][k], va[2][k])}
            print(f"  {c:28s} {per_cond[c]['frames']:4d} frames  road IoU {per_cond[c]['road_iou']:.3f}  lane IoU {per_cond[c]['lane_iou']:.3f}")
    (ROOT / 'models').mkdir(exist_ok=True)
    torch.save(model.state_dict(), ROOT / 'models/roadnet.pt')
    (ROOT / 'models/history.json').write_text(json.dumps({'weights': params, 'frames': n, 'recorded': recorded, 'dropped': dropped,
                                                           'clean': not a.no_clean, 'dice': not a.no_dice,
                                                           'all_conditions': a.all_conditions, 'per_condition': per_cond, 'epochs': history}, indent=1))
    export(model, va[0][:1])


if __name__ == '__main__':
    main()
