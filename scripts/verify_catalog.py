"""Exercise the official account-scoped catalog on a synthetic, private Codex profile."""

import subprocess

from fixture import PLUGIN, app_server, check, install, wait_host
from verify_conversation import private_home
from verify_threads import finish, start, synthetic_provider


CLIENT = """
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const { createCatalog } = await import(process.env.DOT_CLIENT);
const initial = process.env.DOT_THREAD;
const catalog = createCatalog({ signal: AbortSignal.timeout(30000) });
let restored, wrong;
try {
  const owner = await catalog.identity();
  assert.match(owner, /^[0-9a-f]{64}$/);
  const first = await catalog.get(initial);
  assert.equal(first.id, initial);
  assert.deepEqual((await catalog.list()).threads.map(t => t.id), [initial]);
  await assert.rejects(catalog.get(randomUUID()), { code: 'thread_unavailable' });
  const saved = await catalog.history(initial);
  assert.deepEqual(saved.messages, [
    { side: 'me', text: 'fixture seed' }, { side: 'computer', text: 'fixture reply 1' }
  ]);
  await assert.rejects(catalog.send(initial, 'must not submit'), { code: 'thread_in_use' });
  const draft = await catalog.create(first.cwd);
  assert.notEqual(draft.id, initial);
  assert.equal((await catalog.get(draft.id)).id, draft.id);
  assert.deepEqual(await catalog.history(draft.id), { messages: [], nextCursor: null });
  assert.equal(await catalog.send(draft.id, 'first synthetic message'), 'fixture reply 2');
  assert.equal(await catalog.send(draft.id, 'second synthetic message'), 'fixture reply 3');
  restored = createCatalog({ expectedIdentity: owner });
  assert.deepEqual((await restored.history(draft.id)).messages, [
    { side: 'me', text: 'first synthetic message' }, { side: 'computer', text: 'fixture reply 2' },
    { side: 'me', text: 'second synthetic message' }, { side: 'computer', text: 'fixture reply 3' }
  ]);
  wrong = createCatalog({ expectedIdentity: '0'.repeat(64) });
  await assert.rejects(wrong.list(), { code: 'account_changed' });
  await assert.rejects(wrong.history(initial), { code: 'account_changed' });
} finally {
  restored?.close();
  wrong?.close();
  catalog.close();
}
"""


def main():
    with synthetic_provider(pause_third=False) as (port, _, _), install(
        port, private_home=private_home
    ) as setup:
        _, opts, _ = setup
        with app_server(*setup) as desktop:
            thread = desktop.new_thread(ephemeral=False)
            finish(desktop, thread, start(desktop, thread, "fixture seed"))
            wait_host(setup, True)
            env = dict(opts["env"], DOT_CLIENT=(PLUGIN / "catalog.mjs").as_uri(), DOT_THREAD=thread)
            result = subprocess.run(["node", "--input-type=module"], input=CLIENT.encode(),
                                    cwd=opts["cwd"], env=env, capture_output=True, timeout=40)
            check(result.returncode == 0, "Isolated catalog workflow failed")
        wait_host(setup, False)
    print("Scoped catalog, saved history, independent writer, draft, two turns and rebind checks passed")


if __name__ == "__main__":
    main()
