import copy
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from greenpower_gateway.config import DEFAULT, validate
from greenpower_gateway.delivery import Uploader, cloud_payload, post, route
from greenpower_gateway.protocol import Decoder, Frame, Gap, measure
from greenpower_gateway.service import Processor, command_bytes
from greenpower_gateway.service import DeviceWorker
import threading
from greenpower_gateway.storage import Store, StorageFull
from greenpower_gateway.washing import WashTracker
from support import config, frame, MeterServer, Receiver


class ProtocolTests(unittest.TestCase):
    def test_fragmented_and_coalesced_frames(self):
        data = frame(200)+frame(400)
        d, events = Decoder(), []
        for i in range(0, len(data), 7):
            events.extend(d.feed(data[i:i+7]))
        self.assertEqual(sum(isinstance(x, Frame) for x in events), 2)
        self.assertEqual((d.bad, d.discarded), (0, 0))

    def test_corruption_has_ordered_boundary(self):
        corrupt = bytearray(frame())
        corrupt[100] ^= 8
        d = Decoder()
        events = d.feed(frame()+corrupt+frame())
        self.assertIsInstance(events[0], Frame)
        self.assertIsInstance(events[1], Gap)
        self.assertIsInstance(events[2], Frame)
        self.assertEqual(d.good, 2)
        self.assertEqual(d.discarded, 518)

    def test_reference_power_and_pf(self):
        f = Decoder().feed(frame(200))[0]
        result = measure(f, DEFAULT["devices"][0]["calibration"])
        self.assertAlmostEqual(result["power_w"], 200, delta=2)
        self.assertAlmostEqual(result["power_factor"], 1, delta=0.01)

    def test_negative_polarity_is_not_consumption(self):
        cal = copy.deepcopy(DEFAULT["devices"][0]["calibration"])
        cal["current_sign"] = -1
        with self.assertRaises(ValueError):
            measure(Decoder().feed(frame())[0], cal)

    def test_clipped_and_zero_voltage_rejected(self):
        with self.assertRaises(ValueError):
            measure(Frame((32767,)*128, (1,)*128), DEFAULT["devices"][0]["calibration"])
        with self.assertRaises(ValueError):
            measure(Frame((0,)*128, (1,)*128), DEFAULT["devices"][0]["calibration"])

    def test_incomplete_and_unsupported_32_point_data_not_accepted(self):
        d = Decoder()
        self.assertEqual(d.feed(frame()[:517]), [])
        self.assertEqual(d.good, 0)
        self.assertEqual(Decoder().feed(b"\x68\x01\x02"+bytes(131))[-1].__class__, Gap)

    def test_bound_buffer(self):
        d = Decoder()
        result = d.feed(b"x"*1_048_577)
        self.assertEqual(len(d.buffer), 0)
        self.assertIsInstance(result[0], Gap)


class ConfigurationTests(unittest.TestCase):
    def test_real_defaults_are_passive_and_unverified(self):
        c = copy.deepcopy(DEFAULT)
        validate(c)
        self.assertFalse(c["cloud"]["enabled"])
        self.assertFalse(c["n8n"]["enabled"])
        self.assertFalse(c["devices"][0]["start_data_on_connect"])
        self.assertFalse(c["devices"][0]["power_control_enabled"])

    def test_simulation_cannot_target_production(self):
        with tempfile.TemporaryDirectory() as path:
            c = config(path)
            c["cloud"]["enabled"] = True
            with self.assertRaises(ValueError):
                validate(c)

    def test_simulation_cannot_open_real_socket(self):
        c = copy.deepcopy(DEFAULT)
        c["mode"] = "simulation"
        with self.assertRaises(ValueError):
            validate(c)

    def test_duplicate_physical_endpoint_rejected(self):
        c = copy.deepcopy(DEFAULT)
        second = copy.deepcopy(c["devices"][0])
        second.update(id="washer-02", source_ip="192.168.1.99")
        c["devices"].append(second)
        with self.assertRaises(ValueError):
            validate(c)

    def test_invalid_flags_thresholds_and_credentials(self):
        for edit in (lambda c: c["cloud"].update(enabled="false"),
                     lambda c: c["devices"][0]["washing"].update(off_w=100),
                     lambda c: c["devices"][0]["calibration"].update(voltage_scale=float("nan")),
                     lambda c: c["devices"][0].update(port=8266.0),
                     lambda c: c["devices"][0].update(sample_rate_configured=6400.0),
                     lambda c: c["cloud"].update(token_env="a bad name")):
            c = copy.deepcopy(DEFAULT)
            edit(c)
            with self.assertRaises(ValueError):
                validate(c)

    def test_device_id_matches_cloudflare_ascii_contract(self):
        c = copy.deepcopy(DEFAULT)
        c["devices"][0]["id"] = "洗衣机01"
        with self.assertRaises(ValueError):
            validate(c)


class CycleTests(unittest.TestCase):
    def setUp(self):
        self.rules = copy.deepcopy(DEFAULT["devices"][0]["washing"])
        self.rules.update(baseline_seconds=1, start_seconds=2, finish_seconds=5,
                          minimum_cycle_seconds=2, maximum_gap_seconds=2)
        self.tracker = WashTracker(self.rules)
        self.t = 1_800_000_000_000

    def feed(self, powers, eligible=True):
        events = []
        for power in powers:
            self.t += 1000
            events.extend(self.tracker.update(self.t, power, eligible))
        return events

    def start(self):
        self.feed([3, 3])
        events = self.feed([200, 200, 200, 200])
        self.assertEqual([e["event_type"] for e in events], ["cycle_started"])
        return events[0]["cycle_id"]

    def test_start_requires_baseline_and_hold(self):
        self.feed([200]*5)
        self.assertEqual(self.tracker.data["state"], "activity_untracked")
        self.assertIsNone(self.tracker.data["cycle"])

    def test_idle_at_start_never_means_finished(self):
        self.assertEqual(self.feed([2]*20), [])
        self.assertEqual(self.tracker.data["state"], "standby")

    def test_short_pause_keeps_same_cycle(self):
        cycle = self.start()
        self.assertEqual(self.feed([2, 2, 2, 200, 200]), [])
        self.assertEqual(self.tracker.data["cycle"]["id"], cycle)

    def test_finished_is_suspected_and_energy_excludes_wait_tail(self):
        cycle = self.start()
        self.feed([200]*4)
        events = self.feed([2]*8)
        finish = next(e for e in events if e["event_type"] == "cycle_suspected_finished")
        self.assertEqual(finish["cycle_id"], cycle)
        self.assertLess(finish["ended_at_ms"], finish["occurred_at_ms"])
        self.assertGreater(finish["observed_energy_kwh"], 0)
        self.assertNotIn("cycle_completed", [e["event_type"] for e in events])

    def test_missing_data_interrupts_not_finishes(self):
        self.start()
        events = self.tracker.update(self.t+10000, 2, True)
        self.assertEqual(events[0]["event_type"], "cycle_interrupted")
        self.assertIsNone(self.tracker.data["cycle"])

    def test_unverified_measurement_blocks_cycles(self):
        self.assertEqual(self.feed([2]*5+[200]*10, eligible=False), [])
        self.assertIsNone(self.tracker.data["cycle"])

    def test_restart_preserves_partial_energy_as_interrupted(self):
        cycle = self.start()
        restored = WashTracker(self.rules, self.tracker.data)
        events = restored.interrupt(self.t+1000, "restart")
        self.assertEqual(events[0]["cycle_id"], cycle)
        self.assertEqual(events[0]["event_type"], "cycle_interrupted")

    def test_duplicate_timestamp_does_not_count_energy_twice(self):
        self.start()
        value = self.tracker.data["cycle"]["kwh"]
        self.tracker.update(self.t, 10000, True)
        self.assertEqual(self.tracker.data["cycle"]["kwh"], value)

    def test_devices_have_independent_cycles(self):
        cycle = self.start()
        other = WashTracker(self.rules)
        for i in range(10):
            other.update(self.t+i*1000, 2, True)
        self.assertIsNone(other.data["cycle"])
        self.assertEqual(self.tracker.data["cycle"]["id"], cycle)


class PersistenceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.c = config(self.temp.name)
        self.c["cloud"].update(enabled=True, base_url="http://127.0.0.1:8080")
        self.c["n8n"].update(enabled=True, webhook_url="http://127.0.0.1:8080/events")
        self.store = Store(self.temp.name)
        self.p = Processor(self.c, self.c["devices"][0], self.store)
        self.now = int(time.time()*1000)

    def tearDown(self):
        self.store.close()
        self.temp.cleanup()

    def sample(self):
        self.p.sample(self.now, {"voltage_v": 220, "current_a": 1, "power_w": 200, "power_factor": 0.91}, 50, 1)

    def uploader(self, sender):
        return Uploader(self.c, self.store, {"GML_INGEST_KEY": "test-only", "GML_N8N_TOKEN": "test-only"}, sender)

    def test_row_and_queue_survive_restart(self):
        self.sample()
        self.store.close()
        self.store = Store(self.temp.name)
        self.assertEqual(self.store.overview()["readings"], 1)
        self.assertEqual(self.store.pending("cloud", route(self.c, "cloud", self.c["devices"][0]))[0]["device"], "demo-washer-01")

    def test_http_200_wrong_ack_retains_data(self):
        self.sample()
        self.uploader(lambda *_: {"ok": True}).once()
        self.assertEqual(self.store.overview()["outbox"][0]["pending"], 1)

    def test_valid_ack_removes_queue_keeps_record(self):
        self.sample()
        def sender(url, token, payload):
            return {"inserted": len(payload["readings"]), "duplicates": 0} if url.endswith("/api/ingest") else {"accepted": True, "event_id": payload["event_id"]}
        self.uploader(sender).once()
        self.assertEqual(self.store.overview()["outbox"], [])
        self.assertEqual(self.store.overview()["readings"], 1)

    def test_upload_route_change_does_not_reroute_pending_data(self):
        self.sample()
        self.c["cloud"]["base_url"] = "http://127.0.0.1:9090"
        calls = []
        self.uploader(lambda *args: calls.append(args) or {}).once()
        self.assertFalse(any(a[0].endswith("/api/ingest") for a in calls))

    def test_reference_power_not_marked_calibrated(self):
        self.p.device["calibration"]["confirmed"] = False
        self.sample()
        record = self.store.export("readings")[0]
        self.assertEqual(record["quality"], "reference")
        self.assertEqual(record["washing_state"], "unknown")

    def test_low_coverage_and_burst_never_save_consumption(self):
        metrics = {"voltage_v": 220, "current_a": 1, "power_w": 200, "power_factor": 0.91}
        self.p.sample(self.now, metrics, 4, 1)
        self.p.sample(self.now+1000, metrics, 500, 1)
        self.assertEqual(self.store.overview()["readings"], 0)

    def test_old_event_is_history_not_live_alert(self):
        event = self.p.tracker.event("device_offline", self.now-900000)
        self.p.save(events=[event])
        received = []
        def sender(url, token, body):
            received.append(body)
            return {"accepted": True, "event_id": body["event_id"]}
        self.uploader(sender).once()
        self.assertEqual(received[0]["delivery"], "history")
        self.assertFalse(received[0]["live_alert_eligible"])

    def test_pending_records_not_pruned(self):
        self.now -= 10*86400000
        self.sample()
        self.store.prune(1)
        self.assertEqual(self.store.overview()["readings"], 1)

    def test_storage_quota_does_not_delete_history(self):
        self.sample()
        self.store.max_bytes = 1
        with self.assertRaises(StorageFull):
            self.p.save()
        self.assertEqual(self.store.overview()["readings"], 1)

    def test_power_control_requires_explicit_enable(self):
        with self.assertRaises(ValueError):
            command_bytes(self.c["devices"][0], "power-on")
        self.assertEqual(command_bytes(self.c["devices"][0], "start-data"), b"#")

    def test_n8n_wrong_event_id_retains_event(self):
        self.p.save(events=[self.p.tracker.event("device_offline", self.now)])
        self.uploader(lambda *_: {"accepted": True, "event_id": "someone-elses-event"}).once()
        pending = self.store.pending("n8n", route(self.c, "n8n", self.c["devices"][0]), now=time.time()+1000)
        self.assertEqual(len(pending), 1)

    def test_ack_loss_retries_same_device_and_timestamp(self):
        self.sample()
        seen = []
        def fail_once(url, token, body):
            if url.endswith("/api/ingest"):
                seen.append(body)
                raise TimeoutError()
            return {"accepted": True, "event_id": body["event_id"]}
        self.uploader(fail_once).once()
        self.store.db.execute("UPDATE outbox SET next_try=0")
        self.store.db.commit()
        def retry(url, token, body):
            seen.append(body)
            return {"inserted": 0, "duplicates": len(body["readings"])}
        self.uploader(retry).once()
        self.assertEqual(seen[0], seen[1])
        self.assertEqual(self.store.overview()["readings"], 1)

    def test_expired_command_is_not_sent_or_retried(self):
        worker = DeviceWorker(self.c, self.c["devices"][0], self.store, threading.Event())
        class Wire:
            def __init__(self): self.sent = []
            def sendall(self, data): self.sent.append(data)
        wire = Wire()
        done, result = threading.Event(), {}
        worker.commands.put((time.monotonic()-1, b"!", "power-on", done, result))
        worker._commands(wire)
        self.assertEqual(wire.sent, [])
        self.assertFalse(result["ok"])
        self.assertTrue(done.is_set())


class LocalNetworkTests(unittest.TestCase):
    def test_redirect_does_not_forward_credentials(self):
        with tempfile.TemporaryDirectory() as path:
            receiver = Receiver(path)
            try:
                with self.assertRaises(Exception):
                    post(receiver.url+"/redirect", "demo-token", {})
                self.assertEqual(receiver.accepted, [])
            finally:
                receiver.close()

    def test_end_to_end_tcp_sqlite_http_without_relay(self):
        with tempfile.TemporaryDirectory() as path:
            meter = MeterServer(schedule=lambda t: 5 if t < 2.8 else 200)
            receiver = Receiver(path)
            c = config(path, meter.server_address[1])
            c["cloud"].update(enabled=True, base_url=receiver.url)
            c["n8n"].update(enabled=True, webhook_url=receiver.url+"/events")
            config_path = Path(path)/"simulation.json"
            config_path.write_text(json.dumps(c))
            env = {**os.environ, "GML_INGEST_KEY": "demo-token", "GML_N8N_TOKEN": "demo-token"}
            try:
                result = subprocess.run([sys.executable, "-m", "greenpower_gateway", "--config", str(config_path), "run", "--seconds", "7.5"],
                                        env=env, capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stderr)
                store = Store(path)
                try:
                    self.assertGreater(store.overview()["readings"], 4)
                    events = store.export("events")
                    self.assertIn("cycle_started", [e["event_type"] for e in events])
                    self.assertNotIn("cycle_suspected_finished", [e["event_type"] for e in events])
                finally:
                    store.close()
                self.assertGreater(len(receiver.accepted), 1)
                self.assertEqual(meter.received_commands, b"")
            finally:
                meter.close()
                receiver.close()


if __name__ == "__main__":
    unittest.main()
