"""Persistent, conservative cycle heuristics. Never claims door state or completion."""
import copy
import uuid


class WashTracker:
    def __init__(self, config, saved=None):
        self.config = config
        self.data = copy.deepcopy(saved) if saved else {
            "state": "unknown", "last_time": None, "last_power": None,
            "baseline_since": None, "ready": False, "long_baseline": False,
            "candidate": None, "cycle": None, "low_since": None,
            "low_energy": None, "low_observed": None,
        }

    def event(self, kind, timestamp, **fields):
        return {"event_id": str(uuid.uuid4()), "event_type": kind,
                "occurred_at_ms": timestamp, "inferred": True, **fields}

    def interrupt(self, timestamp, reason):
        s = self.data
        events = []
        if s["cycle"]:
            c = s["cycle"]
            events.append(self.event("cycle_interrupted", timestamp, cycle_id=c["id"],
                                     started_at_ms=c["start"], observed_energy_kwh=c["kwh"],
                                     observed_seconds=c["observed"], reason=reason))
        had_activity = bool(s["cycle"] or s["candidate"] or s["state"] == "activity_untracked")
        s.update(state="unknown", last_time=None, last_power=None, ready=False,
                 baseline_since=None, candidate=None, cycle=None, low_since=None,
                 low_energy=None, low_observed=None,
                 long_baseline=s.get("long_baseline", False) or had_activity)
        return events

    def update(self, timestamp, power, eligible):
        if not eligible:
            return self.interrupt(timestamp, "unverified_or_invalid_measurement")
        s, cfg, events = self.data, self.config, []
        last = s["last_time"]
        if last is not None and timestamp <= last:
            return []
        dt = (timestamp-last)/1000 if last is not None else 0
        if dt > cfg["maximum_gap_seconds"]:
            events += self.interrupt(timestamp, "measurement_gap")
            last, dt = None, 0
        increment = ((s["last_power"]+power)/2)*dt/3_600_000 if last is not None else 0
        s["last_time"], s["last_power"] = timestamp, power
        if s["cycle"]:
            c = s["cycle"]
            c["kwh"] += increment
            c["observed"] += dt
            s["state"] = "cycle_in_progress"
            if power <= cfg["off_w"]:
                if s["low_since"] is None:
                    s["low_since"], s["low_energy"], s["low_observed"] = timestamp, c["kwh"], c["observed"]
                if ((timestamp-s["low_since"])/1000 >= cfg["finish_seconds"] and
                        (s["low_since"]-c["start"])/1000 >= cfg["minimum_cycle_seconds"]):
                    events.append(self.event("cycle_suspected_finished", timestamp,
                        cycle_id=c["id"], started_at_ms=c["start"], ended_at_ms=s["low_since"],
                        duration_seconds=(s["low_since"]-c["start"])/1000,
                        observed_energy_kwh=s["low_energy"], observed_seconds=s["low_observed"],
                        note="Power-derived suspicion only; pause, error and uncollected laundry remain possible."))
                    s.update(cycle=None, state="suspected_finished", ready=True,
                             candidate=None, low_since=None, baseline_since=None, long_baseline=False)
            else:
                # A mid-cycle pause has ended. Keep the same cycle ID and energy.
                s["low_since"] = None
            return events
        if power <= cfg["off_w"]:
            s["candidate"] = None
            if s["baseline_since"] is None:
                s["baseline_since"] = timestamp
            wait = max(cfg["baseline_seconds"], cfg["finish_seconds"]) if s["long_baseline"] else cfg["baseline_seconds"]
            if s["ready"] or (timestamp-s["baseline_since"])/1000 >= wait:
                s["ready"], s["long_baseline"] = True, False
                if s["state"] != "suspected_finished":
                    s["state"] = "standby"
            else:
                s["state"] = "establishing_baseline"
        elif power >= cfg["on_w"]:
            s["baseline_since"] = None
            if not s["ready"]:
                s.update(state="activity_untracked", long_baseline=True)
                return events
            if s["candidate"] is None:
                s["candidate"] = {"start": timestamp, "kwh": 0.0, "observed": 0.0}
            else:
                s["candidate"]["kwh"] += increment
                s["candidate"]["observed"] += dt
            s["state"] = "starting"
            if (timestamp-s["candidate"]["start"])/1000 >= cfg["start_seconds"]:
                c = {"id": str(uuid.uuid4()), **s["candidate"]}
                s.update(cycle=c, candidate=None, state="cycle_in_progress", low_since=None)
                events.append(self.event("cycle_started", timestamp, cycle_id=c["id"], started_at_ms=c["start"]))
        else:
            s["candidate"], s["baseline_since"] = None, None
            s["state"] = "standby" if s["ready"] else "unknown"
        return events
