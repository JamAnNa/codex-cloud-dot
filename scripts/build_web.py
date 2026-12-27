"""Collect the browser assets, including the transport shared with the desktop plugin."""

from argparse import ArgumentParser
from pathlib import Path
from shutil import copyfile


def build(destination):
    root = Path(__file__).resolve().parents[1]
    assets = [
        "index.html", "style.css", "devices.svg", "app.mjs", "ui.mjs", "phone.mjs",
        "scanner.mjs", "rich.mjs", "rich.css", "vendor/jsQR.js", "vendor/jsqr.LICENSE.txt",
    ]
    files = {name: root / "web" / name for name in assets}
    files["link.mjs"] = root / "plugins/cloud-dot/link.mjs"
    if not all(path.is_file() for path in files.values()):
        raise SystemExit("Missing a required browser asset")
    destination.mkdir(parents=True, exist_ok=False)
    for name, source in files.items():
        path = destination / name
        path.parent.mkdir(exist_ok=True)
        copyfile(source, path)
    print(f"Packaged {len(files)} files")


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    build(parser.parse_args().destination)
