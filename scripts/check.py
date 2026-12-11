#!/usr/bin/env python3
"""The same local/CI gate, using lockfiles and without provider calls."""

import os
from pathlib import Path
import shutil
import subprocess
import sys


def main():
    root = Path(__file__).resolve().parent.parent
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if not npm:
        raise RuntimeError("npm is required")
    commands = [[sys.executable, "-m", "unittest", "discover", "-s", "scripts/tests", "-v"],
                [npm, "--prefix", "crates/smoke/web", "ci"],
                [npm, "--prefix", "crates/smoke/web", "run", "build"],
                ["cargo", "fmt", "--all", "--", "--check"],
                ["cargo", "clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"],
                ["cargo", "test", "--locked", "--workspace", "--all-targets", "--no-fail-fast"]]
    for command in commands:
        print("+ " + " ".join(command), flush=True)
        prefix = ["rtk", "proxy"] if shutil.which("rtk") else []
        env = os.environ.copy()
        if command[:2] == ["cargo", "test"]:
            # Rust integration tests bind their HTTP fixtures to loopback. Preserve
            # the developer's other proxy exclusions, including lowercase entries.
            exclusions = [host.strip() for key in ("NO_PROXY", "no_proxy")
                          for host in env.get(key, "").split(",") if host.strip()]
            bypass = ",".join(dict.fromkeys([*exclusions, "localhost", "127.0.0.1", "::1"]))
            env.update(NO_PROXY=bypass, no_proxy=bypass)
        subprocess.run(prefix + command, cwd=root, check=True, env=env)


if __name__ == "__main__":
    main()
