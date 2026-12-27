"""Offline tests using disposable keys outside the project."""

from base64 import b64decode
import os
from pathlib import Path
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import release_signing as signing


class ReleaseSigningTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name).resolve()
        self.path = self.directory / 'private keys' / 'release.key'

    def cli(self, *args):
        return subprocess.run([sys.executable, '-B', signing.__file__, *args], cwd=self.directory,
                              capture_output=True, text=True)

    def test_explicit_initialization_and_no_overwrite(self):
        self.assertIn('--init-key', self.cli('--help').stdout)
        self.assertNotEqual(self.cli().returncode, 0)
        with self.assertRaises(FileNotFoundError):
            signing.public_key(self.path)
        with self.assertRaises(FileNotFoundError):
            signing.sign_release(self.path, {'version': '1.1.1', 'hashes': {}})
        self.assertFalse(self.path.exists())
        result = self.cli('--init-key', self.path)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, signing.public_key(str(self.path)) + '\n')
        self.assertEqual(result.stderr, '')
        original = self.path.read_bytes()
        result = self.cli('--init-key', self.path)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertTrue(original == self.path.read_bytes())

    def test_private_storage(self):
        signing.init_key(self.path)
        if os.name == 'nt':
            with self.assertRaises(ValueError):
                serialization.load_der_private_key(self.path.read_bytes(), password=None)
        else:
            self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
            self.path.chmod(0o644)
            with self.assertRaises(PermissionError):
                signing.public_key(self.path)

    def test_repository_paths_rejected(self):
        checkout = self.directory / 'checkout'
        inside = self.directory / 'keys' / '..' / 'checkout' / 'private.key'
        with patch.object(signing, 'ROOT', checkout):
            for operation in (signing.init_key, signing.public_key):
                with self.assertRaisesRegex(ValueError, 'outside the repository'):
                    operation(inside)
            self.assertFalse(checkout.exists())

    def test_signature_covers_canonical_manifest_only(self):
        signing.init_key(self.path)
        spki = b64decode(signing.public_key(self.path), validate=True)
        verifier = serialization.load_der_public_key(spki)
        self.assertIsInstance(verifier, Ed25519PublicKey)
        assets = {'version': '1.11.2', 'hashes': {'win-x64': 'ab' * 32, 'linux-arm64': 'cd' * 32},
                  'other': 'omitted'}
        signed = signing.sign_release(self.path, assets)
        self.assertEqual(set(signed), {'payload', 'signature'})
        payload = b64decode(signed['payload'], validate=True)
        signature = b64decode(signed['signature'], validate=True)
        expected = (b'{"hashes":{"linux-arm64":"' + b'cd' * 32 + b'","win-x64":"' + b'ab' * 32 +
                    b'"},"product":"cloud-dot","version":"1.11.2"}')
        self.assertEqual(payload, expected)
        verifier.verify(signature, payload)
        for before, after in ((b'1.11.2', b'1.11.3'), (b'ab', b'00'), (b'cloud-dot', b'other')):
            with self.assertRaises(InvalidSignature):
                verifier.verify(signature, payload.replace(before, after))


if __name__ == '__main__':
    unittest.main()
