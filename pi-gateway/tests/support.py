import copy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import socketserver
import select
import threading
import time
from greenpower_gateway.config import DEFAULT, DEFAULT_DEVICE
from greenpower_gateway.protocol import encode_fixture


def config(directory, port=8266):
    c = copy.deepcopy(DEFAULT)
    c.update(mode="simulation", data_dir=str(directory), summary_seconds=0.5,
             upload_interval_seconds=1, stale_seconds=3)
    d = c["devices"][0]
    d.update(id="demo-washer-01", host="127.0.0.1", port=port)
    d["calibration"].update(confirmed=True, sample_rate_verified=True, freshness_verified=True)
    d["washing"].update(enabled=True, confirmed=True, baseline_seconds=1, start_seconds=1,
                          finish_seconds=30, minimum_cycle_seconds=3)
    return c


def frame(power=200):
    v = [round(160*math.sin(2*math.pi*j/128)) for j in range(128)]
    amplitude = power / (160*1.935205*0.011848/2)
    i = [round(amplitude*math.sin(2*math.pi*j/128)) for j in range(128)]
    return encode_fixture(v, i)


class MeterServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, schedule=lambda t: 5, wait_for_start=False):
        super().__init__(("127.0.0.1", 0), MeterHandler)
        self.schedule = schedule
        self.wait_for_start = wait_for_start
        self.received_commands = bytearray()
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.stop.set()
        self.shutdown()
        self.server_close()
        self.thread.join(timeout=3)


class MeterHandler(socketserver.BaseRequestHandler):
    def handle(self):
        self.request.settimeout(0.5)
        started = not self.server.wait_for_start
        began = time.monotonic()
        next_tick = began
        while not self.server.stop.is_set():
            try:
                readable, _, _ = select.select([self.request], [], [], 0)
                if readable:
                    data = self.request.recv(64)
                    if not data:
                        return
                    self.server.received_commands.extend(data)
                    if b"#" in data:
                        started = True
                    if b"$" in data:
                        started = False
            except OSError:
                return
            if started:
                try:
                    self.request.sendall(frame(self.server.schedule(time.monotonic()-began)))
                except OSError:
                    return
            next_tick += 0.02
            if time.monotonic()-next_tick > 0.5:
                next_tick = time.monotonic()
            self.server.stop.wait(max(0, next_tick-time.monotonic()))


class Receiver(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, directory):
        super().__init__(("127.0.0.1", 0), ReceiverHandler)
        self.output = Path(directory)/"mock-receiver.jsonl"
        self.keys = set()
        self.accepted = []
        self.fail_next = False
        self.malformed_ack = False
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return "http://127.0.0.1:"+str(self.server_address[1])

    def close(self):
        self.shutdown()
        self.server_close()
        self.thread.join(timeout=3)


class ReceiverHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        if n > 4_000_000:
            self.send_error(413)
            return
        payload = json.loads(self.rfile.read(n))
        if self.headers.get("Authorization") != "Bearer demo-token":
            self.send_error(401)
            return
        if self.server.fail_next:
            self.server.fail_next = False
            self.send_error(503)
            return
        if self.path == "/redirect":
            self.send_response(307)
            self.send_header("Location", self.server.url+"/stolen")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path == "/api/ingest":
            inserted = duplicates = 0
            for row in payload["readings"]:
                key = (row["device_id"], row["timestamp"])
                if key in self.server.keys:
                    duplicates += 1
                else:
                    self.server.keys.add(key)
                    inserted += 1
            response = {"inserted": inserted, "duplicates": duplicates}
        else:
            response = {"accepted": True, "event_id": payload["event_id"]}
        # Only this local test receiver is used. It writes before acknowledging.
        with self.server.output.open("a", encoding="utf-8") as target:
            target.write(json.dumps({"path": self.path, "body": payload})+"\n")
            target.flush()
            os.fsync(target.fileno())
        self.server.accepted.append(payload)
        if self.server.malformed_ack:
            response = {"ok": True}
        data = json.dumps(response).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
