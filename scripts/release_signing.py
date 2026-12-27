"""Sign Cloud Dot installer manifests with Ed25519 (requires cryptography)."""

import argparse
from base64 import b64encode
import json
import os
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ROOT = Path(__file__).resolve().parents[1]


def _key_path(path):
    path = Path(path).expanduser()
    # Keep the last component intact so exclusive creation rejects dangling links.
    path = path.parent.resolve() / path.name
    if path.is_relative_to(ROOT) or path.resolve().is_relative_to(ROOT):
        raise ValueError('Choose a release key path outside the repository.')
    return path


def _dpapi(data, *, protect):
    """Protect or unprotect PKCS#8 bytes under the current Windows account."""
    import ctypes as ct
    from ctypes import wintypes as wt

    class Blob(ct.Structure):
        _fields_ = [('size', wt.DWORD), ('data', ct.c_void_p)]

    crypt = ct.WinDLL('crypt32', use_last_error=True)
    transform = crypt.CryptProtectData if protect else crypt.CryptUnprotectData
    transform.argtypes = [ct.POINTER(Blob), wt.LPCWSTR if protect else ct.POINTER(wt.LPWSTR),
                          ct.POINTER(Blob), ct.c_void_p, ct.c_void_p, wt.DWORD, ct.POINTER(Blob)]
    transform.restype = wt.BOOL
    free = ct.WinDLL('kernel32').LocalFree
    free.argtypes = [ct.c_void_p]
    free.restype = ct.c_void_p

    buffer = ct.create_string_buffer(data)
    source = Blob(len(data), ct.addressof(buffer))
    result = Blob()
    # CRYPTPROTECT_UI_FORBIDDEN, without CRYPTPROTECT_LOCAL_MACHINE.
    if not transform(ct.byref(source), None, None, None, None, 1, ct.byref(result)):
        raise ct.WinError(ct.get_last_error())
    try:
        return ct.string_at(result.data, result.size)
    finally:
        ct.memset(result.data, 0, result.size)
        free(result.data)
        ct.memset(source.data, 0, source.size)


def init_key(path):
    """Explicitly create a new signing key without replacing an existing file."""
    path = _key_path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    data = Ed25519PrivateKey.generate().private_bytes(
        serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    if os.name == 'nt':
        data = _dpapi(data, protect=True)
    with open(path, 'xb', opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
        if os.name != 'nt':
            os.fchmod(stream.fileno(), 0o600)
        stream.write(data)


def _private_key(path):
    with _key_path(path).open('rb') as stream:
        if os.name != 'nt' and os.fstat(stream.fileno()).st_mode & 0o077:
            raise PermissionError('Restrict the release key to its owner using chmod 600.')
        data = stream.read()
    if os.name == 'nt':
        data = _dpapi(data, protect=False)
    key = serialization.load_der_private_key(data, password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError('Expected an Ed25519 release key.')
    return key


def public_key(path):
    """Return a base64 DER SubjectPublicKeyInfo for the installer verifier."""
    public = _private_key(path).public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return b64encode(public).decode('ascii')


def sign_release(path, assets):
    """Return the signed payload for the exact installer version and hashes."""
    manifest = {'product': 'cloud-dot', 'version': assets['version'], 'hashes': assets['hashes']}
    payload = json.dumps(manifest, sort_keys=True, separators=(',', ':')).encode('utf-8')
    signature = _private_key(path).sign(payload)
    return {'payload': b64encode(payload).decode('ascii'), 'signature': b64encode(signature).decode('ascii')}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Create a Cloud Dot release signing key and print only its public key.')
    parser.add_argument('--init-key', metavar='PATH', required=True,
                        help='New private key outside the repository. Existing files are never replaced. '
                             'Use the same Windows account for subsequent releases (DPAPI).')
    args = parser.parse_args()
    try:
        init_key(args.init_key)
        print(public_key(args.init_key))
    except (OSError, ValueError) as error:
        parser.error(str(error))
