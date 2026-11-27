from pathlib import Path
import copy
import json
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from greenpower_gateway import network, panel
from greenpower_gateway.config import DEFAULT, load


class BootPolicyTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.root = Path(home.name)
        self.path = self.root/"gateway.json"
        config = copy.deepcopy(DEFAULT)
        config["network"].update(boot_policy="display", mode="socket-wifi",
                                 socket_profile=str(uuid4()), hotspot_profile=str(uuid4()))
        self.path.write_text(json.dumps(config))
        self.config = config

    def test_only_connected_hdmi_selects_hotspot(self):
        first = self.root/"card0-HDMI-A-1"
        first.mkdir()
        (first/"status").write_text("disconnected\n")
        self.assertFalse(network.display_connected(self.root))
        second = self.root/"card1-HDMI-A-2"
        second.mkdir()
        (second/"status").write_text("connected\n")
        self.assertTrue(network.display_connected(self.root))

    def test_headless_selects_plan_2_and_hdmi_selects_plan_1(self):
        for screen, mode in ((False, "socket-wifi"), (True, "pi-hotspot")):
            with patch.object(network, "plan_switch"), patch.object(network, "set_autoconnect") as auto, \
                 patch.object(network, "active_profile", return_value=""), patch.object(network, "activate") as use, \
                 patch.object(network, "verify_routes", return_value=True):
                self.assertEqual(network.select_at_boot(self.path, lambda: screen, lambda _: None),
                                 (mode, "uplink-route-ready"))
                settings = load(self.path)["network"]
                self.assertEqual(settings["mode"], mode)
                use.assert_called_once_with(network.profile_id(settings, mode), "wlan1")
                auto.assert_any_call(network.profile_id(settings, mode), True)
                auto.assert_any_call(network.profile_id(settings, network.alternate_mode(mode)), False)

    def test_no_usb_adapter_keeps_selection_ready_for_later_insertion(self):
        with patch.object(network, "plan_switch", side_effect=ValueError("找不到设备侧网卡")), \
             patch.object(network, "set_autoconnect"), patch.object(network, "activate") as activate:
            self.assertEqual(network.select_at_boot(self.path, lambda: False, lambda _: None),
                             ("socket-wifi", "waiting-for-wifi-adapter"))
            self.assertEqual(load(self.path)["network"]["mode"], "socket-wifi")
            activate.assert_not_called()

    def test_offline_can_save_derived_network_seed_without_daemon(self):
        root = self.root/"network-manager"
        root.mkdir()
        initial = copy.deepcopy(DEFAULT)
        with patch.object(network, "KEYFILE_DIRECTORY", root), patch.object(network, "command") as command:
            network.save_profiles(self.path, initial, ("MeterAP", "c"*64), ("PiAP", "test-pass"), offline=True)
            command.assert_not_called()
        self.assertEqual(len(list(root.glob("*.nmconnection"))), 2)
        socket_profile = next(root.glob("greenpower-socket-*.nmconnection"))
        self.assertIn("psk="+"c"*64, socket_profile.read_text())
        self.assertEqual(socket_profile.stat().st_mode & 0o777, 0o600)


class GuidedSwitchTests(unittest.TestCase):
    config = DEFAULT
    device = DEFAULT["devices"][0]

    def test_prepare_pi_hotspot_commands_are_serialized_and_leave_out_power(self):
        requests = []
        def respond(_, request):
            requests.append(request)
            return {"ok": True}
        with patch.object(panel, "send_control", side_effect=respond), \
             patch.object(panel, "saved_hotspot", return_value=("GreenPower-Pi", "valid-pass")), \
             patch("builtins.print") as output:
            panel.prepare_meter(self.config, self.device, "pi-hotspot")
            self.assertNotIn("valid-pass", str(output.call_args_list))
        self.assertEqual([r["action"] for r in requests], ["stop-data"]+["set-network"]*4)
        self.assertEqual([(r["field"], r["value"]) for r in requests[1:]],
                         [("char", "1"), ("mode", "1"), ("conn", "GreenPower-Pi"), ("pwd", "valid-pass")])

    def test_meter_disconnect_stops_remaining_settings(self):
        with patch.object(panel, "send_control", side_effect=iter([
            {"ok": True}, {"ok": True}, {"ok": True, "peer_closed": True},
        ])) as wire, patch.object(panel, "saved_hotspot", return_value=("PiAP", "valid-pass")), \
             patch("builtins.print"):
            with self.assertRaisesRegex(RuntimeError, "mode"):
                panel.prepare_meter(self.config, self.device, "pi-hotspot")
        self.assertEqual(wire.call_count, 3)

    def test_return_to_socket_mode_keeps_tcp_server_role(self):
        with patch.object(panel, "send_control", return_value={"ok": True}) as wire, patch("builtins.print"):
            panel.prepare_meter(self.config, self.device, "socket-wifi")
        commands = [c.args[1] for c in wire.call_args_list]
        self.assertEqual([(r["field"], r["value"]) for r in commands[1:]], [("char", "1"), ("mode", "0")])

    def test_displayed_plan_numbers_match_the_requested_order(self):
        self.assertEqual(panel.PANEL_MODES, {"1": "pi-hotspot", "2": "socket-wifi"})
