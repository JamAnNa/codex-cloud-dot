"""Offline installer tests for the six desktop targets."""

from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import build_installers as builder


def header(target):
    arm = target.endswith('arm64')
    if target.startswith('win'):
        return b'MZ'.ljust(60, b'\0') + (64).to_bytes(4, 'little') + b'PE\0\0' + \
            (0xaa64 if arm else 0x8664).to_bytes(2, 'little')
    if target.startswith('darwin'):
        return b'\xcf\xfa\xed\xfe' + (0x100000c if arm else 0x1000007).to_bytes(4, 'little')
    return b'\x7fELF\x02\x01'.ljust(18, b'\0') + (183 if arm else 62).to_bytes(2, 'little')


class InstallerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        (self.work / 'dot-mesh-NOTICES.txt').write_bytes(b'license-fixture')
        env = patch.dict(os.environ, DOT_NATIVE_DIR=str(self.work))
        env.start()
        self.addCleanup(env.stop)

    def test_bundles_match_target_and_marketplace(self):
        self.assertIn('desktop-direct.mjs', builder.FILES)
        for target in builder.SHA256:
            with self.subTest(target=target):
                suffix = '.exe' if target.startswith('win-') else ''
                helper = self.work / ('dot-mesh-' + target + suffix)
                helper.write_bytes(header(target))
                binary = 'node' + suffix
                stem = 'node-dist'
                source = self.work / ('node.zip' if suffix else 'node.tar.gz')
                if suffix:
                    with ZipFile(source, 'w') as dist:
                        dist.writestr(stem + '/node.exe', b'node')
                        dist.writestr(stem + '/LICENSE', b'license')
                else:
                    with tarfile.open(source, 'w:gz') as dist:
                        builder.add(dist, stem + '/bin/node', BytesIO(b'node'), 4)
                        builder.add(dist, stem + '/LICENSE', BytesIO(b'license'), 7)
                with patch.object(builder, 'runtime', return_value=(source, stem)), \
                        patch.object(subprocess, 'run', side_effect=AssertionError('unexpected Go build')):
                    out = builder.pack(self.work, self.work, target, 'fixture-pin')
                with tarfile.open(out) as archive:
                    prefix = f'versions/{builder.VERSION}/{target}/plugins/cloud-dot/'
                    names = archive.getnames()
                    self.assertEqual(len(names), len(set(names)))
                    self.assertEqual(names[-1], builder.MARKET)
                    manifest = json.loads(archive.extractfile(prefix + 'plugin.json').read())
                    ui = manifest['extensions']['com.openai']['interface']
                    for field, edge in [('logo', 256), ('logoDark', 256), ('composerIcon', 64)]:
                        self.assertTrue(ui[field].startswith('./assets/'))
                        asset = archive.extractfile(prefix + ui[field][2:]).read()
                        self.assertEqual(asset[:8], b'\x89PNG\r\n\x1a\n')
                        self.assertEqual(asset[16:24], edge.to_bytes(4, 'big') * 2)
                        self.assertEqual(asset, (builder.PLUGIN / ui[field]).read_bytes())
                    self.assertIn(prefix + 'desktop-direct.mjs', names)
                    self.assertIn(prefix + 'runtime/' + binary, names)
                    mesh = prefix + 'runtime/dot-mesh' + suffix
                    self.assertEqual(archive.extractfile(mesh).read(), header(target))
                    self.assertEqual(archive.getmember(mesh).mode, 0o755)
                    self.assertEqual(archive.extractfile(prefix + 'runtime/dot-mesh-NOTICES.txt').read(),
                                     b'license-fixture')
                    self.assertEqual(archive.getmember(prefix + 'runtime/' + binary).mode, 0o755)
                    self.assertEqual(archive.extractfile(prefix + 'update-key.txt').read(), b'fixture-pin')
                    mcp = json.load(archive.extractfile(prefix + 'mcp.json'))
                    self.assertEqual(mcp['mcpServers']['cloud_dot']['command'], './runtime/' + binary)
                    catalog = json.load(archive.extractfile(builder.MARKET))
                    self.assertEqual(catalog['plugins'][0]['source']['path'], './' + prefix.rstrip('/'))

    def test_missing_prebuild_cross_compiles_without_cgo(self):
        for target in builder.SHA256:
            with self.subTest(target=target):
                def compile_go(args, *, cwd, env, check):
                    self.assertEqual(cwd, ROOT / 'native')
                    self.assertTrue(check)
                    self.assertEqual(env['CGO_ENABLED'], '0')
                    system, arch = target.split('-')
                    self.assertEqual(env['GOOS'], 'windows' if system == 'win' else system)
                    self.assertEqual(env['GOARCH'], 'amd64' if arch == 'x64' else arch)
                    self.assertEqual(args[:2], [sys.executable, str(cwd / 'build.py')])
                    self.assertEqual(args[args.index('--os') + 1], env['GOOS'])
                    self.assertEqual(args[args.index('--arch') + 1], env['GOARCH'])
                    self.assertTrue(Path(args[-1]).is_absolute())
                    out = Path(args[args.index('--out') + 1])
                    out.write_bytes(header(target))
                    out.with_name('dot-mesh-NOTICES.txt').write_bytes(b'license-fixture')
                with tarfile.open(fileobj=BytesIO(), mode='w') as archive, \
                        patch.object(subprocess, 'run', side_effect=compile_go) as compiler:
                    builder.add_mesh(archive, 'fixture', target)
                    compiler.assert_called_once()

    def test_helper_without_notices_fails_before_packaging(self):
        (self.work / 'dot-mesh-NOTICES.txt').unlink()
        (self.work / 'dot-mesh-linux-x64').write_bytes(header('linux-x64'))
        with tarfile.open(fileobj=BytesIO(), mode='w') as archive, self.assertRaisesRegex(ValueError, 'notices'):
            builder.add_mesh(archive, 'fixture', 'linux-x64')

    def test_wrong_architecture_and_empty_files_rejected(self):
        for target in builder.SHA256:
            for other in builder.SHA256:
                if target != other:
                    with self.assertRaises(ValueError):
                        builder.check_mesh_binary(header(other), target)
            with self.assertRaises(ValueError):
                builder.check_mesh_binary(b'', target)


if __name__ == '__main__':
    unittest.main()
