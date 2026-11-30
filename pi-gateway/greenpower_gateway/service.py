"""One TCP owner per device; acquisition, durable state and manual IPC control."""
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import queue
import signal
import socket
import threading
import time
import uuid
from .config import DEFAULT_NETWORK, device_target, profile
from .network import active_profile, profile_id, routed_source
from .delivery import Uploader, iso, route
from .features import waveform
from .protocol import Decoder, Gap, measure, NETWORK_QUERIES, network_reply, network_setting
from .storage import Store
from .washing import WashTracker

LOG = logging.getLogger("greenpower")


class Processor:
    def __init__(self, config, device, store):
        self.config, self.device, self.store = config, device, store
        self.tracker = WashTracker(device["washing"], store.state(device["id"]))
        self.session = str(uuid.uuid4())
        self.offline = True
        self._reset_session_accumulators()
        self.status = {"device_id": device["id"], "name": device["name"], "connection": "not_connected",
                       "washing_state": "unknown", "last_valid_measurement_ms": None,
                       "sample_rate_configured": device["sample_rate_configured"],
                       "sample_rate_is_hardware_verified": device["calibration"]["sample_rate_verified"],
                       "timestamp_source": "gateway_receive", "note": "Awaiting live validated frames."}
        events = self.tracker.interrupt(int(time.time()*1000), "gateway_restart")
        self.save(events=events)

    def _reset_session_accumulators(self):
        self.session_energy_kwh = 0.0
        self.last_energy_ms = None
        self.last_energy_power_w = None
        self.last_energy_quality = None
        self._cloud_anchor = None
        self._cloud_bucket = None

    @staticmethod
    def _pilot_state(washing_state, power_w=None):
        if washing_state == "cycle_in_progress":
            return "running"
        if washing_state in ("standby", "suspected_finished"):
            return "off" if power_w is not None and power_w <= 1.0 else "standby"
        return "unknown"

    def _flush_cloud_bucket(self):
        if self._cloud_bucket is None:
            return None
        b = self._cloud_bucket
        self._cloud_bucket = None
        last = b["last_row"]
        power_w = b["weighted_power"] / b["duration_ms"] if b["duration_ms"] > 0 else last["power_w"]
        voltage_v = b["sum_v"] / b["count"]
        current_a = b["sum_i"] / b["count"]
        apparent = voltage_v * current_a
        emitted = {
            **last,
            "window_start_ms": b["window_start_ms"],
            "power_w": power_w,
            "voltage_v": voltage_v,
            "current_a": current_a,
            "power_factor": min(1.0, power_w / apparent) if apparent > 1e-9 else None,
            "frames": b["frames"],
            "observed_window_seconds": b["observed_s"],
        }
        self._cloud_anchor = emitted
        return emitted

    def envelope(self, event):
        return {"schema_version": 1, "gateway_id": self.config["gateway_id"],
                "device_id": self.device["id"], "device_name": self.device["name"],
                "source": "simulation_NOT_hardware" if self.config["mode"] == "simulation" else "pi_socket128_NOT_identity_verified",
                "session_id": self.session, **event}

    def save(self, reading=None, events=(), cloud_readings=()):
        self.status["washing_state"] = self.tracker.data["state"]
        power_hint = reading["power_w"] if reading else self.status.get("power_w")
        state = self._pilot_state(self.status["washing_state"], power_hint)
        if state != self.status.get("pilot_state", "unknown"):
            self.status["pilot_state_at_ms"] = reading["timestamp_ms"] if reading else int(time.time()*1000)
        self.status["pilot_state"] = state
        self.status["cycle_id"] = (self.tracker.data.get("cycle") or {}).get("id")
        self.store.commit(self.device["id"], self.tracker.data, self.status, reading,
                          [self.envelope(e) for e in events], route(self.config, "cloud", self.device),
                          route(self.config, "n8n", self.device), cloud_readings=cloud_readings)

    def boundary(self, reason, offline=False):
        trailing = self._flush_cloud_bucket()
        if trailing is not None:
            self.save(cloud_readings=[trailing])
        now = int(time.time()*1000)
        events = self.tracker.interrupt(now, reason)
        if offline and not self.offline:
            events.append(self.tracker.event("device_offline", now, reason=reason))
        if offline:
            self.offline = True
        self.session = str(uuid.uuid4())
        self._reset_session_accumulators()
        self.status.update(connection="offline" if offline else "quality_hold", note=reason,
                           last_valid_measurement_ms=None)
        self.save(events=events)

    def sample(self, timestamp, metrics, frames, seconds, good=True, frame=None):
        if timestamp < 1_577_808_000_000:
            self.boundary("clock_not_set")
            return
        pts = self.device.get("points_per_channel", 128)
        expected = self.device["sample_rate_configured"] / pts * seconds
        coverage = frames/expected if expected else 0
        self.status.update(recent_received_frames=frames, configured_frame_coverage=coverage,
                           recent_reference_power_w=metrics["power_w"])
        if not good or frames < 4 or coverage < self.config["min_frame_fraction"]:
            self.boundary("insufficient_continuous_frames")
            return
        if frames*pts/self.device["sample_rate_configured"] > max(seconds, 1)*self.config["max_burst_seconds"]:
            self.boundary("possible_buffered_burst")
            return
        previous = self.status.get("last_valid_measurement_ms")
        if previous is not None and timestamp <= previous:
            self.boundary("non_increasing_clock")
            return
        cal, wash = self.device["calibration"], self.device["washing"]
        verified = all(cal[k] for k in ("confirmed", "sample_rate_verified", "freshness_verified"))
        quality = "calibrated" if verified else "reference"
        if self.last_energy_ms is not None and (quality != self.last_energy_quality or timestamp - self.last_energy_ms > 60_000):
            trailing = self._flush_cloud_bucket()
            if trailing is not None:
                self.save(cloud_readings=[trailing])
            self.session = str(uuid.uuid4())
            self._reset_session_accumulators()
        prev_sample_ms = self.last_energy_ms
        if prev_sample_ms is not None and timestamp > prev_sample_ms:
            dt_ms = timestamp - prev_sample_ms
            self.session_energy_kwh += ((self.last_energy_power_w + metrics["power_w"]) * 0.5) * dt_ms / 3_600_000_000.0
        self.last_energy_ms = timestamp
        self.last_energy_power_w = metrics["power_w"]
        self.last_energy_quality = quality

        eligible = verified and wash["enabled"] and wash["confirmed"]
        events = self.tracker.update(timestamp, metrics["power_w"], eligible)
        if self.offline:
            events.append(self.tracker.event("device_recovered", timestamp,
                                            measurement_verified=verified))
        self.offline = False
        washing_state = self.tracker.data["state"]
        pilot_state = self._pilot_state(washing_state, metrics["power_w"])
        row = {"device_id": self.device["id"], "timestamp_ms": timestamp, "session_id": self.session,
               "profile": profile(self.device), "sample_rate_configured": self.device["sample_rate_configured"],
               "quality": quality, "appliance_id": self.device["appliance_id"],
               "source": "simulation_NOT_hardware" if self.config["mode"] == "simulation" else "pi_socket128_NOT_identity_verified",
               "frames": frames, "configured_frame_coverage": coverage, "observed_window_seconds": seconds,
               "timestamp_source": "gateway_receive", "washing_state": washing_state,
               "pilot_state": pilot_state, "session_energy_kwh": round(self.session_energy_kwh, 9), **metrics}
        if frame is not None and self.config["cloud"]["waveforms"]:
            window = waveform(frame)
            if window:
                row["waveform"] = window

        cloud_cfg = self.config["cloud"]
        step_w = cloud_cfg.get("power_step_w", 15.0)
        if cloud_cfg.get("waveforms") or self._cloud_anchor is None:
            cloud_rows = []
            if self._cloud_bucket is not None:
                cloud_rows.append(self._flush_cloud_bucket())
            emitted = {**row, "window_start_ms": timestamp}
            self._cloud_anchor = emitted
            cloud_rows.append(emitted)
        elif pilot_state != self._cloud_anchor.get("pilot_state") or abs(metrics["power_w"] - self._cloud_anchor["power_w"]) >= step_w:
            cloud_rows = []
            if self._cloud_bucket is not None:
                cloud_rows.append(self._flush_cloud_bucket())
            start_ms = prev_sample_ms + 1 if prev_sample_ms is not None and prev_sample_ms < timestamp else timestamp
            emitted = {**row, "window_start_ms": start_ms}
            self._cloud_anchor = emitted
            cloud_rows.append(emitted)
        else:
            weight_ms = max(1, timestamp - prev_sample_ms) if prev_sample_ms is not None else max(1, int(seconds * 1000))
            if self._cloud_bucket is None:
                start_ms = prev_sample_ms + 1 if prev_sample_ms is not None and prev_sample_ms < timestamp else timestamp
                self._cloud_bucket = {
                    "window_start_ms": start_ms, "weighted_power": 0.0, "duration_ms": 0,
                    "sum_v": 0.0, "sum_i": 0.0, "frames": 0, "observed_s": 0.0, "count": 0, "last_row": row,
                }
            b = self._cloud_bucket
            b["weighted_power"] += metrics["power_w"] * weight_ms
            b["duration_ms"] += weight_ms
            b["sum_v"] += metrics["voltage_v"]
            b["sum_i"] += metrics["current_a"]
            b["frames"] += frames
            b["observed_s"] += seconds
            b["count"] += 1
            b["last_row"] = row
            active = metrics["power_w"] > wash["off_w"]
            interval_ms = int((cloud_cfg.get("active_upload_seconds", 10) if active else cloud_cfg.get("idle_upload_seconds", 30)) * 1000)
            cloud_rows = [self._flush_cloud_bucket()] if timestamp - self._cloud_anchor["timestamp_ms"] >= interval_ms else []

        self.status.update(connection="receiving", note="validated_frame_window" if eligible else "measurement_or_cycle_rules_not_confirmed",
                           last_valid_measurement_ms=timestamp, measurement_quality=row["quality"],
                           last_good_at_ms=timestamp, session_energy_kwh=row["session_energy_kwh"],
                           configured_frame_coverage=coverage, frames_in_window=frames, **metrics)
        self.save(reading=row, events=events, cloud_readings=cloud_rows)


class RawWriter:
    def __init__(self, config, directory, device_id):
        self.config, self.root, self.device_id = config, Path(directory)/"raw", device_id
        self.file = None
        self.size = 0
        if config["enabled"]:
            self.root.mkdir(exist_ok=True, mode=0o700)

    def write(self, data):
        if not self.config["enabled"]:
            return
        limit = self.config["segment_mb"]*1024*1024
        if self.file is None or self.size+len(data) > limit:
            self.close()
            target = self.root / (f"{int(time.time()*1000)}-{self.device_id}-{uuid.uuid4().hex[:6]}.bin")
            self.file = target.open("xb")
            os.chmod(target, 0o600)
            self.size = 0
            # Per-device quota; inactive segments only. This is explicitly opt-in.
            files = sorted(self.root.glob(f"*-{self.device_id}-*.bin"), key=lambda p: p.stat().st_mtime)
            total = sum(p.stat().st_size for p in files)
            for old in files:
                if total+limit <= self.config["max_total_mb"]*1024*1024:
                    break
                if str(old) != self.file.name:
                    total -= old.stat().st_size
                    old.unlink()
        self.file.write(data)
        self.file.flush()
        self.size += len(data)

    def close(self):
        if self.file:
            self.file.close()
            self.file = None


def command_bytes(device, action, request=None):
    if action == "start-data":
        return b"#"
    if action == "stop-data":
        return b"$"
    if isinstance(action, str) and action in NETWORK_QUERIES:
        return NETWORK_QUERIES[action].encode("ascii")
    if action == "set-network":
        return network_setting(request.get("field"), request.get("value"))
    if action not in ("power-on", "power-off") or not device["power_control_enabled"]:
        raise ValueError("power control is not enabled for this device")
    if device["relay_encoding"] == "single_byte":
        return b"!" if action == "power-on" else b'"'
    return ("！" if action == "power-on" else "“").encode("utf-8")


class DeviceWorker:
    def __init__(self, config, device, store, stop):
        self.config, self.device, self.stop = config, device, stop
        self.processor = Processor(config, device, store)
        self.commands = queue.Queue()
        self.connection_lock = threading.Lock()
        self.connected = False
        self.paused = False

    def control(self, request):
        action = request.get("action")
        if action == "link-status":
            with self.connection_lock:
                return {"ok": True, "tcp_connected": self.connected,
                        "last_reading_ms": self.processor.status.get("last_valid_measurement_ms"),
                        "paused": self.paused}
        if not isinstance(action, str):
            return {"ok": False, "error": "invalid command"}
        if action in ("power-on", "power-off", "set-network") and request.get("confirm_device") != self.device["id"]:
            return {"ok": False, "error": "explicit device confirmation required"}
        try:
            payload = command_bytes(self.device, action, request)
        except ValueError as error:
            return {"ok": False, "error": str(error)}
        completed = threading.Event()
        result = {}
        with self.connection_lock:
            if not self.connected:
                return {"ok": False, "error": "插座 TCP 尚未连接，指令未发送"}
            self.commands.put((time.monotonic()+3, payload, action, completed, result))
        if not completed.wait(5):
            return {"ok": False, "execution_verified": False, "error": "command not confirmed; do not blindly retry"}
        return result

    def _disconnected(self):
        with self.connection_lock:
            self.connected = False
            while not self.commands.empty():
                _, _, _, done, result = self.commands.get_nowait()
                result.update(ok=False, execution_verified=False, error="连接已关闭，指令未发送")
                done.set()

    def _commands(self, client):
        reset = False
        while True:
            try:
                deadline, payload, action, done, result = self.commands.get_nowait()
            except queue.Empty:
                break
            try:
                if time.monotonic() > deadline:
                    result.update(ok=False, execution_verified=False, error="request expired without sending")
                elif (action in NETWORK_QUERIES or action == "set-network") and not self.paused:
                    result.update(ok=False, error="请先停止采集，再发送网络查询或配置指令")
                else:
                    client.sendall(payload)  # Never automatically retry relay actions.
                    result.update(ok=True, bytes_sent=len(payload), execution_verified=False,
                                  message="已发送。继电器的实际通断需现场确认。"
                                  if action.startswith("power-") else "已发送指令。")
                    if action in NETWORK_QUERIES or action == "set-network":
                        reply, closed = b"", False
                        end = time.monotonic()+0.55
                        while time.monotonic() < end and len(reply) < 4096:
                            try:
                                chunk = client.recv(4096-len(reply))
                            except socket.timeout:
                                if reply:
                                    break
                                continue
                            if not chunk:
                                closed = True
                                break
                            reply += chunk
                        result.update(reply_bytes=len(reply), peer_closed=closed,
                                      message="已发送。请用模式与角色查询或重新连接核对是否生效。")
                        if action in NETWORK_QUERIES:
                            result["reported"] = network_reply(reply)
                    if action in ("start-data", "stop-data"):
                        self.paused = action == "stop-data"
                        self.processor.boundary("manual_"+action)
                        if self.paused:
                            self.processor.status["connection"] = "collection_paused"
                            self.processor.save()
                        reset = True
            except OSError:
                result.update(ok=False, execution_verified=False, error="write uncertain; not retried")
            finally:
                done.set()
        return reset

    def run(self):
        retry, started = 1, time.monotonic()
        raw = RawWriter(self.config["raw"], self.config["data_dir"], self.device["id"])
        try:
            while not self.stop.is_set():
                try:
                    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as client:
                        network = self.config.get("network", DEFAULT_NETWORK)
                        source = self.device["source_ip"]
                        if network["mode"] != "manual":
                            try:
                                if active_profile(network["interface"]) != profile_id(network, network["mode"]):
                                    raise RuntimeError("等待已配置的设备侧 Wi-Fi")
                                actual_source = routed_source(self.device["host"], network["interface"])
                                if source and actual_source != source:
                                    raise RuntimeError("热点 IPv4 地址已变更")
                            except RuntimeError as error:
                                raise ConnectionError(str(error)) from error
                            source = actual_source
                        if source:
                            client.bind((source, 0))
                        client.settimeout(5)
                        client.connect((self.device["host"], self.device["port"]))
                        client.settimeout(0.2)
                        decoder = Decoder(points=self.device.get("points_per_channel", 128))
                        self.processor.boundary("tcp_connection_opened")
                        if self.device["start_data_on_connect"] and not self.paused:
                            client.sendall(b"#")  # Data stream only, never relay power.
                        with self.connection_lock:
                            self.connected = True
                        last_valid = start = time.monotonic()
                        last_wall = time.time()
                        totals, frames = {}, 0
                        retry = 1
                        while not self.stop.is_set():
                            if self._commands(client):
                                decoder, totals, frames = Decoder(points=self.device.get("points_per_channel", 128)), {}, 0
                                start = time.monotonic()
                                last_wall = time.time()
                            try:
                                data = client.recv(65536)
                                if not data:
                                    raise ConnectionError("peer closed")
                                if self.paused:
                                    last_valid = start = time.monotonic()
                                    last_wall = time.time()
                                    continue
                                raw.write(data)
                                if frames and time.monotonic()-last_valid > self.device["washing"]["maximum_gap_seconds"]:
                                    self.processor.boundary("gap_before_new_frames")
                                    totals, frames, start, last_wall = {}, 0, time.monotonic(), time.time()
                                for event in decoder.feed(data):
                                    if isinstance(event, Gap):
                                        self.processor.boundary("frame_resynchronization")
                                        totals, frames, start = {}, 0, time.monotonic()
                                        last_wall = time.time()
                                        continue
                                    try:
                                        values = measure(event, self.device["calibration"])
                                    except ValueError:
                                        continue
                                    for key, value in values.items():
                                        if value is not None:
                                            totals[key] = totals.get(key, 0)+value
                                    frames += 1
                                    last_frame = event
                                    last_valid = time.monotonic()
                                self.processor.status.update(frames_total=decoder.good,
                                    checksum_failures=decoder.bad, discarded_bytes=decoder.discarded)
                            except socket.timeout:
                                pass
                            mono, wall = time.monotonic(), time.time()
                            elapsed = mono-start
                            if elapsed >= self.config["summary_seconds"] and not self.paused:
                                if abs((wall-last_wall)-elapsed) > 2:
                                    self.processor.boundary("wall_clock_changed")
                                elif frames and mono-last_valid <= self.device["washing"]["maximum_gap_seconds"]:
                                    metrics = {key: totals.get(key, 0)/frames for key in ("voltage_v", "current_a", "power_w")}
                                    metrics["power_factor"] = metrics["power_w"]/(metrics["voltage_v"]*metrics["current_a"]) if metrics["voltage_v"]*metrics["current_a"] > 1e-9 else None
                                    self.processor.sample(int(wall*1000), metrics, frames, elapsed, frame=last_frame)
                                elif mono-last_valid > self.device["washing"]["maximum_gap_seconds"] and not self.processor.offline:
                                    self.processor.boundary("no_fresh_valid_window")
                                totals, frames, start, last_wall = {}, 0, mono, wall
                            if mono-last_valid >= self.config["stale_seconds"] and not self.paused:
                                raise ConnectionError("no valid frames")
                except OSError as error:
                    self._disconnected()
                    LOG.debug("%s: %s", self.device["id"], error)
                    self.processor.boundary("tcp_unavailable_or_stale", offline=True)
                    LOG.warning("%s: socket unavailable; retry in %ss", self.device["id"], retry)
                    self.stop.wait(retry)
                    retry = min(30, retry*2)
        finally:
            self._disconnected()
            raw.close()
            self.processor.boundary("gateway_stopped", offline=True)


class Gateway:
    def __init__(self, config):
        self.config = config
        self.store = Store(config["data_dir"], config["max_database_mb"])
        self.stop = threading.Event()
        self.workers = {}
        self.threads = []
        self.failures = []
        self.control_path = Path(config["data_dir"])/"control.sock"

    def _guard(self, target):
        try:
            target()
        except Exception as error:
            self.failures.append(type(error).__name__)
            LOG.error("Background service failed (%s); acquisition stopping", type(error).__name__)
            self.stop.set()

    def _uploader(self):
        uploader = Uploader(self.config, self.store)
        maintenance = next_upload = 0
        while not self.stop.is_set():
            if time.monotonic() >= next_upload:
                uploader.once(self.stop.is_set)
                next_upload = time.monotonic()+self.config["upload_interval_seconds"]
            uploader.sync_pilot(self.stop.is_set)
            if time.monotonic() >= maintenance:
                self.store.prune(self.config["history_days"])
                maintenance = time.monotonic()+3600
            self.stop.wait(max(0.1, min(10, next_upload-time.monotonic())))

    def _control(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
            # Caller must hold the directory's exclusive instance lock.
            if self.control_path.exists():
                self.control_path.unlink()
            server.bind(str(self.control_path))
            os.chmod(self.control_path, 0o600)
            server.listen(4)
            server.settimeout(0.5)
            while not self.stop.is_set():
                try:
                    client, _ = server.accept()
                except socket.timeout:
                    continue
                with client:
                    client.settimeout(6)
                    content = b""
                    try:
                        while b"\n" not in content and len(content) <= 4096:
                            part = client.recv(1024)
                            if not part:
                                break
                            content += part
                        if len(content) > 4096:
                            raise ValueError("oversized control request")
                        request = json.loads(content)
                        if not isinstance(request, dict):
                            raise ValueError("object required")
                        worker = self.workers.get(request.get("device_id"))
                        response = worker.control(request) if worker else {"ok": False, "error": "unknown device"}
                    except (ValueError, OSError):
                        response = {"ok": False, "error": "invalid control request"}
                    try:
                        client.sendall((json.dumps(response)+"\n").encode())
                    except OSError:
                        pass
        if self.control_path.exists():
            self.control_path.unlink()

    def run(self, seconds=0):
        import fcntl
        lock_file = (Path(self.config["data_dir"])/"gateway.lock").open("a")
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            lock_file.close()
            raise RuntimeError("A gateway instance already owns this data directory")
        network = self.config.get("network", DEFAULT_NETWORK)
        targets = [device_target(device, network) for device in self.config["devices"]]
        self.workers = {}
        for target in targets:
            if target["host"]:
                self.workers[target["id"]] = DeviceWorker(self.config, target, self.store, self.stop)
            else:
                Processor(self.config, target, self.store).boundary("waiting_for_hotspot_peer", offline=True)
                LOG.info("%s: waiting for configured hotspot peer address", target["id"])
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: self.stop.set())
        for target in [w.run for w in self.workers.values()]+[self._uploader, self._control]:
            thread = threading.Thread(target=self._guard, args=(target,), daemon=True)
            thread.start()
            self.threads.append(thread)
        LOG.info("Gateway started: %s devices; mode=%s", len(self.workers), self.config["mode"])
        try:
            self.stop.wait(seconds if seconds else None)
        finally:
            self.stop.set()
            for thread in self.threads:
                thread.join(timeout=20)
            alive = any(t.is_alive() for t in self.threads)
            if not alive:
                self.store.close()
            else:
                self.failures.append("ThreadDidNotStop")
            lock_file.close()
        if self.failures:
            raise RuntimeError("Gateway stopped after service error: "+", ".join(self.failures))
