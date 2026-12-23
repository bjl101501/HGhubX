"""No real Telegram, GitHub or release assets are needed for these tests."""
import importlib.util
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("telegram_release", Path(__file__).with_name("telegram-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class Delivery(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.assets = Path(temp.name)
        self.me = {"is_bot": True, "username": "HGhubXbot"}
        self.chat = {"id": -123, "type": "supergroup", "title": "HGhubX 交流群"}
        self.calls = []

    def post(self, token, method, payload):
        self.calls.append(method)
        results = {"getMe": self.me, "getChat": self.chat, "sendMessage": {"message_id": 1}}
        return {"ok": True, "result": results[method]}

    def deliver(self, tag="v1.0.0", dry=False):
        argv = ["release", "--tag", tag, "--assets-dir", str(self.assets)]
        if dry:
            argv.append("--dry-run")
        with (
            patch.object(sys, "argv", argv),
            patch.dict(os.environ, TELEGRAM_BOT_TOKEN="fixture", TELEGRAM_CHAT_ID="-123"),
            patch.object(release, "load_release_from_gh", return_value=(tag, "Notes", "")),
            patch.object(release, "tg_post_json", self.post),
            patch.object(release, "tg_upload_batch", return_value={"ok": True}) as upload,
            patch.object(release.time, "sleep"),
        ):
            self.assertEqual(release.main(), 0)
            return upload.call_count

    def test_both_editions(self):
        for tag, name in [("v1.0.0", "HGhubX_arm64.apk"), ("tv-v1.0.0", "HGhubX-TV_arm64.apk")]:
            with self.subTest(tag=tag):
                self.calls.clear()
                (self.assets / name).touch()
                self.assertEqual(self.deliver(tag), 1)
                self.assertEqual(self.calls, ["getMe", "getChat", "sendMessage"])
                (self.assets / name).unlink()

    def test_wrong_sender_or_channel(self):
        (self.assets / "app.apk").touch()
        self.chat["type"] = "channel"
        with self.assertRaisesRegex(RuntimeError, "discussion group"):
            self.deliver()
        self.me["username"] = "another_bot"
        with self.assertRaisesRegex(RuntimeError, "doorkeeper"):
            self.deliver()
        self.assertEqual(self.calls, ["getMe", "getChat", "getMe"])

    def test_checksum_alone_and_dry_run_never_send(self):
        (self.assets / "SHA256SUMS.txt").touch()
        with self.assertRaisesRegex(RuntimeError, "No installable"):
            self.deliver()
        (self.assets / "app.apk").touch()
        self.assertEqual(self.deliver(dry=True), 0)
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
