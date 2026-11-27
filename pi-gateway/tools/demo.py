#!/usr/bin/env python3
"""Synthetic loopback demo. Never contacts real sockets, websites or model APIs."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT/"tests")]
from support import MeterServer, Receiver, config
from greenpower_gateway.storage import Store


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=50)
    parser.add_argument("--output", type=Path, help="optional result JSON, contains only synthetic summaries")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="gp-pi-demo-") as directory:
        first = MeterServer(schedule=lambda t: 5 if t < 3 or 8 <= t < 10 or t >= 14 else 200)
        second = MeterServer(schedule=lambda t: 5)
        receiver = Receiver(directory)
        c = config(directory, first.server_address[1])
        from copy import deepcopy
        d2 = deepcopy(c["devices"][0])
        d2.update(id="demo-washer-02", name="模拟洗衣机02", port=second.server_address[1])
        c["devices"].append(d2)
        c["cloud"].update(enabled=True, base_url=receiver.url)
        c["n8n"].update(enabled=True, webhook_url=receiver.url+"/events")
        config_path = Path(directory)/"simulation.json"
        config_path.write_text(json.dumps(c))
        env = {**os.environ, "GML_INGEST_KEY": "demo-token", "GML_N8N_TOKEN": "demo-token"}
        try:
            result = subprocess.run([sys.executable, "-m", "greenpower_gateway", "--config", str(config_path),
                                     "run", "--seconds", str(args.seconds)], cwd=ROOT, env=env, timeout=args.seconds+30)
            if result.returncode:
                raise SystemExit(result.returncode)
            store = Store(directory)
            try:
                events = store.export("events")
                report = {"source": "simulation_NOT_hardware", "production_uploads": 0,
                          "duration_seconds": args.seconds, "overview": store.overview(),
                          "events": events, "mock_receiver_requests": len(receiver.accepted),
                          "device_command_bytes": [len(first.received_commands), len(second.received_commands)],
                          "note": "Synthetic data only. No calibration or Raspberry Pi hardware claim."}
            finally:
                store.close()
            print(json.dumps(report, ensure_ascii=False, indent=2))
            if args.output:
                args.output.parent.mkdir(parents=True, exist_ok=True)
                with args.output.open("x", encoding="utf-8") as target:
                    target.write(json.dumps(report, ensure_ascii=False, indent=2)+"\n")
        finally:
            first.close()
            second.close()
            receiver.close()


if __name__ == "__main__":
    main()
