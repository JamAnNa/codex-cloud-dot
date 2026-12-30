"""Build ephemeral Cloud DOT helpers. Never changes the Go module cache or GOROOT."""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VERSION = "v1.94.2"
SOURCE_SHA256 = "b610c7542a2e49b78bf7b7868057a37760fb1d46ab8801a6104f264237298631"
TAGS = "ts_omit_logtail,ts_omit_netlog,ts_omit_cachenetmap,ts_omit_drive,ts_omit_ssh,ts_omit_taildrop,ts_omit_clientupdate,ts_omit_webclient,ts_omit_oauthkey,ts_omit_identityfederation,ts_omit_kube,ts_omit_aws,ts_omit_capture,ts_omit_tpm,ts_omit_systray,ts_omit_advertiseexitnode,ts_omit_advertiseroutes,ts_omit_appconnectors,ts_omit_portlist,ts_omit_posture,ts_omit_wakeonlan,ts_omit_relayserver,ts_omit_syspolicy,ts_omit_useroutes,ts_omit_useexitnode,ts_omit_debug,ts_omit_debugeventbus"
TARGETS = (("windows", "amd64"), ("linux", "amd64"), ("darwin", "amd64"),
           ("linux", "arm64"), ("windows", "arm64"), ("darwin", "arm64"))


def tool(*args, env, cwd=ROOT):
    return subprocess.check_output(["go", *args], cwd=cwd, env=env, text=True)


def environment(system, arch):
    return dict(os.environ, GOOS=system, GOARCH=arch, CGO_ENABLED="0", GOWORK="off",
                GOCACHE=str(ROOT / ".build/gocache"), GOTOOLCHAIN="local")


def local_module(folder, env):
    # v1.94.2 would still create a log ID and logpolicy file with the
    # ts_omit_logtail build tag. Backport the upstream HasLogTail guard in
    # the compiler's private file view only. Fail on any unexpected source.
    meta = json.loads(tool("list", "-mod=readonly", "-m", "-json", "tailscale.com", env=env))
    if (meta.get("Replace") or meta.get("Version") != VERSION or
            meta.get("Sum") != "h1:H+0NYSG81K1RBXnh6FfWee9G1KEeX9pvYspPrVdIfII="):
        raise RuntimeError("Unreviewed tsnet module; check the upstream logpolicy guard")
    src = Path(meta["Dir"]) / "tsnet/tsnet.go"
    raw = src.read_bytes()
    if hashlib.sha256(raw).hexdigest() != SOURCE_SHA256:
        raise RuntimeError("Unexpected tsnet source")
    old = b'if testenv.InTest() {\n\t\treturn nil\n\t}\n\tcfgPath := filepath.Join(s.rootPath, "tailscaled.log.conf")'
    hook = b'"tailscale.com/envknob"'
    if raw.count(old) != 1 or raw.count(hook) != 1:
        raise RuntimeError("Unexpected tsnet logger setup")
    patched = raw.replace(hook, hook + b'\n\t"tailscale.com/feature/buildfeatures"')
    patched = patched.replace(old, old.replace(b"if testenv", b"if !buildfeatures.HasLogTail || testenv"))
    # Go 1.26 forbids -overlay on GOMODCACHE. Build from an isolated
    # temporary source tree; copyfile deliberately leaves cache modes alone.
    dest = folder / "tailscale"
    shutil.copytree(src.parent.parent, dest, copy_function=shutil.copyfile)
    (dest / "tsnet/tsnet.go").write_bytes(patched)
    for path in [ROOT / "go.mod", ROOT / "go.sum", *ROOT.glob("*.go")]:
        shutil.copyfile(path, folder / path.name)
    # Keep host paths out of go version -m and the binary's build info.
    tool("mod", "edit", "-replace=tailscale.com=./tailscale", env=env, cwd=folder)
    return folder


def binary_name(system, arch):
    os_name = "win" if system == "windows" else system
    cpu = "x64" if arch == "amd64" else arch
    suffix = ".exe" if system == "windows" else ""
    return "dot-mesh-" + os_name + "-" + cpu + suffix


def build(system, arch, out, mod):
    env = environment(system, arch)
    out.parent.mkdir(exist_ok=True, parents=True)
    args = ["-mod=readonly", "-trimpath", "-buildvcs=false",
            "-tags", TAGS, "-ldflags=-s -w -X main.noLogFiles=verified"]
    print("Building", out.name, flush=True)
    tool("build", *args, "-o", str(out), ".", env=env, cwd=mod)
    print(out.name, out.stat().st_size, hashlib.sha256(out.read_bytes()).hexdigest(), flush=True)


def notices(out, targets):
    env = environment(*targets[0])
    deps = {"Go runtime": (tool("env", "GOVERSION", env=env).strip(),
                           Path(tool("env", "GOROOT", env=env).strip()))}
    for system, arch in targets:
        listing = tool("list", "-mod=readonly", "-deps", "-tags", TAGS, "-f",
                       "{{with .Module}}{{if .Version}}{{.Path}}|{{.Version}}|{{.Dir}}{{end}}{{end}}",
                       ".", env=environment(system, arch))
        for line in listing.splitlines():
            if line:
                name, version, folder = line.split("|")
                deps[name] = version, Path(folder)
    text = ["Cloud DOT mesh helper / Third-party notices",
            "Tailscale tsnet has been modified at build time to disable log storage and uploads."]
    for name, (version, folder) in sorted(deps.items()):
        files = sorted(p for p in folder.iterdir() if p.is_file() and
                       p.name.upper() in {"LICENSE", "LICENSE.MD", "COPYING", "NOTICE",
                                          "NOTICE.TXT", "PATENTS"})
        if not any(p.name.upper().startswith(("LICEN", "COPYING")) for p in files):
            raise RuntimeError(f"Missing license for {name}")
        text.extend(["=" * 60, name + " " + version])
        for p in files:
            text.extend([p.name, p.read_text(encoding="utf-8").strip()])
    (out / "dot-mesh-NOTICES.txt").write_bytes(("\n\n".join(text) + "\n").encode())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--os", choices=("windows", "linux", "darwin"))
    parser.add_argument("--arch", choices=("amd64", "arm64"))
    parser.add_argument("--out", type=Path, required=True, help="Single file if --os and --arch are set; otherwise directory for all targets")
    args = parser.parse_args()
    if bool(args.os) != bool(args.arch):
        parser.error("supply both --os and --arch, or neither")
    out = args.out.resolve()
    env = environment(args.os or "windows", args.arch or "amd64")
    (ROOT / ".build").mkdir(exist_ok=True)
    tool("mod", "download", "tailscale.com", env=env)
    with tempfile.TemporaryDirectory(dir=ROOT / ".build") as tmp:
        mod = local_module(Path(tmp), env)
        if args.os:
            build(args.os, args.arch, out, mod)
            notices(out.parent, [(args.os, args.arch)])
        else:
            for system, arch in TARGETS:
                build(system, arch, out / binary_name(system, arch), mod)
            notices(out, TARGETS)


if __name__ == "__main__":
    main()
