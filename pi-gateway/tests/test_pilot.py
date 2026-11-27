import json
import math
import tempfile
import time
import unittest

from greenpower_gateway.config import DEFAULT, profile
from greenpower_gateway.delivery import Uploader, route
from greenpower_gateway.features import waveform
from greenpower_gateway.protocol import Frame
from greenpower_gateway.storage import Store


class PilotSyncTests(unittest.TestCase):
    def test_cycle_stays_pending_until_acknowledged_and_diagnostics_are_independent(self):
        cloud = {**DEFAULT["cloud"], "enabled": True}
        config = {**DEFAULT, "cloud": cloud}
        device = config["devices"][0]
        now = int(time.time()*1000)-9000
        reading = {"device_id": device["id"], "timestamp_ms": now, "session_id": "fixture",
                   "profile": profile(device), "sample_rate_configured": 6400, "quality": "reference",
                   "power_w": 70, "source": "pi_socket128_NOT_identity_verified"}
        event = {"event_id": "sample-event", "event_type": "cycle_started", "cycle_id": "sample-cycle",
                 "occurred_at_ms": now, "started_at_ms": now-3000, "source": reading["source"]}
        status = {"connection": "receiving", "pilot_state": "running", "pilot_state_at_ms": now}
        sent = []

        def send(url, _, payload):
            json.dumps(payload, allow_nan=False)
            sent.append((url, payload))
            return {"accepted": 1} if url.endswith("/api/pilot/sync") else {"inserted": 1, "duplicates": 0}

        with tempfile.TemporaryDirectory() as folder:
            store = Store(folder)
            try:
                destination = route(config,"cloud",device)
                store.commit(device["id"], {}, status, reading, [event], destination)
                uploader = Uploader(config, store, {"GML_INGEST_KEY": "test-only"}, send)
                self.assertEqual(uploader.once(), 1)
                self.assertEqual(len(store.pending("pilot",destination)), 1)
                uploader.sync_pilot()
                diagnostic = sent[-1][1]
                self.assertEqual(diagnostic["status"]["collected_at_ms"], now)
                self.assertGreater(diagnostic["status"]["uploaded_at_ms"], now)
                self.assertEqual(diagnostic["status"]["pending"], 0)
                self.assertEqual(diagnostic["status"]["relay"], "unknown")
                self.assertEqual(diagnostic["events"][0]["cycle_id"], event["cycle_id"])
                self.assertEqual(store.pending("pilot",destination), [])
            finally:
                store.close()

    def test_waveform_shape_and_invalid_frames(self):
        voltage = tuple(round(180*math.sin(math.tau*j/128)) for j in range(128))
        current = tuple(round(24*math.sin(math.tau*j/128)+10) for j in range(128))
        values = waveform(Frame(voltage,current))["values"]
        self.assertEqual(len(values), 12)
        self.assertGreater(values[4], .999)
        self.assertGreater(values[6], .999)
        self.assertTrue(all(math.isfinite(value) for value in values))
        self.assertIsNone(waveform(Frame((1,)*128,current)))
        self.assertIsNone(waveform(Frame(voltage,(32767,)*128)))
