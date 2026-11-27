"""Frozen destinations, verified acknowledgements and bounded HTTP requests."""
import datetime
import hashlib
import json
import os
import time
import urllib.error
import urllib.request
from . import __version__
from .config import url_check


def iso(milliseconds):
    return datetime.datetime.fromtimestamp(milliseconds/1000, datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def route(config, sink, device):
    s = config[sink]
    if not s["enabled"]:
        return None
    url = s["base_url"] if sink == "cloud" else s["webhook_url"]
    token_env = device.get("cloud_token_env") or s["token_env"] if sink == "cloud" else s["token_env"]
    # Changes of destination/device/credential owner do not reroute queued data.
    return hashlib.sha256(json.dumps([sink, url, device["id"], token_env], separators=(",", ":")).encode()).hexdigest()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def post(url, token, payload):
    url_check(url)
    if not token or any(x in token for x in ("\r", "\n")):
        raise ValueError("missing or invalid endpoint credential")
    content = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode()
    if len(content) > 4_000_000:
        raise ValueError("request too large")
    req = urllib.request.Request(url, data=content, method="POST", headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json",
        "User-Agent": f"GreenPower-Pi/{__version__}"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(req, timeout=12) as response:
        if not 200 <= response.status < 300:
            raise ValueError("receiver did not accept request")
        data = response.read(1_000_001)
        if len(data) > 1_000_000:
            raise ValueError("oversized response")
        return json.loads(data)


def cloud_payload(rows):
    readings = [json.loads(r["payload"]) for r in rows]
    first = readings[0]
    for item in readings:
        if any(item[k] != first[k] for k in ("device_id", "session_id", "profile", "quality", "sample_rate_configured")):
            raise ValueError("mixed upload group")
    output = []
    for r in readings:
        pilot_state = r.get("pilot_state", "unknown")
        known_state = pilot_state in ("running", "standby", "off")
        energy_kwh = r.get("session_energy_kwh")
        row = {"device_id": r["device_id"], "timestamp": iso(r["timestamp_ms"]),
               "session_id": r["session_id"], "quality": r["quality"],
               "energy_kwh": round(energy_kwh, 9) if r["quality"] == "calibrated" and energy_kwh is not None else None,
               "appliance_id": r.get("appliance_id"),
               "state": pilot_state if known_state else "unknown",
               "state_source": "rule" if known_state else "unknown",
               "voltage_v": round(r["voltage_v"], 2) if r.get("voltage_v") is not None else None,
               "current_a": round(r["current_a"], 4) if r.get("current_a") is not None else None,
               "power_factor": round(r["power_factor"], 4) if r.get("power_factor") is not None else None,
               "source": r["source"]}
        if r["quality"] == "reference" and energy_kwh is not None:
            row["estimated_energy_kwh"] = round(energy_kwh, 9)
        row["power_w" if r["quality"] == "calibrated" else "estimated_power_w"] = round(r["power_w"], 3)
        output.append(row)
    return {"device_id": first["device_id"], "profile": first["profile"],
            "sample_rate_configured": first["sample_rate_configured"], "readings": output,
            "windows": [{**r["waveform"], "time": iso(r["timestamp_ms"]), "frames": r["frames"]}
                        for r in readings if r.get("waveform")]}


class Uploader:
    def __init__(self, config, store, env=None, sender=post):
        self.config, self.store = config, store
        self.env = os.environ if env is None else env
        self.sender = sender
        self.next_pilot_report = {}

    def sync_pilot(self, stopped=lambda: False):
        cloud = self.config["cloud"]
        if not cloud["enabled"] or self.config["mode"] != "real":
            return
        for device in self.config["devices"]:
            if stopped():
                return
            key = route(self.config, "cloud", device)
            if time.monotonic() < self.next_pilot_report.get(key, 0):
                continue
            self.next_pilot_report[key] = time.monotonic()+15
            rows = self.store.pending("pilot", key, limit=30)
            status, reading, pending, uploaded = self.store.pilot_snapshot(device["id"], key)
            # Receiving and relay power are independent. This meter has no verified relay readback.
            report = {"device_id": device["id"], "reported_at_ms": int(time.time()*1000),
                      "status": {"connection": status.get("connection", "not_connected"),
                                 "state": status.get("pilot_state", "unknown"),
                                 "state_at_ms": status.get("pilot_state_at_ms"),
                                 "collected_at_ms": reading, "uploaded_at_ms": uploaded, "pending": pending,
                                 "mode": self.config["network"]["mode"], "relay": "unknown"},
                      "events": [json.loads(row["payload"]) for row in rows]}
            try:
                token = self.env.get(device.get("cloud_token_env") or cloud["token_env"], "")
                response = self.sender(cloud["base_url"].rstrip("/")+"/api/pilot/sync", token, report)
                if not isinstance(response, dict) or type(response.get("accepted")) is not int or response["accepted"] != len(rows):
                    raise ValueError("Cloudflare did not acknowledge the wash events")
                self.store.ack(rows)
            except urllib.error.HTTPError as error:
                self.store.retry(rows, "http_"+str(error.code))
            except Exception as error:
                self.store.retry(rows, type(error).__name__)

    def once(self, stopped=lambda: False):
        sent = 0
        for device in self.config["devices"]:
            for sink in ("cloud", "n8n"):
                if stopped():
                    return sent
                key = route(self.config, sink, device)
                if key is None:
                    continue
                rows = self.store.pending(sink, key, limit=120 if sink == "cloud" else 1)
                if not rows:
                    continue
                try:
                    s = self.config[sink]
                    token_env = (device.get("cloud_token_env") or s["token_env"]) if sink == "cloud" else s["token_env"]
                    if sink == "cloud":
                        first = json.loads(rows[0]["payload"])
                        group = []
                        for row in rows:
                            data = json.loads(row["payload"])
                            if any(data[k] != first[k] for k in ("device_id", "session_id", "profile", "quality", "sample_rate_configured")):
                                break
                            group.append(row)
                        rows = group
                        payload = cloud_payload(rows)
                        response = self.sender(s["base_url"].rstrip("/")+"/api/ingest", self.env.get(token_env, ""), payload)
                        if (not isinstance(response, dict) or
                            any(type(response.get(k)) is not int or response[k] < 0 for k in ("inserted", "duplicates")) or
                            response["inserted"]+response["duplicates"] != len(rows)):
                            raise ValueError("Cloudflare acknowledgement did not cover this batch")
                    else:
                        event = json.loads(rows[0]["payload"])
                        age = (time.time()*1000-event["occurred_at_ms"])/1000
                        payload = {**event, "delivery": "live" if 0 <= age <= s["max_event_age_seconds"] else "history",
                                   "live_alert_eligible": 0 <= age <= s["max_event_age_seconds"] and not event["source"].startswith("simulation"),
                                   "delivered_at": iso(int(time.time()*1000))}
                        response = self.sender(s["webhook_url"], self.env.get(token_env, ""), payload)
                        if not isinstance(response, dict) or response.get("accepted") is not True or response.get("event_id") != event["event_id"]:
                            raise ValueError("n8n must acknowledge the exact event after durable acceptance")
                    self.store.ack(rows)
                    sent += len(rows)
                except urllib.error.HTTPError as error:
                    self.store.retry(rows, "http_"+str(error.code))
                except Exception as error:
                    # Never log endpoint URLs, response text or credential values.
                    self.store.retry(rows, type(error).__name__)
        return sent
