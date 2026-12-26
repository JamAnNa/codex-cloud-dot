"""Exercise official App Server client methods with a local, deterministic model fixture.

This is an integration test, not a transport from the MCP plugin to the user's Codex.
"""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from threading import Event, Thread

from fixture import app_server, check, install


def events(index):
    response_id, message_id = f"resp_{index}", f"msg_{index}"
    reply = f"fixture reply {index}"
    item = {"id": message_id, "type": "message", "role": "assistant",
            "content": [], "status": "in_progress"}
    yield "response.created", {"response": {"id": response_id, "status": "in_progress"}}
    yield "response.output_item.added", {"item": item, "output_index": 0}
    yield "response.output_text.delta", {"item_id": message_id, "delta": reply,
                                        "output_index": 0, "content_index": 0}
    item.update(status="completed", content=[{"type": "output_text", "text": reply}])
    yield "response.output_item.done", {"item": item, "output_index": 0}
    yield "response.completed", {"response": {"id": response_id, "status": "completed",
                                               "output": [item]}}


@contextmanager
def synthetic_provider(*, pause_third=True):
    # Deliberately hold the third response open until the test client sends turn/steer.
    waiting, release = Event(), Event()
    count = 0

    class Replies(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            nonlocal count
            if self.path != "/v1/responses" or self.headers.get("Authorization"):
                self.send_error(400)
                return
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4 * 1024 * 1024:
                self.send_error(413)
                return
            self.rfile.read(length)  # Never save or inspect prompt data.
            count += 1
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for kind, fields in events(count):
                data = json.dumps({"type": kind, **fields})
                try:
                    self.wfile.write(f"event: {kind}\ndata: {data}\n\n".encode())
                    self.wfile.flush()
                except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                    # Steering may cancel the first stream and request a new reply.
                    # The test below also checks that the replacement reply is saved.
                    if count == 3 and release.is_set():
                        return
                    raise
                if pause_third and count == 3 and kind == "response.output_text.delta":
                    waiting.set()
                    if not release.wait(15):
                        return

    with HTTPServer(("127.0.0.1", 0), Replies) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield server.server_port, waiting, release
        finally:
            release.set()
            server.shutdown()
            worker.join(timeout=2)


def text(value):
    return [{"type": "text", "text": value}]


def start(client, thread, prompt):
    turn = client.request("turn/start", threadId=thread, input=text(prompt))["turn"]
    return turn["id"]


def finish(client, thread, turn):
    reply = client.wait("turn/completed", lambda p: p["threadId"] == thread
                       and p["turn"]["id"] == turn)
    check(reply["turn"]["status"] == "completed", "Synthetic turn did not complete")


def resume(client, thread):
    response = client.request("thread/resume", threadId=thread, excludeTurns=True)
    check(response["thread"]["id"] == thread and response["modelProvider"] == "fixture",
          "Resumed a different conversation or model provider")


def transcript(client, thread):
    result = client.request("thread/turns/list", threadId=thread, itemsView="full",
                            sortDirection="asc")
    return result["data"]


def main():
    with synthetic_provider() as (port, waiting, release), install(port) as setup:
        with app_server(*setup) as first:
            thread = first.new_thread(ephemeral=False)
            initial = start(first, thread, "first request")
            finish(first, thread, initial)
            print("First synthetic conversation saved", flush=True)
        with app_server(*setup) as second:
            resume(second, thread)
            followup = start(second, thread, "follow up")
            finish(second, thread, followup)
            turns = transcript(second, thread)
            check([t["id"] for t in turns] == [initial, followup], "Turn history changed")
            print("Client restart and continuation on the original thread OK", flush=True)
            active = start(second, thread, "request in progress")
            try:
                check(waiting.wait(10), "No stream from the synthetic provider")
                delta = second.wait("item/agentMessage/delta", lambda p:
                                    p["threadId"] == thread and p["turnId"] == active)
                check(delta["delta"] == "fixture reply 3", "Unexpected streamed text")
                result = second.request("turn/steer", threadId=thread, expectedTurnId=active,
                                        input=text("additional instruction"))
                check(result["turnId"] == active, "Steering created a different turn")
            finally:
                release.set()
            finish(second, thread, active)
        with app_server(*setup) as last:
            resume(last, thread)
            turns = transcript(last, thread)
            check([t["id"] for t in turns] == [initial, followup, active], "Duplicate turn")
            inputs = [part["text"] for turn in turns for item in turn["items"]
                      if item["type"] == "userMessage" for part in item["content"]
                      if part["type"] == "text"]
            check(inputs == ["first request", "follow up", "request in progress",
                             "additional instruction"], "Unexpected saved user inputs")
            answers = [[item["text"] for item in turn["items"]
                        if item["type"] == "agentMessage"] for turn in turns]
            check(answers[:2] == [["fixture reply 1"], ["fixture reply 2"]]
                  and answers[2][-1:] == ["fixture reply 4"], "Final replies did not survive resume")
            print("Stream, in-flight steering and single delivery in saved history OK")


if __name__ == "__main__":
    main()
