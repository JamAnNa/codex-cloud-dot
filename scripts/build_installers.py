"""Build local Codex marketplace archives without requiring Git or system Node on clients."""

from contextlib import closing
from gzip import GzipFile
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from shutil import copyfileobj
import tarfile
from tempfile import NamedTemporaryFile
from urllib.request import urlopen
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / 'plugins/cloud-dot'
MARKET = '.agents/plugins/marketplace.json'
VERSION = json.loads((PLUGIN / 'plugin.json').read_bytes())['version']
NODE = '24.24.0'
# https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
SHA256 = {
    'win-x64': '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
    'win-arm64': 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f',
    'darwin-arm64': 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
    'darwin-x64': '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
    'linux-arm64': '1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31',
    'linux-x64': 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17',
}

# Only package the plugin's files, never a developer's entire working directory.
FILES = """
LICENSE plugin.json mcp.json server.mjs host.mjs catalog.mjs conversation.mjs live.mjs actions.mjs progress.mjs updater.mjs
device-manager.mjs device-store.mjs device-view.mjs link.mjs media.mjs pairing.mjs
notifications.mjs push-sender.mjs vendor/web-push/index.cjs vendor/web-push/LICENSE
panel.mjs install-site.mjs relay-settings.mjs wake.mjs desktop/bridge.mjs desktop/index.html
desktop/page.mjs desktop/style.css skills/cloud-dot-info/SKILL.md vendor/mcp-apps.js
vendor/mcp-apps.LICENSE vendor/qrcode.mjs vendor/qrcode.LICENSE vendor/ws/LICENSE
vendor/ws/browser.js vendor/ws/index.js vendor/ws/package.json vendor/ws/wrapper.mjs
vendor/ws/lib/buffer-util.js vendor/ws/lib/constants.js vendor/ws/lib/event-target.js
vendor/ws/lib/extension.js vendor/ws/lib/limiter.js vendor/ws/lib/permessage-deflate.js
vendor/ws/lib/receiver.js vendor/ws/lib/sender.js vendor/ws/lib/stream.js
vendor/ws/lib/subprotocol.js vendor/ws/lib/validation.js vendor/ws/lib/websocket-server.js
vendor/ws/lib/websocket.js
""".split()


def digest(path):
    result = sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1 << 20), b''):
            result.update(chunk)
    return result.hexdigest()


def runtime(cache, target):
    stem = f'node-v{NODE}-{target}'
    suffix = {'win': '.zip', 'darwin': '.tar.gz', 'linux': '.tar.xz'}[target.split('-')[0]]
    path = cache / (stem + suffix)
    if not path.is_file():
        with NamedTemporaryFile(dir=cache, delete=False) as temp:
            partial = Path(temp.name)
        try:
            with urlopen(f'https://nodejs.org/dist/v{NODE}/{path.name}', timeout=90) as response, partial.open('wb') as out:
                copyfileobj(response, out)
            if digest(partial) != SHA256[target]:
                raise ValueError(f'Invalid runtime checksum: {target}')
            partial.replace(path)
        finally:
            partial.unlink(missing_ok=True)
    if digest(path) != SHA256[target]:
        raise ValueError(f'Invalid cached runtime checksum: {path}')
    return path, stem


def add(bundle, name, source, size, mode=0o644):
    entry = tarfile.TarInfo(name)
    entry.size, entry.mode = size, mode
    bundle.addfile(entry, source)


def pack(destination, cache, target, public_key=None):
    source, stem = runtime(cache, target)
    binary = 'node.exe' if target.startswith('win-') else 'node'
    executable = f'runtime/{binary}'
    prefix = f'versions/{VERSION}/{target}/plugins/cloud-dot'
    market = json.loads((ROOT / MARKET).read_bytes())
    market['plugins'][0]['source'] = {'source': 'local', 'path': f'./{prefix}'}
    # Publish the manifest last so a failed extraction does not switch versions.
    archive = destination / f'cloud-dot-{VERSION}-{target}.tar.gz'
    with archive.open('wb') as raw, GzipFile(filename='', fileobj=raw, mode='wb', mtime=0,
                                              compresslevel=5) as gzip, tarfile.open(fileobj=gzip, mode='w|') as bundle:
        for name in FILES:
            path = PLUGIN / name
            if not path.resolve().is_relative_to(PLUGIN.resolve()):
                raise ValueError(f'Unexpected external file: {name}')
            data = path.read_bytes()
            if name == 'mcp.json':
                mcp = json.loads(data)
                mcp['mcpServers']['cloud_dot']['command'] = './' + executable
                data = json.dumps(mcp, indent=2).encode()
            add(bundle, f'{prefix}/{name}', BytesIO(data), len(data))
        if public_key:
            key = public_key.encode('ascii')
            add(bundle, f'{prefix}/update-key.txt', BytesIO(key), len(key))
        members = {f'{stem}/LICENSE': ('runtime/LICENSE', 0o644),
                   f'{stem}/' + ('node.exe' if binary == 'node.exe' else 'bin/node'): (executable, 0o755)}
        if source.suffix == '.zip':
            with ZipFile(source) as dist:
                for key, (name, mode) in members.items():
                    with dist.open(key) as stream:
                        add(bundle, f'{prefix}/{name}', stream, dist.getinfo(key).file_size, mode)
        else:
            with tarfile.open(source, mode='r|*') as dist:
                for item in dist:
                    if item.name in members and item.isfile():
                        name, mode = members.pop(item.name)
                        with closing(dist.extractfile(item)) as stream:
                            add(bundle, f'{prefix}/{name}', stream, item.size, mode)
                if members:
                    raise ValueError(f'Missing runtime files: {list(members)}')
        data = json.dumps(market, indent=2).encode()
        add(bundle, MARKET, BytesIO(data), len(data))
    return archive


def build_installers(destination, cache, public_key=None):
    cache.mkdir(parents=True, exist_ok=True)
    destination.mkdir(parents=True, exist_ok=False)
    assets = {}
    for target in SHA256:
        path = pack(destination, cache, target, public_key)
        assets[target] = digest(path)
        print('Packaged', path.name, flush=True)
    return {'version': VERSION, 'hashes': assets}
