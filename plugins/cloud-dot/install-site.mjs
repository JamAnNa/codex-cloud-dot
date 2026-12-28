// Run from the verified installer with the bundled runtime, before activating the plugin.
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeRelayOrigin, relaySettings } from './relay-settings.mjs';

async function configure() {
  const [flag, value, ...rest] = process.argv.slice(2);
  if (flag !== '--site' || !value || rest.length || normalizeRelayOrigin(value) !== value) {
    throw Error('invalid_relay');
  }
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  const settings = relaySettings(home);
  if (await settings.read() === value) return;
  const paired = await readdir(join(home, 'cloud-dot', 'device')).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (paired.length) throw Error('relay_locked');
  await settings.write(value);
}

configure().catch(error => {
  console.error(error.message === 'relay_locked'
    ? '已配对其他站点。换站前请在电脑的 Cloud DOT 插件中解除配对，再重新执行安装命令。'
    : '无法设置中转站点。请检查安装网址和 Codex 配置目录写入权限后重试。');
  process.exitCode = 1;
});
