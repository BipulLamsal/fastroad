// ==UserScript==
// @name         slorod — Slow Roads vision autopilot
// @namespace    slorod
// @version      0.1.0
// @description  capture frames from the Slow Roads WebGL canvas and show a debug view.
// @match        https://slowroads.io/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Make WebGL frames readable.
  // WebGL has two buffers, so by default preserveDrawingBuffer is false which swaps the 
  // front buffer and back buffer, so when we draw in the back buffer, its directyl swapped
  // By default WebGL clears its buffer after each frame is shown, so reading the
  // canvas later gives a black image. We patch getContext BEFORE the game runs
  // so every WebGL context keeps its last frame (preserveDrawingBuffer: true).
  // ---------------------------------------------------------------------------
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
      attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true });
    }
    return origGetContext.call(this, type, attrs);
  };

  const CFG = {
    W: 160,          // downsampled width  (what the "eye" sees)
    H: 90,           // downsampled height
    EVERY_N: 1,      // capture every Nth screen frame (1 = every frame, 2 = half)
    TOGGLE_KEY: 'F8',// show/hide debug view
  };

  // Find the game canvas once and cache it. Only search again if it was removed
  // from the page (e.g. the game recreated it). Skip our own overlay canvas,
  // which is also on the page.
  let gameCanvas = null;
  function getGameCanvas() {
    if (!gameCanvas || !gameCanvas.isConnected) {
      const all = [...document.querySelectorAll('canvas')];
      gameCanvas = all.find(c => c !== overlay) || null;
      if (gameCanvas) {
        console.log(`[slorod] game canvas found (${all.length} canvas(es) on page, incl. ours)`);
      }
    }
    return gameCanvas;
  }

  const small = document.createElement('canvas');
  small.width = CFG.W; small.height = CFG.H;
  const sctx = small.getContext('2d', { willReadFrequently: true });

  function captureFrame(game) {
    sctx.drawImage(game, 0, 0, CFG.W, CFG.H);
    return sctx.getImageData(0, 0, CFG.W, CFG.H); // RGBA, W*H*4 bytes
  }

  let overlay, octx, stats, visible = true;
  
function buildOverlay() {
    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      top: '10px',
      right: '10px',
      zIndex: '999999',          // stay above the game
      background: '#000c',       // black, slightly transparent
      padding: '6px',
      borderRadius: '6px',
      font: '12px monospace',
      color: '#0f0',
      pointerEvents: 'none',     // clicks pass through to the game
    });

    overlay = document.createElement('canvas');
    overlay.width = CFG.W;
    overlay.height = CFG.H;
    Object.assign(overlay.style, {
      width: `${CFG.W * 2}px`,   // show the tiny frame at 2x size
      height: `${CFG.H * 2}px`,
      imageRendering: 'pixelated', // sharp pixels, no blur when scaled
      display: 'block',
    });

    octx = overlay.getContext('2d');

    stats = document.createElement('div');
    stats.style.whiteSpace = 'pre'; // keep the \n line break in the stats text

    box.append(overlay, stats);
    document.body.appendChild(box);
    window.addEventListener('keydown', e => {
      if (e.key === CFG.TOGGLE_KEY) { visible = !visible; box.style.display = visible ? '' : 'none'; }
    });
  }

  let frames = 0, lastT = performance.now(), fps = 0;

  function tick() {
    const game = getGameCanvas();
    if (!game || !overlay) return;

    const t0 = performance.now();
    const img = captureFrame(game);
    const ms = performance.now() - t0;

    let sum = 0;
    for (let i = 0; i < img.data.length; i += 4) sum += img.data[i] + img.data[i + 1] + img.data[i + 2];
    const avg = sum / (img.data.length / 4) / 3;

    if (visible) {
      octx.putImageData(img, 0, 0);
      frames++;
      const now = performance.now();
      if (now - lastT > 1000) { fps = frames * 1000 / (now - lastT); frames = 0; lastT = now; }
      stats.textContent =
        `game ${game.width}x${game.height} | eye ${CFG.W}x${CFG.H}\n` +
        ` fps ${fps.toFixed(0)} | capture ${ms.toFixed(1)}ms | brightness ${avg.toFixed(0)}`;
    }

    // Expose latest frame for poking around in the console: window.slorod.frame
    window.slorod = { frame: img, game, CFG };
  }

  function start() {
    buildOverlay();
    // Run once per screen repaint, the same timing the game draws on.
    // Pauses automatically while the tab is hidden.
    let n = 0;
    function loop(time) { 
      // time here is frame that starts in ms (same clock as performance.now) 
      if (n++ % CFG.EVERY_N === 0) tick();
      requestAnimationFrame(loop); // ask to be called again next frame
    }

    requestAnimationFrame(loop);
    console.log('[slorod] step 1 loaded — press F8 to toggle the debug view');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
