"""Isolated Codex App Server client for integration checks, never the desktop daemon."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
from queue import Empty, Queue
import shutil
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic, sleep

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / ".agents/plugins/marketplace.json"
PLUGIN = ROOT / "plugins/cloud-dot"
MARKET = "jamanna-cloud-dot"
PLUGIN_ID = f"cloud-dot@{MARKET}"
SKILL = "cloud-dot:cloud-dot-info"
MANIFEST = json.loads((PLUGIN / "plugin.json").read_bytes())
VERSION = MANIFEST["version"]


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


@contextmanager
def install(port=None, *, private_home=None):
    """Install only this checkout. The model endpoint is always local and has no key."""
    executable = shutil.which("codex")
    check(executable, "Install Codex CLI and put codex on PATH")
    check(shutil.which("node"), "Install Node.js 18+ and put node on PATH")
    with TemporaryDirectory(prefix="cd-") as folder:
        root = Path(folder).resolve()
        home, workspace = root / ".codex", root / "fixture"
        if private_home:
            private_home(home)
        else:
            home.mkdir(mode=0o700)
        check(len(os.fsencode(home / "app-server-control/app-server-control.sock")) < 108,
              "Use a shorter temporary directory for the local socket.")
        workspace.mkdir()
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(
            ("CODEX_", "OPENAI_", "CHATGPT_", "ANTHROPIC_"))}
        env.update(CODEX_HOME=str(home), HOME=str(root), USERPROFILE=str(root),
                   NO_PROXY="127.0.0.1,localhost", RUST_LOG="off")
        options = dict(cwd=workspace, env=env, encoding="utf-8")
        command = [executable, "--no-daemon"]
        (home / "config.toml").write_text(
            'model = "cloud-dot-fixture"\nmodel_provider = "fixture"\n'
            '[model_providers.fixture]\nname = "Cloud DOT local test"\n'
            f'base_url = "http://127.0.0.1:{port or 1}/v1"\n'
            'wire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n',
            encoding="utf-8")

        def cli(*args):
            return json.loads(subprocess.check_output(
                [*command, "plugin", *args, "--json"], timeout=30, **options
            ))

        added = cli("marketplace", "add", str(ROOT))
        check(added["marketplaceName"] == MARKET, "Unexpected marketplace name")
        result = cli("add", PLUGIN_ID)
        check(result["pluginId"] == PLUGIN_ID and result["version"] == VERSION,
              "Installed plugin does not match the local manifest")
        installed = Path(result["installedPath"]).resolve()
        check(installed.is_relative_to(home), "Unexpected plugin install path")
        for path in PLUGIN.rglob("*"):
            if path.is_file():
                check((installed / path.relative_to(PLUGIN)).read_bytes() == path.read_bytes(),
                      f"Installed file differs from source: {path.name}")
        yield command, options, home


def host_running(setup):
    cmd, options, home = setup
    result = subprocess.run([cmd[0], "app-server", "daemon", "version"], **options,
                            capture_output=True, timeout=5)
    if result.returncode:
        check("failed to connect to" in result.stderr.lower()
              and str(home) in result.stderr, "Could not check the isolated socket")
        return False
    info = json.loads(result.stdout)
    check(Path(info["socketPath"]).is_relative_to(home), "Unexpected socket outside profile")
    return info["status"] == "running"


def wait_host(setup, expected):
    deadline = monotonic() + 10
    while host_running(setup) != expected:
        check(monotonic() < deadline, "Shared service did not reach expected state")
        sleep(0.1)


class Client:
    def __init__(self, process, workspace):
        self.process = process
        self.workspace = str(workspace)
        self.inbox = Queue()
        self.events = []
        self.sequence = 0
        self.reader = Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self):
        for line in self.process.stdout:
            self.inbox.put(line)
        self.inbox.put(None)

    def _send(self, message):
        self.process.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        self.process.stdin.flush()

    def _receive(self, deadline):
        try:
            line = self.inbox.get(timeout=max(0, deadline - monotonic()))
        except Empty as error:
            raise TimeoutError("No reply from the isolated App Server") from error
        check(line is not None, "Isolated App Server exited")
        message = json.loads(line)
        if "method" in message:
            check("id" not in message, "Unexpected host request; stopping without approval")
            self.events.append(message)
        return message

    def request(self, method, **params):
        self.sequence += 1
        self._send({"method": method, "params": params, "id": self.sequence})
        deadline = monotonic() + 20
        while True:
            reply = self._receive(deadline)
            if reply.get("id") == self.sequence:
                if "error" in reply:
                    raise RuntimeError(f"{method} failed with code {reply['error']['code']}")
                return reply["result"]

    def wait(self, method, match, seconds=20):
        deadline = monotonic() + seconds
        while True:
            for i, event in enumerate(self.events):
                if event["method"] == method and match(event["params"]):
                    return self.events.pop(i)["params"]
            self._receive(deadline)

    def new_thread(self, ephemeral=True):
        response = self.request("thread/start", cwd=self.workspace, sandbox="read-only",
                                ephemeral=ephemeral)
        check(response["modelProvider"] == "fixture", "Unexpected model provider")
        return response["thread"]["id"]


@contextmanager
def app_server(command, options, home):
    with subprocess.Popen([*command, "app-server", "--listen", "stdio://"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, **options) as server:
        client = Client(server, options["cwd"])
        try:
            hello = client.request("initialize", clientInfo={
                "name": "cloud_dot_check", "version": VERSION})
            check(Path(hello["codexHome"]).samefile(home), "Unexpected Codex home")
            client._send({"method": "initialized", "params": {}})
            yield client
        finally:
            server.stdin.close()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
            client.reader.join(timeout=2)
