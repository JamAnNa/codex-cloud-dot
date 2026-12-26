"""Two independent clients, one isolated local Codex host. Windows + PowerShell 7.4+."""

import argparse
import os
import shutil
import subprocess
from time import monotonic, sleep

from fixture import ROOT, check, install
from verify_threads import synthetic_provider

# Give only the current account access to a NEW socket directory in the temporary profile.
# Codex checks this ACL before it accepts any clients.
PRIVATE_DIR = """
$ErrorActionPreference = 'Stop'
$acl = [System.Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
    $user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
[System.IO.FileSystemAclExtensions]::CreateDirectory($acl, $env:DOT_SOCKET_DIR) | Out-Null
"""

TEST = """
$ErrorActionPreference = 'Stop'
Add-Type -Path $env:DOT_TEST_SOURCE
[SyncTest]::Run($env:DOT_TEST_SOCKET, $env:CODEX_HOME, (Get-Location).Path, [int]$env:DOT_IDLE_SECONDS).GetAwaiter().GetResult() | Out-Null
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--idle-seconds", type=int, default=2)
    args = parser.parse_args()
    if args.idle_seconds < 0:
        parser.error("Idle time must be non-negative")
    pwsh = shutil.which("pwsh")
    check(os.name == "nt" and pwsh, "Run this local sync test on Windows with PowerShell 7.4+")
    ps = [pwsh, "-NoProfile", "-NonInteractive", "-Command"]

    def create_profile(directory):
        check(not directory.exists(), "Expected a fresh test directory")
        subprocess.run([*ps, PRIVATE_DIR], check=True, timeout=10,
                       env={**os.environ, "DOT_SOCKET_DIR": str(directory)})

    with synthetic_provider(pause_third=False) as (port, _, _), install(
        port, private_home=create_profile
    ) as (cmd, opts, home):
        sock = home / "app-server-control" / "app-server-control.sock"
        check(len(os.fsencode(sock)) < 108, "Use a shorter Windows TEMP path for the test socket")
        with subprocess.Popen([*cmd, "app-server", "--listen", "unix://"],
                              stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, **opts) as host:
            try:
                deadline = monotonic() + 10
                while not sock.exists():
                    check(host.poll() is None and monotonic() < deadline, "Test socket unavailable")
                    sleep(0.05)
                env = {**opts["env"], "DOT_TEST_SOCKET": str(sock),
                       "DOT_IDLE_SECONDS": str(args.idle_seconds),
                       "DOT_TEST_SOURCE": str(ROOT / "tests/SyncTest.cs")}
                subprocess.run([*ps, TEST], env=env, cwd=opts["cwd"],
                               timeout=35 + args.idle_seconds, check=True)
            finally:
                if host.poll() is None:
                    host.terminate()
                    host.wait(timeout=5)


if __name__ == "__main__":
    main()
