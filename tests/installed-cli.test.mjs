import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installCommand } from '../web/installer.mjs';

test('Windows installer finds the desktop Codex CLI with no codex on PATH', {
  skip: process.platform !== 'win32'
}, t => {
  const command = installCommand('windows', {
    version: '1.12.16', hashes: { 'win-x64': 'a'.repeat(64), 'win-arm64': 'b'.repeat(64) }
  }, 'https://example.invalid');
  const end = command.indexOf('$d=Join-Path');
  assert.ok(end > 0, 'Missing installer preflight boundary');
  const preflight = command.slice(0, end);
  assert.match(preflight, /^& \{/);
  assert.doesNotMatch(preflight, /https?:|curl|Invoke-WebRequest|\.cloud-dot-market|plugin\b(?! add --help\b)/i);

  const home = mkdtempSync(join(tmpdir(), 'cd-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const codexHome = join(home, 'c');
  mkdirSync(codexHome);
  const system = join(process.env.SystemRoot, 'System32');
  const ps = join(system, 'WindowsPowerShell', 'v1.0');
  const script = [
    "$ErrorActionPreference='Stop';",
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8;',
    'if (!(Get-Command Get-AppxPackage -ErrorAction SilentlyContinue)) { exit 77 };',
    "$installed=Get-AppxPackage -Name OpenAI.Codex |",
    "Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' } |",
    "ForEach-Object { Join-Path $_.InstallLocation 'app\\resources\\codex.exe' } |",
    'Where-Object { Test-Path -LiteralPath $_ -PathType Leaf };',
    'if (!$installed) { exit 77 };',
    preflight,
    "if ($installed -notcontains $c) { throw 'Expected the bundled Codex CLI' };",
    '& $c --version; if ($LASTEXITCODE) { exit $LASTEXITCODE } }'
  ].join(' ');
  const options = {
    cwd: home, windowsHide: true, encoding: 'utf8', timeout: 20000,
    env: {
      SystemRoot: process.env.SystemRoot, PATH: [system, ps].join(';'), PATHEXT: '.EXE',
      PSModulePath: join(ps, 'Modules'),
      USERPROFILE: home, HOME: home, CODEX_HOME: codexHome, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home
    }
  };
  const result = spawnSync(join(ps, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], options);
  if (result.status === 77) return t.skip('OpenAI.Codex desktop CLI is not installed');
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.match(result.stdout.trim(), /^codex-cli \d+\.\d+\.\d+/i, result.stderr || undefined);

  // Discover the same executable from the installed connector, before any server is running.
  const source = new URL('../plugins/cloud-dot/host.mjs', import.meta.url).href;
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { checkHost } from ${JSON.stringify(source)}; console.log(await checkHost());`], options);
  assert.equal(probe.status, 0, probe.error?.message || probe.stderr);
  assert.equal(probe.stdout.trim(), 'offline', 'expected an installed CLI and no daemon in the temporary profile');
});
