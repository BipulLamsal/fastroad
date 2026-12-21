# slorod

A userscript that will (eventually) drive the car in [Slow Roads](https://slowroads.io)
by looking at the screen, the same way you do: no game internals, just pixels.

Right now it's step 1: grab frames from the game and show what the "eye" sees.

## Install

1. Install a userscript manager (Tampermonkey, Violentmonkey).
2. Add `slorod.user.js` as a new script.
3. Open slowroads.io. A small green-on-black box appears top-right.
4. Press **F8** to hide/show it.

## How it works

**Making the canvas readable.** Slow Roads renders with WebGL. By default WebGL
throws the frame away once it's on screen, so reading the canvas gives you black.
The script runs at `document-start` and patches `HTMLCanvasElement.prototype.getContext`
before the game creates its context, forcing `preserveDrawingBuffer: true`.
Now the last finished frame always stays in the canvas.

**Finding the game canvas.** Pick the first `<canvas>` on the page that isn't our
own overlay. Cache it, and look again only if it gets removed from the page.

**Capturing.** Draw the game canvas into an offscreen 160×90 canvas (the browser
does the downscaling), then `getImageData` to get raw RGBA bytes
(160 × 90 × 4 = 57,600). The 2D context is created with `willReadFrequently: true`
so it lives in CPU memory and reading pixels every frame stays cheap.

**The loop.** `requestAnimationFrame` calls `tick()` once per screen repaint,
the same clock the game draws on. It pauses on its own when the tab is hidden.
`CFG.EVERY_N` lets you capture every Nth frame instead of every frame.

**Debug view.** The overlay shows the captured frame at 2×, pixelated, plus:
- game canvas size vs. eye size
- capture rate (fps) and how long one capture takes
- average brightness: near 0 means we're getting black frames and the patch failed

The latest frame is also on `window.slorod.frame` for poking around in the console.

## Config

In `CFG` at the top of the script:

| Key | Default | |
|---|---|---|
| `W`, `H` | 160, 90 | eye resolution |
| `EVERY_N` | 1 | capture every Nth frame |
| `TOGGLE_KEY` | `F8` | show/hide debug view |

## Next

Turn the pixels into steering: find the road, work out where it's heading,
press left/right.
