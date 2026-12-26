"""Isolated, local Codex approval fixture. Never approve a command or access a user profile."""

from contextlib import contextmanager
import json
import subprocess
from unittest.mock import patch

from fixture import PLUGIN, app_server, check, install, wait_host
from verify_conversation import private_home
import verify_threads as fixture_turns


def approval_events(index):
    if index != 2:
        yield from normal_events(index)
        return
    # Only the second model response requests a harmless read of the fixture's cwd.
    item = {"type": "function_call", "id": "fc_fixture", "call_id": "test_call",
            "name": "exec_command", "arguments": json.dumps({
                "cmd": "Get-Location | Select-Object -Property Path"
            })}
    yield "response.created", {"response": {"id": "resp_2", "status": "in_progress"}}
    yield "response.output_item.added", {"item": item, "output_index": 0}
    yield "response.output_item.done", {"item": item, "output_index": 0}
    yield "response.completed", {"response": {"id": "resp_2", "status": "completed",
                                              "output": [item]}}


normal_events = fixture_turns.events


@contextmanager
def approval_thread():
    """Yield (setup, thread_id) for a single client turn in a fresh shared host."""
    with patch.object(fixture_turns, "events", approval_events), fixture_turns.synthetic_provider(
        pause_third=False
    ) as (port, _, _), install(port, private_home=private_home) as setup:
        with app_server(*setup) as first:
            thread = first.new_thread(ephemeral=False)
            fixture_turns.finish(first, thread, fixture_turns.start(first, thread, "synthetic seed"))
            wait_host(setup, True)
        wait_host(setup, False)
        with app_server(*setup) as desktop:
            desktop.new_thread()
            wait_host(setup, True)
            yield setup, thread
        wait_host(setup, False)
        with app_server(*setup) as reader:
            fixture_turns.resume(reader, thread)
            turns = fixture_turns.transcript(reader, thread)
            check(len(turns) == 2, "Unexpected synthetic turn count")
            commands = [item for item in turns[-1]["items"] if item["type"] == "commandExecution"]
            check(len(commands) == 1 and commands[0]["status"] == "declined",
                  "Expected one declined fixture command")
        wait_host(setup, False)


CLIENT = """
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
const { sendTurn } = await import(process.env.DOT_CLIENT);
const statuses = [], reviews = [];
const answer = await sendTurn(process.env.DOT_THREAD, readFileSync(0, 'utf8'), {
  signal: AbortSignal.timeout(16000),
  onStatus: status => statuses.push(status),
  onApproval: async (details, signal) => {
    reviews.push({ details, signal });
    return 'decline';
  }
});
if (answer !== 'fixture reply 3' || !statuses.includes('approval_required') ||
    reviews.length !== 1 || !reviews[0].signal.aborted ||
    reviews[0].details.kind !== 'command' ||
    !reviews[0].details.command.includes('Get-Location') ||
    relative(process.cwd(), reviews[0].details.cwd)) process.exitCode = 2;
"""


def main():
    with approval_thread() as (setup, thread):
        _, opts, _ = setup
        env = dict(opts["env"], DOT_CLIENT=(PLUGIN / "conversation.mjs").as_uri(), DOT_THREAD=thread)
        result = subprocess.run(["node", "--input-type=module", "-e", CLIENT], env=env,
                                cwd=opts["cwd"], input=b"synthetic approval probe",
                                capture_output=True, timeout=20)
        check(result.returncode == 0, "Missing fixture approval, resolution or final reply")
    print("Approval received, declined once, dismissed and verified in isolated saved turn")


if __name__ == "__main__":
    main()
