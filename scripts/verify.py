"""Test the plugin with the installed Codex CLI and a temporary Codex home."""

import json
import os
from pathlib import Path
from queue import Empty, Queue
import shutil
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / ".agents/plugins/marketplace.json"
PLUGIN = ROOT / "plugins/cloud-dot"
MARKET = "jamanna-cloud-dot"
PLUGIN_ID = f"cloud-dot@{MARKET}"
SKILL = "cloud-dot:cloud-dot-info"


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def check_runtime(command, options, home, version):
    # Only read plugin and skill metadata. No conversation or model call is needed.
    with subprocess.Popen(
        [*command, "app-server", "--listen", "stdio://"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, **options
    ) as server:
        replies = Queue()

        def read_replies():
            for line in server.stdout:
                replies.put(line)
            replies.put(None)

        reader = Thread(target=read_replies, daemon=True)
        reader.start()

        def request(method, params, request_id=None):
            message = {"jsonrpc": "2.0", "method": method, "params": params}
            if request_id is not None:
                message["id"] = request_id
            server.stdin.write(json.dumps(message) + "\n")
            server.stdin.flush()
            if request_id is None:
                return
            while True:
                try:
                    line = replies.get(timeout=15)
                except Empty as error:
                    raise RuntimeError(f"Codex timed out during {method}") from error
                check(line is not None, f"Codex stopped during {method}")
                reply = json.loads(line)
                if reply.get("id") == request_id:
                    check("error" not in reply, f"Codex rejected {method}")
                    return reply["result"]

        try:
            hello = request("initialize", {
                "clientInfo": {"name": "cloud_dot_check", "version": version}
            }, 1)
            check(Path(hello["codexHome"]).samefile(home), "Unexpected Codex home")
            request("initialized", {})
            plugin = request("plugin/read", {
                "marketplacePath": str(CATALOG), "pluginName": "cloud-dot"
            }, 2)["plugin"]
            summary = plugin["summary"]
            check(summary["id"] == PLUGIN_ID and summary["installed"] and summary["enabled"],
                  "Cloud DOT is not active")
            rows = request("skills/list", {"cwds": [str(home)], "forceReload": True}, 3)["data"]
            check(any(skill.get("pluginId") == PLUGIN_ID and skill["name"] == SKILL
                      and skill["enabled"] for row in rows for skill in row["skills"]),
                  "Codex did not load the Cloud DOT skill")
        finally:
            server.stdin.close()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
            reader.join(timeout=2)


def main():
    executable = shutil.which("codex")
    check(executable, "Install the Codex CLI and ensure codex is on PATH")
    manifest = json.loads((PLUGIN / "plugin.json").read_bytes())
    check(manifest["license"] == "LicenseRef-MITNC-1.0", "Unexpected license identifier")
    license_text = (ROOT / "LICENSE").read_bytes()
    check(license_text.startswith(b"MIT + NO CLAUDE License (MITNC-1.0)")
          and license_text == (PLUGIN / "LICENSE").read_bytes(), "License mismatch")
    command = [executable, "--no-daemon"]
    with TemporaryDirectory(prefix="cloud-dot-check-") as folder:
        home = Path(folder).resolve()
        options = dict(cwd=home, env={**os.environ, "CODEX_HOME": str(home)}, encoding="utf-8")

        def cli(*args):
            return json.loads(subprocess.check_output(
                [*command, "plugin", *args, "--json"], timeout=30, **options
            ))

        added = cli("marketplace", "add", str(ROOT))
        check(added["marketplaceName"] == MARKET, "Unexpected marketplace name")
        result = cli("add", PLUGIN_ID)
        check(result["pluginId"] == PLUGIN_ID and result["version"] == manifest["version"],
              "Installed plugin does not match the local manifest")
        installed = Path(result["installedPath"]).resolve()
        check(installed.is_relative_to(home), "Unexpected plugin install path")
        for path in PLUGIN.rglob("*"):
            if path.is_file():
                check((installed / path.relative_to(PLUGIN)).read_bytes() == path.read_bytes(),
                      f"Installed file differs from source: {path.name}")
        check_runtime(command, options, home, manifest["version"])
        print(f"{PLUGIN_ID} {manifest['version']} OK (installation, license, runtime, skill)")


if __name__ == "__main__":
    main()
