import copy
import json
from pathlib import Path
import socket
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4

from greenpower_gateway import network
from greenpower_gateway.config import DEFAULT, device_target, load, validate
from greenpower_gateway.protocol import network_reply, network_setting
from greenpower_gateway.service import DeviceWorker, command_bytes
from greenpower_gateway.storage import Store
from support import config


class NetworkTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name)/"gateway.json"
        self.conf = copy.deepcopy(DEFAULT)
        self.cfg = self.conf["network"]
        self.cfg.update(mode="socket-wifi", socket_profile=str(uuid4()), hotspot_profile=str(uuid4()))
        self.path.write_text(json.dumps(self.conf))

    def test_legacy_profile_and_ap_endpoint_selection(self):
        self.path.write_text('{"devices":[{"id":"old-01","host":"192.168.1.2"}]}')
        older = load(self.path)
        self.assertEqual(older["network"]["mode"], "manual")
        self.assertEqual(older["devices"][0]["id"], "old-01")
        device = self.conf["devices"][0]
        device.update(hotspot_host="10.42.67.12", hotspot_port=8267)
        self.cfg["mode"] = "pi-hotspot"
        validate(self.conf)
        target = device_target(device, self.cfg)
        self.assertEqual((target["host"], target["port"], target["source_ip"]), ("10.42.67.12", 8267, "10.42.67.1"))
        self.assertEqual((device["host"], device["port"]), ("192.168.1.2", 8266))

    def test_ap_can_start_before_socket_has_ip(self):
        self.cfg["mode"] = "pi-hotspot"
        validate(self.conf)
        with patch.object(network, "interface_addresses", return_value=["10.42.67.1"]), \
             patch.object(network, "ip_json", return_value=[{"dev": "wlan0"}]), \
             patch.object(network, "routed_source") as route:
            self.assertTrue(network.verify_routes(self.conf))
            route.assert_not_called()
        self.conf["devices"][0]["hotspot_host"] = "10.42.67.1"
        with self.assertRaises(ValueError):
            validate(self.conf)

    def test_keyfile_is_private_wpa2_with_isolated_default_route(self):
        ap = network.keyfile(self.cfg["hotspot_profile"], "pi-hotspot", self.cfg, "GreenPower;Pi", "wifi pass")
        station = network.keyfile(self.cfg["socket_profile"], "socket-wifi", self.cfg, "Wifi_Socket_1", "")
        self.assertIn("mode=ap\nband=bg", ap)
        self.assertIn("method=shared\naddress1=10.42.67.1/24", ap)
        self.assertIn("psk=wifi\\spass", ap)
        self.assertIn("mode=infrastructure", station)
        self.assertNotIn("psk=", station)
        for profile in (ap, station):
            self.assertIn("never-default=true", profile)
            self.assertIn("ignore-auto-dns=true", profile)
            self.assertIn("autoconnect=false", profile)
        with self.assertRaises(ValueError):
            network.keyfile(self.cfg["hotspot_profile"], "pi-hotspot", self.cfg, "ap", "bad")

    def test_no_route_on_wrong_interface_or_via_gateway(self):
        for route in [{"dev": "wlan0", "prefsrc": "10.42.67.1"},
                      {"dev": "wlan1", "gateway": "10.42.67.1", "prefsrc": "10.42.67.9"}]:
            with patch.object(network, "ip_json", return_value=[route]):
                with self.assertRaises(RuntimeError):
                    network.routed_source("10.42.67.12", "wlan1")

    def emulate_switch(self, failed=False, lost_uplink=False):
        calls = []
        previous = self.cfg["socket_profile"]
        target = self.cfg["hotspot_profile"]

        def run(*args, **kwargs):
            calls.append(args)
            return SimpleNamespace(returncode=0, stdout="")

        def activate(identifier, interface):
            calls.append(("activate", identifier, interface))

        with patch.object(network, "command", side_effect=run), \
             patch.object(network, "ip_json", side_effect=lambda *a: [{"dev": "wlan0"}] if a[-1] == "default" else []), \
             patch.object(network, "inspect_interfaces"), \
             patch.object(network, "active_profile", return_value=previous), \
             patch.object(network, "activate", side_effect=activate), \
             patch.object(network, "service_active", return_value=True), \
             patch.object(network, "verify_routes", side_effect=RuntimeError("bad route") if failed else None,
                          return_value=not lost_uplink):
            if failed or lost_uplink:
                with self.assertRaisesRegex(RuntimeError, "恢复"):
                    network.switch(self.path, "pi-hotspot")
                self.assertIn(("activate", previous, "wlan1"), calls)
            else:
                self.assertTrue(network.switch(self.path, "pi-hotspot"))
                self.assertIn(("activate", target, "wlan1"), calls)
            self.assertEqual(calls[0], ("systemctl", "stop", network.SYSTEMD_UNIT))
            self.assertEqual(calls[-1], ("systemctl", "start", network.SYSTEMD_UNIT))

    def test_switch_preserves_device_id_and_enables_target(self):
        self.emulate_switch()
        new = load(self.path)
        self.assertEqual(new["network"]["mode"], "pi-hotspot")
        self.assertEqual(new["devices"], self.conf["devices"])
        self.assertEqual(new["cloud"], self.conf["cloud"])

    def test_rolls_back_if_new_route_is_invalid(self):
        self.emulate_switch(failed=True)
        self.assertEqual(load(self.path), self.conf)

    def test_rolls_back_if_existing_uplink_is_lost(self):
        self.emulate_switch(lost_uplink=True)
        self.assertEqual(load(self.path), self.conf)


class CommandTests(unittest.TestCase):
    def test_manual_commands_on_existing_connection(self):
        with tempfile.TemporaryDirectory() as directory:
            cfg = config(directory)
            device = cfg["devices"][0]
            device["power_control_enabled"] = True
            store = Store(directory)
            self.addCleanup(store.close)
            worker = DeviceWorker(cfg, device, store, threading.Event())
            self.assertFalse(worker.control({"action": "start-data"})["ok"])
            self.assertFalse(worker.control({"action": "power-on", "confirm_device": "wrong"})["ok"])
            worker.connected = True
            sender, peer = socket.socketpair()
            with sender, peer:
                peer.settimeout(0.5)
                sender.settimeout(0.05)
                for action, sent in (("stop-data", b"$"), ("query-config", b"ifconfig"),
                                     ("query-mode", b"mode:?"), ("set-network", b"char:1"),
                                     ("start-data", b"#"), ("power-on", "！".encode()), ("power-off", "“".encode())):
                    result = {}
                    if action == "query-config":
                        peer.sendall(b"synthetic reply")
                    if action == "query-mode":
                        peer.sendall(b"mode:1\npwd:test-secret\n")
                    if action == "set-network":
                        peer.sendall(b"ok\n")
                    thread = threading.Thread(target=lambda: result.update(worker.control({
                        "action": action, "confirm_device": device["id"], "field": "char", "value": "1"})))
                    thread.start()
                    deadline = time.monotonic()+1
                    while worker.commands.empty() and time.monotonic() < deadline:
                        time.sleep(0.001)
                    worker._commands(sender)
                    thread.join(1)
                    self.assertEqual(peer.recv(64), sent)
                    self.assertTrue(result["ok"])
                    self.assertFalse(result["execution_verified"])
                    if action == "query-config":
                        self.assertEqual(result["reply_bytes"], 15)
                        self.assertNotIn("synthetic reply", json.dumps(result))
                    if action == "query-mode":
                        self.assertEqual(result["reported"], {"mode": 1})
                        self.assertNotIn("test-secret", json.dumps(result))
                worker._disconnected()
                self.assertFalse(worker.control({"action": "power-on", "confirm_device": device["id"]})["ok"])
                device["relay_encoding"] = "single_byte"
                self.assertEqual(command_bytes(device, "power-on"), b"!")
                self.assertEqual(command_bytes(device, "power-off"), b'"')

    def test_documented_ys8000_roles_and_settings(self):
        cases = (("mode", "1", b"mode:1"), ("mode", "0", b"mode:0"), ("char", "1", b"char:1"),
                 ("conn", "GreenPower-Pi", b"conn:GreenPower-Pi"), ("pwd", "test-pass", b"pwd:test-pass"),
                 ("port", "8266", b"port:8266"), ("ip", "10.42.67.12", b"ip:10.42.67.12"),
                 ("gate", "10.42.67.1", b"gate:10.42.67.1"), ("mask", "255.255.255.0", b"mask:255.255.255.0"))
        for field, value, packet in cases:
            self.assertEqual(network_setting(field, value), packet)
        for field, value in (("mode", "2"), ("char", "0"), ("pwd", "fake-pass\n#"), ("sport", "8266"),
                             ("mask", "255.255.192.1"), ("port", "99999")):
            with self.assertRaises(ValueError):
                network_setting(field, value)
        self.assertEqual(network_reply(b"mode:1\r\nchar=1\r\npwd:test-pass"), {"mode": 1, "char": 1})
