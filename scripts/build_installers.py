"""Build local Codex marketplace archives without requiring Git or system Node on clients."""

from contextlib import closing
from gzip import GzipFile
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
from shutil import copyfileobj
import subprocess
import sys
import tarfile
from tempfile import NamedTemporaryFile, TemporaryDirectory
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
assets/logo.png assets/composer.png
LICENSE plugin.json mcp.json server.mjs host.mjs catalog.mjs conversation.mjs live.mjs actions.mjs progress.mjs updater.mjs
device-manager.mjs device-store.mjs device-view.mjs desktop-direct.mjs link.mjs media.mjs pairing.mjs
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


def check_mesh_binary(data, target):
    """Reject accidentally packaged host binaries before signing a release."""
    system, arch = target.split('-')
    arm = arch == 'arm64'
    if system == 'win':
        start = int.from_bytes(data[60:64], 'little')
        valid = data[:2] == b'MZ' and data[start:start + 4] == b'PE\0\0' and \
            int.from_bytes(data[start + 4:start + 6], 'little') == (0xaa64 if arm else 0x8664)
    elif system == 'darwin':
        valid = data[:4] == b'\xcf\xfa\xed\xfe' and \
            int.from_bytes(data[4:8], 'little') == (0x100000c if arm else 0x1000007)
    else:
        valid = data[:6] == b'\x7fELF\x02\x01' and \
            int.from_bytes(data[18:20], 'little') == (183 if arm else 62)
    if not valid:
        raise ValueError(f'Invalid dot-mesh executable for {target}')


def add_mesh(bundle, prefix, target):
    if target not in SHA256:
        raise ValueError(f'Unsupported target: {target}')
    system, arch = target.split('-')
    suffix = '.exe' if system == 'win' else ''
    directory = os.environ.get('DOT_NATIVE_DIR')
    prebuilt = Path(directory) / f'dot-mesh-{target}{suffix}' if directory else None
    with TemporaryDirectory(prefix='cloud-dot-native-') as work:
        if prebuilt is not None and prebuilt.is_file():
            if not prebuilt.resolve().is_relative_to(prebuilt.parent.resolve()):
                raise ValueError('Unexpected external dot-mesh executable')
            binary = prebuilt
        else:
            binary = Path(work) / ('dot-mesh' + suffix)
            env = dict(os.environ, CGO_ENABLED='0', GOOS='windows' if system == 'win' else system,
                       GOARCH='amd64' if arch == 'x64' else arch, GOWORK='off')
            native = ROOT / 'native'
            args = [sys.executable, str(native / 'build.py'), '--os', env['GOOS'],
                    '--arch', env['GOARCH'], '--out', str(binary.resolve())]
            subprocess.run(args, cwd=native, env=env, check=True)
        notices = binary.with_name('dot-mesh-NOTICES.txt')
        if not notices.is_file() or notices.is_symlink() or not notices.stat().st_size:
            raise ValueError(f'Missing native license notices: {notices}')
        with binary.open('rb') as stream:
            check_mesh_binary(stream.read(4096), target)
            stream.seek(0)
            add(bundle, f'{prefix}/runtime/dot-mesh{suffix}', stream, binary.stat().st_size, 0o755)
        with notices.open('rb') as stream:
            add(bundle, f'{prefix}/runtime/{notices.name}', stream, notices.stat().st_size)


def add_plugin(bundle, prefix, target, public_key):
    executable = 'runtime/node.exe' if target.startswith('win-') else 'runtime/node'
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
    add_mesh(bundle, prefix, target)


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
        add_plugin(bundle, prefix, target, public_key)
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
    if archive.stat().st_size > 128 * 1024 * 1024:
        raise ValueError(f'Archive exceeds updater limit: {archive.name}')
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
