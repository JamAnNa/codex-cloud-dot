"""Install the plugin, check its discovery, then call it through a real Codex thread."""

import argparse
from contextlib import ExitStack
from datetime import datetime, timezone
import subprocess
from time import monotonic, sleep

from fixture import (CATALOG, MANIFEST, PLUGIN, PLUGIN_ID, ROOT, SKILL, VERSION,
                     app_server, check, host_running, install, wait_host)


def check_runtime(client):
    plugin = client.request("plugin/read", marketplacePath=str(CATALOG),
                            pluginName="cloud-dot")["plugin"]
    summary = plugin["summary"]
    check(summary["id"] == PLUGIN_ID and summary["installed"] and summary["enabled"],
          "Cloud DOT is not active")
    check("cloud_dot" in plugin["mcpServers"], "Codex did not discover the stdio server")
    rows = client.request("skills/list", cwds=[client.workspace], forceReload=True)["data"]
    check(any(skill.get("pluginId") == PLUGIN_ID and skill["name"] == SKILL
              and skill["enabled"] for row in rows for skill in row["skills"]),
          "Codex did not load the Cloud DOT skill")


def status(client, thread):
    reply = client.request("mcpServer/tool/call", server="cloud_dot", threadId=thread,
                           tool="cloud_dot_status", arguments={})
    check(not reply.get("isError"), "Status tool failed")
    data = reply["structuredContent"]
    check(data["version"] == VERSION and data["connector"] == "ready",
          "Unexpected version or connector state")
    check(data["mobilePairing"] == "relay_missing", "Fresh installs must have no relay configured")
    check(data["threadContext"] and data["localHost"] == "ready",
          "Expected the connector to start the shared service")
    return data


def check_lifecycle(client, idle, label, setup):
    check_runtime(client)
    opening = datetime.now(timezone.utc)
    thread = client.new_thread()
    # Do not list or call tools during this interval: listing can itself trigger startup.
    sleep(1)
    automatic = host_running(setup)
    calling = datetime.now(timezone.utc)
    first = status(client, thread)
    started = datetime.fromisoformat(first["startedAt"].replace("Z", "+00:00"))
    if started < opening:
        observed = "before thread"
    elif started < calling:
        observed = "after thread, before first call"
    else:
        observed = "on first call"
    print(f"{label}: process started {observed}, service ready before tool call: {automatic}", flush=True)
    wait_host(setup, True)
    check(first["wakeTest"] is None, "Auto-start must not schedule a wake")
    if idle:
        before = monotonic()
        sleep(idle)
        second = status(client, thread)
        check(first["startedAt"] == second["startedAt"], "Connector restarted during idle")
        check(second["uptimeSeconds"] - first["uptimeSeconds"] >= idle - 1,
              "Uptime did not advance")
        print(f"Same connector responded after {monotonic() - before:.1f}s idle", flush=True)


def check_reuse(setup):
    # Only this disposable profile gets a manually supplied service. Its PID
    # must survive closing the connector, and exit only when this test ends it.
    cmd, options, _ = setup
    with subprocess.Popen([*cmd, "app-server", "--listen", "unix://"], **options,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL) as external:
        try:
            wait_host(setup, True)
            with app_server(*setup) as client:
                check_lifecycle(client, 0, "Existing service", setup)
            check(external.poll() is None and host_running(setup),
                  "Disconnect affected the pre-existing service")
        finally:
            if external.poll() is None:
                external.terminate()
                external.wait(timeout=5)
    wait_host(setup, False)


def check_recovery(setup):
    # Keep the second connector alive when the first connector releases its service.
    with ExitStack() as owner, app_server(*setup) as second:
        first = owner.enter_context(app_server(*setup))
        first.new_thread()
        wait_host(setup, True)
        thread = second.new_thread()
        before = status(second, thread)
        owner.close()
        wait_host(setup, False)
        after = status(second, thread)
        check(before["startedAt"] == after["startedAt"], "Recovery restarted the second connector")
        print("Second connector restored the shared service when needed", flush=True)
    wait_host(setup, False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--idle-seconds", type=int, default=2)
    args = parser.parse_args()
    if args.idle_seconds < 0:
        parser.error("Idle time must be non-negative")
    check(MANIFEST["license"] == "LicenseRef-MITNC-1.0", "Unexpected license identifier")
    license_text = (ROOT / "LICENSE").read_bytes()
    check(license_text.startswith(b"MIT + NO CLAUDE License (MITNC-1.0)")
          and license_text == (PLUGIN / "LICENSE").read_bytes(), "License mismatch")
    with install() as setup:
        check(not host_running(setup), "Unexpected host before installation check")
        for label, idle in [("Clean install", args.idle_seconds), ("Restart with existing profile", 0)]:
            with app_server(*setup) as client:
                check_lifecycle(client, idle, label, setup)
            wait_host(setup, False)
        check_reuse(setup)
        check_recovery(setup)
    print(f"{PLUGIN_ID} {VERSION} OK (installation, license, runtime, skill, MCP)")


if __name__ == "__main__":
    main()
