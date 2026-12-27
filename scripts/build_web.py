"""Collect the browser assets, including the transport shared with the desktop plugin."""

from argparse import ArgumentParser
import json
from pathlib import Path
from shutil import copyfile

from build_installers import build_installers


def build(destination, cache, packages=None, signing_key=None):
    root = Path(__file__).resolve().parents[1]
    assets = [
        "index.html", "style.css", "devices.svg", "app.mjs", "ui.mjs", "phone.mjs",
        "installer.mjs", "scanner.mjs", "rich.mjs", "rich.css", "vendor/jsQR.js", "vendor/jsqr.LICENSE.txt",
    ]
    files = {name: root / "web" / name for name in assets}
    files["link.mjs"] = root / "plugins/cloud-dot/link.mjs"
    if not all(path.is_file() for path in files.values()):
        raise SystemExit("Missing a required browser asset")
    destination.mkdir(parents=True, exist_ok=False)
    pinned = None
    if signing_key:
        from release_signing import public_key, sign_release
        pinned = public_key(signing_key)
    if packages is None:
        packages = build_installers(destination / "install", cache, pinned)
    if pinned:
        release = destination / "install" / "release.json"
        release.parent.mkdir(exist_ok=True)
        release.write_bytes(json.dumps(sign_release(signing_key, packages)).encode("utf8"))
        packages = dict(packages, signed=True)
    for name, source in files.items():
        path = destination / name
        path.parent.mkdir(exist_ok=True)
        if name == "index.html":
            html = source.read_text(encoding="utf8")
            if html.count("data-packages=''") != 1:
                raise ValueError("Missing installer manifest slot")
            payload = json.dumps(packages, separators=(",", ":"))
            path.write_bytes(html.replace("data-packages=''", f"data-packages='{payload}'").encode())
        else:
            copyfile(source, path)
    print(f"Packaged {len(files)} files")


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--runtime-cache", type=Path, default=Path("build/node"))
    parser.add_argument("--signing-key", type=Path, help="External Ed25519 key for automatic updates")
    args = parser.parse_args()
    build(args.destination, args.runtime_cache, signing_key=args.signing_key)
