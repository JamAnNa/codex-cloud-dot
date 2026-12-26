"""Run the plugin's one-turn client against a private Codex host and synthetic model."""

from concurrent.futures import ThreadPoolExecutor
import os
import shutil
import subprocess

from fixture import PLUGIN, app_server, check, install, wait_host
from verify_sync import PRIVATE_DIR
from verify_threads import synthetic_provider, start, finish, resume, transcript


def private_home(directory):
    if os.name != "nt":
        directory.mkdir(mode=0o700)
        return
    subprocess.run([shutil.which("pwsh"), "-NoProfile", "-NonInteractive", "-Command", PRIVATE_DIR],
                   check=True, timeout=10, env={**os.environ, "DOT_SOCKET_DIR": str(directory)})


CLIENT = """
import { readFileSync } from 'node:fs';
const { sendTurn } = await import(process.env.DOT_CLIENT);
const statuses = [];
try {
  const answer = await sendTurn(process.env.DOT_THREAD, readFileSync(0, 'utf8'), {
    signal: AbortSignal.timeout(16000),
    onStatus: status => statuses.push(status)
  });
  if (answer !== process.env.DOT_EXPECTED_REPLY || statuses.join() !== 'running') process.exitCode = 2;
  else console.log('ok');
} catch (e) {
  console.log(e.code ?? 'unknown');
}
"""


def attempt(setup, thread, message, expected, reply=""):
    _, options, _ = setup
    env = dict(options["env"], DOT_CLIENT=(PLUGIN / "conversation.mjs").as_uri(),
               DOT_EXPECTED_REPLY=reply, DOT_THREAD=thread)
    result = subprocess.run(["node", "--input-type=module", "-e", CLIENT],
                            env=env, cwd=options["cwd"], input=message.encode("utf-8"),
                            capture_output=True, timeout=20)
    check(result.returncode == 0 and result.stdout.strip() == expected.encode(),
          f"Unexpected result from isolated client ({result.returncode}, expected {expected})")


def main():
    message = "合成测试\n再问一次 🟢"
    with synthetic_provider() as (port, waiting, release), install(
        port, private_home=private_home
    ) as setup:
        with app_server(*setup) as desktop:
            thread = desktop.new_thread(ephemeral=False)
            finish(desktop, thread, start(desktop, thread, "prior synthetic question"))
            wait_host(setup, True)
            attempt(setup, thread, message, "thread_in_use")
            check(len(transcript(desktop, thread)) == 1, "Sent while another writer owned the thread")
            print("Independent active writer detected without submitting input", flush=True)
        wait_host(setup, False)
        with app_server(*setup) as desktop:
            desktop.new_thread()
            wait_host(setup, True)
            attempt(setup, thread, message, "ok", "fixture reply 2")
            print("Shared host resumed one thread and returned only the new final text", flush=True)
            with ThreadPoolExecutor(max_workers=1) as worker:
                active = worker.submit(attempt, setup, thread, "held turn", "ok", "fixture reply 3")
                try:
                    check(waiting.wait(10), "No active synthetic turn")
                    attempt(setup, thread, "must not steer", "thread_busy")
                finally:
                    release.set()
                active.result()
            print("Busy thread rejected a second input without steering", flush=True)
        wait_host(setup, False)
        with app_server(*setup) as desktop:
            resume(desktop, thread)
            turns = transcript(desktop, thread)
            check(len(turns) == 3, "Unexpected turn count")
            inputs = [part["text"] for turn in turns[1:] for item in turn["items"]
                      if item["type"] == "userMessage"
                      for part in item["content"] if part["type"] == "text"]
            check(inputs == [message, "held turn"], "Incorrect saved input")
            print("Unicode multiline input persisted exactly once")


if __name__ == "__main__":
    main()
