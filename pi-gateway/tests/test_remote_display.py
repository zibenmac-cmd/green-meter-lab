from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4
import copy
import json
import stat
import unittest

from greenpower_gateway.config import DEFAULT, load, validate
from greenpower_gateway import remote_display as remote


class RemoteDisplayTests(unittest.TestCase):
    def setUp(self):
        sandbox = TemporaryDirectory()
        self.addCleanup(sandbox.cleanup)
        root = Path(sandbox.name)
        self.config_path = root/"gateway.json"
        self.session = root/"run"/"session"
        self.config = copy.deepcopy(DEFAULT)
        self.config["network"].update(boot_policy="display", mode="socket-wifi",
                                      socket_profile=str(uuid4()), hotspot_profile=str(uuid4()))
        self.config_path.write_text(json.dumps(self.config))
        self.peer = [{"username": "pi", "address": "100.100.1.25"}]

    def test_known_vpn_accepts_login(self):
        with patch.object(remote, "route_interface", return_value="tailscale0"):
            self.assertEqual(remote.matched_vpn(self.peer, ["tailscale0", "wg0"]), "tailscale0")

    def test_does_not_count_bare_vpn_or_login_from_campus(self):
        with patch.object(remote, "route_interface", return_value="wlan0"):
            self.assertIsNone(remote.matched_vpn(self.peer, ["tailscale0"]))
        with patch.object(remote, "route_interface") as route:
            self.assertIsNone(remote.matched_vpn([{"address": "100.100.1.25"}, {"username": "pi", "address": "127.0.0.1"}], ["tailscale0"]))
            route.assert_not_called()

    def test_peer_parser_supports_v4_mapped_v6_and_rejects_bad_values(self):
        self.assertEqual(str(remote.peer_ip("::ffff:100.100.1.25")), "100.100.1.25")
        self.assertEqual(str(remote.peer_ip("100.100.1.25:54321")), "100.100.1.25")
        self.assertEqual(str(remote.peer_ip("[fd7a:115c:a1e0::abcd]:54321")), "fd7a:115c:a1e0::abcd")
        self.assertIsNone(remote.peer_ip("not an address"))
        self.assertIsNone(remote.peer_ip("0.0.0.0"))

    def test_wayvnc_cli_client_list_json(self):
        with patch.object(remote, "socket_candidates", return_value=[SimpleNamespace(lstat=lambda: SimpleNamespace(st_mode=stat.S_IFSOCK, st_uid=0))]), \
             patch.object(remote.subprocess, "run", return_value=SimpleNamespace(stdout=json.dumps(self.peer))):
            self.assertEqual(remote.client_list(""), self.peer)

    def test_new_screen_triggers_once_and_does_not_revert_on_disconnect(self):
        with patch.object(remote, "client_list", side_effect=[self.peer, self.peer, [], self.peer]), \
             patch.object(remote, "route_interface", return_value="tailscale0"), \
             patch.object(remote, "service_active", return_value=True), \
             patch.object(remote, "switch") as switch:
            first = remote.evaluate(self.config_path, apply=True, state=self.session)
            self.assertEqual(first["mode"], "pi-hotspot")
            self.assertEqual(switch.call_count, 1)
            remote.evaluate(self.config_path, apply=True, state=self.session)
            remote.evaluate(self.config_path, apply=True, state=self.session)
            self.assertEqual(switch.call_count, 1)
            remote.evaluate(self.config_path, apply=True, state=self.session)
            self.assertEqual(switch.call_count, 2)
            switch.assert_called_with(self.config_path, "pi-hotspot")

    def test_read_only_and_disabled_settings_never_switch(self):
        with patch.object(remote, "client_list", return_value=self.peer), \
             patch.object(remote, "route_interface", return_value="tailscale0"), \
             patch.object(remote, "switch") as switch:
            self.assertEqual(remote.evaluate(self.config_path, state=self.session)["mode"], "socket-wifi")
            self.config["network"]["remote_display"]["enabled"] = False
            self.config_path.write_text(json.dumps(self.config))
            remote.evaluate(self.config_path, apply=True, state=self.session)
            switch.assert_not_called()
            self.assertFalse(self.session.exists())

    def test_failure_latches_and_keeps_previous_mode(self):
        with patch.object(remote, "client_list", return_value=self.peer), \
             patch.object(remote, "route_interface", return_value="wg0"), \
             patch.object(remote, "service_active", return_value=True), \
             patch.object(remote, "switch", side_effect=RuntimeError("USB 网卡不可用")) as switch:
            first = remote.evaluate(self.config_path, apply=True, state=self.session)
            self.assertIn("切换失败", first["status"])
            remote.evaluate(self.config_path, apply=True, state=self.session)
            self.assertEqual(switch.call_count, 1)
            self.assertEqual(load(self.config_path)["network"]["mode"], "socket-wifi")

    def test_vpn_cannot_reuse_meter_or_uplink_interface(self):
        self.config["network"]["remote_display"]["interfaces"] = ["wlan1"]
        with self.assertRaises(ValueError):
            validate(self.config)
