// ==UserScript==
// @name         slorod recorder bridge
// @namespace    slorod
// @version      0.1
// @description  relays slorod's training frames to the local recorder (tools/recorder.py)
// @match        https://slowroads.io/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// ==/UserScript==

// Chrome doesn't let a public page (slowroads.io) talk to a server on this
// machine. Tampermonkey's GM_xmlhttpRequest isn't under that rule, so the
// main script hands its frames to this one with window.postMessage, and this
// one sends them on. Only ever to 127.0.0.1:8765, and only what it's handed.
(() => {
  'use strict';
  const URL = 'http://127.0.0.1:8765/';
  const reply = msg => window.postMessage({ slorodBridge: msg }, location.origin);

  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || !e.data.slorodRecord) return;
    const { id, body } = e.data.slorodRecord;
    GM_xmlhttpRequest({
      method: 'POST',
      url: URL,
      data: new Blob([body]),
      onload: r => { try { reply({ id, frames: JSON.parse(r.responseText).frames }); } catch { reply({ id, error: 'bad reply' }); } },
      onerror: () => reply({ id, error: 'recorder not reachable (run tools/recorder.py)' }),
    });
  });
  // Announce, and answer pings from a main script that loaded later.
  window.addEventListener('message', e => {
    if (e.source === window && e.data && e.data.slorodBridgePing) reply({ hello: true });
  });
  reply({ hello: true });
})();
