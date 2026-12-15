"""Exercise release-note generation and draft handoff without publishing."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import runpy

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
prepare = runpy.run_path(str(SCRIPTS / "prepare-macos-release.py"))


class PublicDownloadTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.sha = "a" * 40
        self.tag = "v0.1.0"
        self.notes = self.folder / "instructions.md"

    def package(self, target="aarch64-apple-darwin"):
        archive = self.folder / f"aubridge-0.1.0-{target}-distribution.zip"
        archive.write_bytes(b"synthetic release test bytes")
        checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
        (self.folder / "SHA256SUMS").write_text(f"{checksum}  {archive.name}\n")
        receipt = dict(version="0.1.0", target=target, git_revision=self.sha, schema=2,
                       profile="release", mode="distribution", signing="developer-id-notarized",
                       team_id="SYNTHETIC1", verification=dict(team_id="SYNTHETIC1", developer_id=True,
                       hardened_runtime=True, stapled_ticket=True, gatekeeper=True),
                       archive=dict(name=archive.name, size=archive.stat().st_size, sha256=checksum))
        (self.folder / "receipt.json").write_text(json.dumps(receipt))
        return archive, receipt

    def prepare(self, draft=False):
        with patch.object(sys, "argv", ["prepare", str(self.folder), "--tag", self.tag,
                          "--revision", self.sha, "--repo", "example/aubridge", "--notes",
                          str(self.notes)] + (["--create-draft"] if draft else [])):
            prepare["main"]()

    def test_matching_public_link_and_instructions_for_each_chip(self):
        for target, label in prepare["CHIPS"].items():
            with self.subTest(target=target):
                archive, _ = self.package(target)
                self.prepare()
                notes = self.notes.read_text()
                self.assertIn(f"[下载适用于 {label} Mac 的 Aubridge]", notes)
                self.assertIn(f"https://github.com/example/aubridge/releases/download/{self.tag}/{archive.name}", notes)
                self.assertIn("应用程序", notes)

    def test_mismatched_packages_do_not_get_download_links(self):
        for field, value in [("mode", "development"), ("version", "0.2.0"), ("git_revision", "b"*40),
                             ("team_id", "OTHER"), ("target", "other")]:
            with self.subTest(field=field):
                _, receipt = self.package()
                receipt[field] = value
                (self.folder / "receipt.json").write_text(json.dumps(receipt))
                with self.assertRaises(ValueError):
                    self.prepare()
        archive, _ = self.package()
        archive.write_bytes(b"x" * archive.stat().st_size)
        with self.assertRaisesRegex(ValueError, "checksum"):
            self.prepare()
        self.assertFalse(self.notes.exists())

    def test_tag_movement_refuses_handoff_and_valid_tag_only_prepares_draft(self):
        archive, _ = self.package()
        with patch.object(subprocess, "check_output", return_value="c"*40), patch.object(subprocess, "run") as write:
            with self.assertRaisesRegex(ValueError, "tag"):
                self.prepare(draft=True)
            write.assert_not_called()
        with patch.object(subprocess, "check_output", return_value=self.sha), patch.object(subprocess, "run") as write:
            self.prepare(draft=True)
            args = write.call_args.args[0]
            self.assertEqual(args[:4], ["gh", "release", "create", self.tag])
            for required in ["--draft", "--verify-tag", str(archive), str(self.folder/"SHA256SUMS"),
                             str(self.folder/"receipt.json"), str(self.notes)]:
                self.assertIn(required, args)
