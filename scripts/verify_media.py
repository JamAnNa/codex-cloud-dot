"""Check phone image turns against a disposable Codex profile and local model."""
import base64
import struct
import subprocess
from unittest.mock import patch
from uuid import uuid4
import zlib

from fixture import PLUGIN, app_server, check, install, wait_host
from verify_conversation import private_home
import verify_threads as turns


def bitmap():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 16, 16, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\x00" + b"\x22\x45\x88" * 16) * 16))
            + chunk(b"IEND", b""))


CLIENT = """
import assert from 'node:assert/strict';
const { createCatalog } = await import(process.env.DOT_CLIENT);
const seed = process.env.DOT_SEED, image = process.env.DOT_BITMAP;
const catalog = createCatalog({ signal: AbortSignal.timeout(40000) });
let restored;
async function checkImage(source, thread, message, count = 1) {
  assert.equal(message.images?.length, count);
  assert.ok(!/data:image|attachment\\.png|codex-clipboard/.test(JSON.stringify(message)));
  for (const ref of message.images) {
    assert.ok(!ref.unavailable);
    assert.ok(await source.image(thread, ref.id) === image);
  }
}
try {
  const owner = await catalog.identity();
  const { cwd } = await catalog.get(seed);
  const { messages } = await catalog.history(seed);
  assert.equal(messages.length, 2);
  await checkImage(catalog, seed, messages[0], 2);
  await checkImage(catalog, seed, messages[1]);
  const draft = await catalog.create(cwd);
  const first = await catalog.send(draft.id, '', {image});
  await checkImage(catalog, draft.id, first);
  assert.ok(first.text.includes('[fixture](https://example.org)'));
  await assert.rejects(catalog.image(seed, first.images[0].id), {code:'image_unavailable'});
  const next = await catalog.send(draft.id, 'follow-up', {image});
  assert.equal(next, 'fixture reply 3');
  restored = createCatalog({ expectedIdentity: owner });
  await assert.rejects(restored.image(draft.id, first.images[0].id), {code:'image_unavailable'});
  const history = await restored.history(draft.id);
  assert.equal(history.messages.length, 4);
  assert.equal(history.messages[0].text, '');
  assert.equal(history.messages[2].text, 'follow-up');
  for (const message of history.messages.slice(0, 3)) await checkImage(restored, draft.id, message);
  assert.equal(history.messages[3].text, next);
  await restored.history(seed);
  await assert.rejects(restored.image(draft.id, history.messages[0].images[0].id),
                       {code:'image_unavailable'});
} finally {
  restored?.close();
  catalog.close();
}
"""


def main():
    png = bitmap()
    image = "data:image/png;base64," + base64.b64encode(png).decode()
    original_events = turns.events

    def replies(index):
        answer = {1: "Local ![fixture](attachment.png)",
                  2: f"[fixture](https://example.org) ![image]({image})"}.get(index)
        for name, payload in original_events(index):
            if answer and name == "response.output_text.delta":
                payload["delta"] = answer
            if answer and name == "response.output_item.done":
                payload["item"]["content"][0]["text"] = answer
            yield name, payload

    with patch.object(turns, "events", replies), turns.synthetic_provider(pause_third=False) as (
        port, _, _
    ), install(port, private_home=private_home) as setup:
        _, options, home = setup
        temp = home.parent / "clipboard"
        temp.mkdir()
        options["env"].update(TMP=str(temp), TEMP=str(temp), TMPDIR=str(temp))
        clipboard = temp / f"codex-clipboard-{uuid4()}.png"
        clipboard.write_bytes(png)
        path = options["cwd"] / "attachment.png"
        path.write_bytes(png)
        with app_server(*setup) as desktop:
            seed = desktop.new_thread(ephemeral=False)
            turn = desktop.request("turn/start", threadId=seed, input=[
                {"type": "text", "text": "fixture"},
                {"type": "localImage", "path": str(path)},
                {"type": "localImage", "path": str(clipboard)}
            ])["turn"]
            turns.finish(desktop, seed, turn["id"])
            wait_host(setup, True)
            env = dict(options["env"], DOT_CLIENT=(PLUGIN / "catalog.mjs").as_uri(),
                       DOT_SEED=seed, DOT_BITMAP=image)
            result = subprocess.run(["node", "--input-type=module"], input=CLIENT.encode(),
                                    cwd=options["cwd"], env=env, timeout=50)
            check(result.returncode == 0, "Synthetic media workflow failed")
        wait_host(setup, False)
    print("Workspace and clipboard images, inline reply, image-only draft, follow-up, history and scope OK")


if __name__ == "__main__":
    main()
