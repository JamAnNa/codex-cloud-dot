// Commands use OS tools to verify a release before extracting its local marketplace.
// Only the site's HTTPS origin is used. No page parameters or device data enter the shell.
export function installCommand(platform, assets, origin) {
  const { version, hashes } = assets
  if (!/^https:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?$/i.test(origin) ||
      !/^\d+\.\d+\.\d+$/.test(version)) throw Error('invalid_release')
  const hash = key => {
    const value = hashes[key]
    if (!/^[a-f0-9]{64}$/.test(value)) throw Error('invalid_package')
    return value
  }
  const base = origin + '/install/cloud-dot-' + version + '-'
  if (platform === 'unix') {
    const cases = ['darwin', 'linux'].flatMap(os =>
      ['arm64', 'x64'].map(arch => {
        const name = os === 'darwin' ? 'Darwin' : 'Linux'
        const key = os + '-' + arch
        const pattern = arch === 'x64' ? name + '-x86_64' : name + '-arm64|' + name + '-aarch64'
        return pattern + ') p=' + key + '; h=' + hash(key) + ';;'
      })).join(' ')
    return [
      '(set -eu; umask 077;',
      'case "$(uname -s)-$(uname -m)" in', cases, '*) echo "Unsupported platform"; exit 1;; esac;',
      'd="$HOME/.cloud-dot-market"; f=$(mktemp); trap \'rm -f "$f"\' EXIT;',
      'curl -q -fS --proto =https "' + base + '$p.tar.gz" -o "$f";',
      'if [ "$(uname -s)" = Darwin ]; then sum=$(shasum -a 256 < "$f"); else sum=$(sha256sum < "$f"); fi;',
      '[ "${sum%% *}" = "$h" ] || { echo "Cloud DOT checksum mismatch"; exit 1; };',
      'mkdir -p "$d"; tar -xzf "$f" -C "$d";',
      'codex plugin marketplace add "$d"; codex plugin add cloud-dot@jamanna-cloud-dot)'
    ].join(' ')
  }

  // Single quotes inside the PowerShell command also allow invoking it from CMD.
  const script = [
    "& { $ErrorActionPreference='Stop';",
    "$d=Join-Path $env:USERPROFILE '.cloud-dot-market';",
    "if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {",
    "$p='win-arm64'; $h='" + hash('win-arm64') + "' } else {",
    "$p='win-x64'; $h='" + hash('win-x64') + "' };",
    "$f=[IO.Path]::GetTempFileName(); try {",
    "curl.exe -q -fS --proto '=https' ('" + base + "'+$p+'.tar.gz') -o $f;",
    "if ($LASTEXITCODE) { throw 'Cloud DOT download failed' };",
    "$s=[IO.File]::OpenRead($f); try { $sum=[Security.Cryptography.SHA256]::Create().ComputeHash($s) } finally { $s.Dispose() };",
    "if ([BitConverter]::ToString($sum).Replace('-','') -ne $h) { throw 'Cloud DOT checksum mismatch' };",
    "New-Item -ItemType Directory -Force -Path $d | Out-Null;",
    "tar.exe -xzf $f -C $d; if ($LASTEXITCODE) { throw 'Cloud DOT extraction failed' };",
    "codex plugin marketplace add $d; if ($LASTEXITCODE) { throw 'Could not add Cloud DOT marketplace' }; codex plugin add cloud-dot@jamanna-cloud-dot; if ($LASTEXITCODE) { throw 'Could not install Cloud DOT' }",
    "} finally { Remove-Item -LiteralPath $f } }"
  ].join(' ')
  return platform === 'cmd' ? 'powershell.exe -NoProfile -Command "' + script + '"' : script
}
