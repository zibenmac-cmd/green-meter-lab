import copy
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from greenpower_gateway.calibrate import run_calibration, solve_calibration
from greenpower_gateway.config import DEFAULT, load
from greenpower_gateway.delivery import Uploader, route
from greenpower_gateway.protocol import Frame, encode_fixture, measure
from greenpower_gateway.service import Processor
from greenpower_gateway.storage import Store
from support import MeterServer, config


class CalibrationAndAcCouplingTests(unittest.TestCase):
    def test_dc_bias_removed_and_weak_negative_clamped(self):
        cal = copy.deepcopy(DEFAULT["devices"][0]["calibration"])
        # Emulate observed YS8000 idle capture: +18 ADC bias on current, -12 ADC bias on voltage, tiny quadrature noise.
        voltage = tuple(round(-12 + 160 * math.sin(math.tau * j / 128)) for j in range(128))
        current = tuple(round(18 - 2 * math.sin(math.tau * j / 128)) for j in range(128))
        result = measure(Frame(voltage, current), cal)
        self.assertEqual(result["power_w"], 0.0)
        self.assertLess(result["current_a"], 0.03)

        # True reversed polarity on a significant active load (> negative_clamp_w) must still raise ValueError.
        reversed_current = tuple(round(18 - 80 * math.sin(math.tau * j / 128)) for j in range(128))
        with self.assertRaises(ValueError):
            measure(Frame(voltage, reversed_current), cal)

    def test_solve_calibration_auto_detects_polarity_and_matches_reference_watts(self):
        cal = copy.deepcopy(DEFAULT["devices"][0]["calibration"])
        # Generate frames with unknown scale, +25 ADC current DC offset, and inverted CT polarity (-1).
        voltage = [round(15 + 165 * math.sin(math.tau * j / 128)) for j in range(128)]
        current = [round(25 - 120 * math.sin(math.tau * j / 128 - 0.25)) for j in range(128)]
        frames = [Frame(tuple(voltage), tuple(current)) for _ in range(30)]

        report = solve_calibration(cal, frames, watts=420.0, volts=222.0)
        self.assertEqual(report["calibration"]["current_sign"], -1)
        self.assertAlmostEqual(report["after"]["voltage_v"], 222.0, places=1)
        self.assertAlmostEqual(report["after"]["power_w"], 420.0, places=1)
        self.assertGreater(report["after"]["power_factor"], 0.9)

    def test_cli_live_tcp_calibration_saves_and_confirms(self):
        with tempfile.TemporaryDirectory() as folder:
            meter = MeterServer(schedule=lambda _: 330.0)
            try:
                cfg = config(folder, meter.server_address[1])
                cfg["devices"][0]["calibration"].update(
                    confirmed=False, sample_rate_verified=False, freshness_verified=False, current_scale=0.008
                )
                cfg_path = Path(folder) / "gateway.json"
                cfg_path.write_text(json.dumps(cfg))

                proc = subprocess.run(
                    [
                        sys.executable, "-m", "greenpower_gateway", "--config", str(cfg_path),
                        "calibrate", "--seconds", "1.4", "--watts", "330", "--volts", "219", "--save", "--confirm",
                    ],
                    capture_output=True, text=True, timeout=15,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                report = json.loads(proc.stdout)
                self.assertTrue(report["saved"])
                self.assertAlmostEqual(report["after"]["power_w"], 330.0, delta=1.0)
                saved_cal = load(cfg_path)["devices"][0]["calibration"]
                self.assertTrue(saved_cal["confirmed"])
                self.assertTrue(saved_cal["freshness_verified"])
            finally:
                meter.close()

    def test_offline_bin_empty_baseline_calibration(self):
        with tempfile.TemporaryDirectory() as folder:
            bin_path = Path(folder) / "idle.bin"
            v = [round(8 + 160 * math.sin(math.tau * j / 128)) for j in range(128)]
            i = [round(18 + (1 if j % 2 == 0 else -1)) for j in range(128)]
            bin_path.write_bytes(encode_fixture(v, i) * 25)
            cfg = config(folder)
            cfg_path = Path(folder) / "gateway.json"
            cfg_path.write_text(json.dumps(cfg))
            report = run_calibration(cfg_path, bin_path=bin_path, empty=True, volts=220.0, save=True)
            self.assertEqual(report["valid_frames"], 25)
            self.assertAlmostEqual(report["observed_dc_offset_adc"]["current"], 18.0, places=2)
            self.assertAlmostEqual(report["after"]["voltage_v"], 220.0, places=1)
            self.assertLess(report["after"]["power_w"], 1.0)


class AdaptiveDownsamplingAndEnergyTests(unittest.TestCase):
    def _run_profile(self, calibrated):
        with tempfile.TemporaryDirectory() as folder:
            cfg = config(folder)
            cfg["cloud"].update(
                enabled=True, base_url="http://127.0.0.1:8080",
                active_upload_seconds=10, idle_upload_seconds=30, power_step_w=15.0,
            )
            cfg["devices"][0]["calibration"].update(
                confirmed=calibrated, sample_rate_verified=calibrated, freshness_verified=calibrated,
            )
            cfg["devices"][0]["washing"].update(
                enabled=calibrated, confirmed=calibrated, baseline_seconds=2, start_seconds=2,
                on_w=40, off_w=10, finish_seconds=60, minimum_cycle_seconds=5, maximum_gap_seconds=5,
            )
            store = Store(folder)
            try:
                processor = Processor(cfg, cfg["devices"][0], store)
                t0 = 1_800_000_000_000
                # 600 seconds schedule: 360s off (0.5 W) -> 120s running (360 W) -> 120s standby (3.0 W)
                powers = [0.5] * 360 + [360.0] * 120 + [3.0] * 120
                expected_kwh = 0.0
                for idx, p in enumerate(powers):
                    if idx > 0:
                        expected_kwh += (powers[idx - 1] + p) * 0.5 * 1.0 / 3_600_000.0
                    current_a = p / 220.0
                    processor.sample(
                        t0 + idx * 1000,
                        {"voltage_v": 220.0, "current_a": current_a, "power_w": p, "power_factor": 0.98},
                        frames=50, seconds=1.0,
                    )
                processor.boundary("gateway_stopped", offline=True)

                # Local SQLite preserves all 600 1-second rows.
                self.assertEqual(store.overview()["readings"], 600)

                destination = route(cfg, "cloud", cfg["devices"][0])
                queued = store.pending("cloud", destination, limit=200)
                # Cloud writes reduced from 600 to <= 36 (>94% write reduction).
                self.assertLessEqual(len(queued), 36)
                self.assertGreaterEqual(len(queued), 20)

                batches = []
                def sender(url, _token, payload):
                    if url.endswith("/api/ingest"):
                        batches.append(payload)
                        return {"inserted": len(payload["readings"]), "duplicates": 0}
                    return {"accepted": True, "event_id": payload.get("event_id", "")}

                uploader = Uploader(cfg, store, {"GML_INGEST_KEY": "demo-token", "GML_N8N_TOKEN": "demo-token"}, sender)
                uploader.once()
                self.assertEqual(len( batches ), 1)
                uploaded = batches[0]["readings"]

                if calibrated:
                    energy_span = uploaded[-1]["energy_kwh"] - uploaded[0]["energy_kwh"]
                    states = {r["state"] for r in uploaded}
                    self.assertIn("off", states)
                    self.assertIn("running", states)
                    self.assertIn("standby", states)
                    self.assertTrue(any(r["state_source"] == "rule" for r in uploaded))
                else:
                    self.assertTrue(all(r["energy_kwh"] is None for r in uploaded))
                    energy_span = uploaded[-1]["estimated_energy_kwh"] - uploaded[0]["estimated_energy_kwh"]

                self.assertAlmostEqual(energy_span, expected_kwh, places=8)

                # Every single underlying 1-second local row must now be marked cloud_acked=1 for clean rotation.
                unacked = store.db.execute("SELECT COUNT(*) FROM readings WHERE cloud_acked=0").fetchone()[0]
                self.assertEqual(unacked, 0)
            finally:
                store.close()

    def test_calibrated_downsampling_and_exact_kwh(self):
        self._run_profile(calibrated=True)

    def test_reference_downsampling_and_estimated_energy_kwh(self):
        self._run_profile(calibrated=False)


if __name__ == "__main__":
    unittest.main()
