"""Local truth and durable outbox. Network failure never discards pending uploads."""
import json
import os
from pathlib import Path
import sqlite3
import threading
import time


class StorageFull(RuntimeError):
    pass


class Store:
    def __init__(self, directory, max_mb=512):
        self.root = Path(directory)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.root, 0o700)
        self.path = self.root / "gateway.sqlite"
        self.max_bytes = max_mb*1024*1024
        self.lock = threading.RLock()
        self.db = sqlite3.connect(self.path, timeout=30, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA auto_vacuum=INCREMENTAL")
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
          CREATE TABLE IF NOT EXISTS readings(
            device TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL,
            cloud_required INTEGER NOT NULL, cloud_acked INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(device,timestamp));
          CREATE TABLE IF NOT EXISTS states(device TEXT PRIMARY KEY,payload TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS statuses(device TEXT PRIMARY KEY,payload TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,device TEXT NOT NULL,
            timestamp INTEGER NOT NULL,payload TEXT NOT NULL,delivered_at REAL);
          CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,sink TEXT NOT NULL,
            route TEXT NOT NULL,device TEXT NOT NULL,unique_key TEXT NOT NULL,payload TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,next_try REAL NOT NULL DEFAULT 0,
            delivered_at REAL,last_error TEXT,UNIQUE(sink,route,unique_key));
          CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(sink,route,delivered_at,next_try,id);
          CREATE TABLE IF NOT EXISTS upload_status(route TEXT PRIMARY KEY, acknowledged_at INTEGER NOT NULL);
        """)
        self.db.commit()
        os.chmod(self.path, 0o600)

    def close(self):
        with self.lock:
            self.db.close()

    def _space(self):
        size = sum(p.stat().st_size for p in self.root.glob("gateway.sqlite*") if p.is_file())
        if size >= self.max_bytes:
            raise StorageFull("Local database quota reached; pending data retained. Export or enlarge storage.")

    @staticmethod
    def text(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)

    def state(self, device):
        with self.lock:
            row = self.db.execute("SELECT payload FROM states WHERE device=?", (device,)).fetchone()
            return json.loads(row[0]) if row else None

    def commit(self, device, state, status, reading=None, events=(), cloud_route=None, n8n_route=None, cloud_readings=None):
        with self.lock, self.db:
            self._space()
            self.db.execute("INSERT INTO states VALUES(?,?) ON CONFLICT(device) DO UPDATE SET payload=excluded.payload", (device, self.text(state)))
            self.db.execute("INSERT INTO statuses VALUES(?,?) ON CONFLICT(device) DO UPDATE SET payload=excluded.payload", (device, self.text(status)))
            inserted_reading = False
            if reading:
                timestamp = reading["timestamp_ms"]
                inserted_reading = bool(self.db.execute("INSERT OR IGNORE INTO readings(device,timestamp,payload,cloud_required) VALUES(?,?,?,?)",
                                                        (device, timestamp, self.text(reading), int(bool(cloud_route)))).rowcount)
            if cloud_route:
                to_enqueue = ([reading] if (reading and inserted_reading) else []) if cloud_readings is None else cloud_readings
                for item in to_enqueue:
                    self._enqueue("cloud", cloud_route, device, f'{device}:{item["timestamp_ms"]}', item)
            for event in events:
                changed = self.db.execute("INSERT OR IGNORE INTO events(id,device,timestamp,payload) VALUES(?,?,?,?)", (event["event_id"], device, event["occurred_at_ms"], self.text(event))).rowcount
                if changed and n8n_route:
                    self._enqueue("n8n", n8n_route, device, event["event_id"], event)
                if changed and cloud_route and event["event_type"] in (
                    "cycle_started", "cycle_suspected_finished", "cycle_interrupted"
                ) and event.get("source") == "pi_socket128_NOT_identity_verified":
                    self._enqueue("pilot", cloud_route, device, event["event_id"], event)

    def _enqueue(self, sink, route, device, unique_key, payload):
        self.db.execute("INSERT OR IGNORE INTO outbox(sink,route,device,unique_key,payload) VALUES(?,?,?,?,?)",
                        (sink, route, device, unique_key, self.text(payload)))

    def pending(self, sink, route, now=None, limit=1):
        with self.lock:
            return [dict(r) for r in self.db.execute("SELECT * FROM outbox WHERE sink=? AND route=? AND delivered_at IS NULL AND next_try<=? ORDER BY id LIMIT ?",
                    (sink, route, time.time() if now is None else now, limit))]

    def ack(self, rows):
        with self.lock, self.db:
            for row in rows:
                self.db.execute("DELETE FROM outbox WHERE id=?", (row["id"],))
                if row["sink"] == "cloud":
                    data = json.loads(row["payload"])
                    start_ms = data.get("window_start_ms", data["timestamp_ms"])
                    self.db.execute("UPDATE readings SET cloud_acked=1 WHERE device=? AND timestamp>=? AND timestamp<=?",
                                    (row["device"], start_ms, data["timestamp_ms"]))
                elif row["sink"] == "n8n":
                    self.db.execute("UPDATE events SET delivered_at=? WHERE id=?", (time.time(), row["unique_key"]))
            if rows and rows[0]["sink"] == "cloud":
                self.db.execute("INSERT INTO upload_status VALUES(?,?) ON CONFLICT(route) DO UPDATE SET acknowledged_at=excluded.acknowledged_at",
                                (rows[0]["route"], int(time.time()*1000)))

    def pilot_snapshot(self, device, route):
        with self.lock:
            row = self.db.execute("SELECT payload FROM statuses WHERE device=?", (device,)).fetchone()
            status = json.loads(row[0]) if row else {}
            reading = self.db.execute("SELECT MAX(timestamp) FROM readings WHERE device=?", (device,)).fetchone()[0]
            pending = self.db.execute("SELECT COUNT(*) FROM outbox WHERE sink='cloud' AND route=? AND delivered_at IS NULL",
                                      (route,)).fetchone()[0]
            uploaded = self.db.execute("SELECT acknowledged_at FROM upload_status WHERE route=?", (route,)).fetchone()
            return status, reading, pending, uploaded[0] if uploaded else None

    def retry(self, rows, reason):
        with self.lock, self.db:
            for row in rows:
                delay = min(300, 2**min(row["attempts"]+1, 8))
                self.db.execute("UPDATE outbox SET attempts=attempts+1,next_try=?,last_error=? WHERE id=?", (time.time()+delay, reason, row["id"]))

    def prune(self, days):
        cutoff = time.time()-days*86400
        with self.lock, self.db:
            # Only records already confirmed by Cloudflare can be rotated automatically.
            self.db.execute("DELETE FROM readings WHERE timestamp<? AND cloud_acked=1", (int(cutoff*1000),))
            self.db.execute("DELETE FROM outbox WHERE delivered_at IS NOT NULL AND delivered_at<?", (cutoff,))
        with self.lock:
            self.db.execute("PRAGMA incremental_vacuum(2000)")
            self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")

    def overview(self):
        with self.lock:
            return {"devices": [json.loads(r[0]) for r in self.db.execute("SELECT payload FROM statuses ORDER BY device")],
                    "readings": self.db.execute("SELECT COUNT(*) FROM readings").fetchone()[0],
                    "events": self.db.execute("SELECT COUNT(*) FROM events").fetchone()[0],
                    "outbox": [dict(r) for r in self.db.execute("SELECT sink,COUNT(*) AS pending,MAX(attempts) AS maximum_attempts,MIN(last_error) AS last_error FROM outbox WHERE delivered_at IS NULL GROUP BY sink")],
                    "database_bytes": sum(p.stat().st_size for p in self.root.glob("gateway.sqlite*") if p.is_file())}

    def export(self, kind):
        if kind not in ("readings", "events"):
            raise ValueError("unknown export kind")
        with self.lock:
            return [json.loads(r[0]) for r in self.db.execute(f"SELECT payload FROM {kind} ORDER BY timestamp")]
