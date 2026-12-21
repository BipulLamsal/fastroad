// Getting pixels out of the game: keep WebGL frames readable, find the game
// canvas, and shrink each frame to CFG.W x CFG.H.
(S => {
  'use strict';
  const { CFG } = S;

  // WebGL clears its buffer after each frame is shown, so reading the canvas
  // later gives a black image. Patch getContext BEFORE the game runs (that's
  // why the script is @run-at document-start) so every WebGL context keeps its
  // last frame (preserveDrawingBuffer: true).
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
      attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true });
    }
    return origGetContext.call(this, type, attrs);
  };

  // Canvases we put on the page ourselves (the debug view), never the game.
  const own = new Set();

  // Find the game canvas once and cache it; search again only if it was
  // removed from the page. The page also has small hidden canvases (80x48),
  // so take the biggest one that isn't ours.
  let game = null;
  function getGameCanvas() {
    if (!game || !game.isConnected) {
      const all = [...document.querySelectorAll('canvas')];
      game = all
        .filter(c => !own.has(c))
        .sort((a, b) => b.width * b.height - a.width * a.height)[0] || null;
      if (game) console.log(`[slorod] game canvas found (${all.length} canvas(es) on page, incl. ours)`);
    }
    return game;
  }

  const small = document.createElement('canvas');
  small.width = CFG.W;
  small.height = CFG.H;
  const sctx = small.getContext('2d', { willReadFrequently: true });

  // The current game frame shrunk to W x H: RGBA, W*H*4 bytes.
  function captureFrame(canvas) {
    sctx.drawImage(canvas, 0, 0, CFG.W, CFG.H);
    return sctx.getImageData(0, 0, CFG.W, CFG.H);
  }

  // Average brightness 0..255 (black frames = the WebGL patch didn't work;
  // low values = night).
  function brightness(img) {
    const d = img.data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
    return sum / (d.length / 4) / 3;
  }

  S.capture = { own, getGameCanvas, captureFrame, brightness };
})(window.__slorodMods = window.__slorodMods || {});
