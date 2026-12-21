#!/usr/bin/env python3
"""Receives training frames from the userscript and saves them to data/.

The script (src/learn/record.js) POSTs one sample at a time while the car
drives. Each sample is a fixed-size record (see RECORD below), appended to
data/session-<time>.bin, so a session file is just N records back to back
and loads with numpy in one line.

Listens on 127.0.0.1 only: nothing outside this machine can reach it.
Run: .venv/bin/python tools/recorder.py   (or plain python3, it needs nothing else)
"""
import http.server
import json
import pathlib
import time

H, W = 48, 80
# frame RGB uint8, road mask uint8, lane mask uint8, [steering error, bend] float32
RECORD = H * W * 3 + H * W + H * W + 2 * 4
PORT = 8765

DATA = pathlib.Path(__file__).resolve().parent.parent / 'data'
DATA.mkdir(exist_ok=True)
session = DATA / time.strftime('session-%Y%m%d-%H%M%S.bin')
count = 0


class Handler(http.server.BaseHTTPRequestHandler):
    def cors(self):
        # The game page is https://slowroads.io; let it talk to this local server.
        self.send_header('Access-Control-Allow-Origin', 'https://slowroads.io')
        self.send_header('Access-Control-Allow-Methods', 'POST, GET, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        # Chrome's local-network preflight: the old name and the new one.
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('Access-Control-Allow-Local-Network', 'true')

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def do_GET(self):  # status, so the script can show "recorder connected"
        body = json.dumps({'session': session.name, 'frames': count, 'record': RECORD}).encode()
        self.send_response(200)
        self.cors()
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        global count
        n = int(self.headers.get('Content-Length', 0))
        body = self.rfile.read(n)
        if n % RECORD:
            self.send_response(400)
            self.cors()
            self.end_headers()
            return
        with open(session, 'ab') as f:
            f.write(body)
        count += n // RECORD
        self.send_response(200)
        self.cors()
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps({'frames': count}).encode())

    def log_message(self, fmt, *args):  # requests other than frame uploads, and every 100th frame
        if self.command != 'POST' or (count and count % 100 == 0):
            print(f'{self.command} {self.path} -> {fmt % args}  ({count} frames in {session.name})', flush=True)


print(f'recorder on http://127.0.0.1:{PORT}, saving to {session}', flush=True)
http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
