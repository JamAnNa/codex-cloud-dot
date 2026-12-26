using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

// Test fixture only. Each client sends fixed synthetic messages to the same isolated host.
public static class SyncTest {
    private sealed class Peer : IDisposable {
        readonly ClientWebSocket ws = new ClientWebSocket();
        readonly HttpMessageInvoker http;
        readonly Queue<JsonElement> notifications = new Queue<JsonElement>();
        readonly CancellationToken ct;
        int next;

        public Peer(string path, CancellationToken token) {
            ct = token;
            // Always use this test's private Unix socket. Never bind or dial a TCP port.
            var endpoint = new UnixDomainSocketEndPoint(path);
            http = new HttpMessageInvoker(new SocketsHttpHandler {
                UseProxy = false,
                AllowAutoRedirect = false,
                ConnectCallback = async (_, cancel) => {
                    var s = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                    try {
                        await s.ConnectAsync(endpoint, cancel);
                        return new NetworkStream(s, true);
                    } catch { s.Dispose(); throw; }
                }
            });
        }

        async Task Send(object frame) {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(frame);
            await ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, ct);
        }

        async Task<JsonElement> Read() {
            var buf = new byte[8192];
            using var msg = new MemoryStream();
            WebSocketReceiveResult part;
            do {
                part = await ws.ReceiveAsync(new ArraySegment<byte>(buf), ct);
                if (part.MessageType != WebSocketMessageType.Text || msg.Length + part.Count > 8_388_608)
                    throw new Exception("Unexpected App Server message");
                msg.Write(buf, 0, part.Count);
            } while (!part.EndOfMessage);
            return JsonSerializer.Deserialize<JsonElement>(msg.ToArray());
        }

        public async Task<JsonElement> Call(string method, object args) {
            int id = ++next;
            await Send(new { jsonrpc="2.0", method, id, @params=args });
            while (true) {
                var m = await Read();
                if (!m.TryGetProperty("id", out var n)) {
                    notifications.Enqueue(m);
                    continue;
                }
                if (m.TryGetProperty("method", out _) || n.GetInt32()!=id)
                    throw new Exception("Unexpected host request or response");
                if (m.TryGetProperty("error", out var e))
                    throw new Exception(method + " failed: " + e.GetProperty("code"));
                return m.GetProperty("result");
            }
        }

        public async Task Init(string tag, string home) {
            await ws.ConnectAsync(new Uri("ws://localhost/"), http, ct);
            var hello = await Call("initialize", new {clientInfo=new {name=tag, version="1.0"}});
            if (!String.Equals(hello.GetProperty("codexHome").GetString(), home, StringComparison.OrdinalIgnoreCase))
                throw new Exception("Wrong test profile");
            await Send(new {jsonrpc="2.0", method="initialized", @params=new {}});
        }

        public async Task<string> Start(string thread, string text) {
            var reply = await Call("turn/start", new {threadId=thread,input=new[] {new {type="text",text}}});
            return reply.GetProperty("turn").GetProperty("id").GetString();
        }

        public async Task<JsonElement> Status(string thread) {
            var reply = await Call("mcpServer/tool/call", new {
                threadId=thread, server="cloud_dot", tool="cloud_dot_status", arguments=new {}
            });
            var status = reply.GetProperty("structuredContent");
            if (status.GetProperty("localHost").GetString() != "ready")
                throw new Exception("The local host is unavailable");
            return status;
        }

        public async Task<string> WaitForReply(string thread, string turn, string expected) {
            string output = "";
            while (true) {
                var m = notifications.Count > 0 ? notifications.Dequeue() : await Read();
                if (m.TryGetProperty("id", out _)) throw new Exception("Unexpected approval request");
                var method = m.GetProperty("method").GetString();
                if (method != "item/agentMessage/delta" && method != "turn/completed") continue;
                var p = m.GetProperty("params");
                if (p.GetProperty("threadId").GetString() != thread) continue;
                if (method == "item/agentMessage/delta") {
                    turn ??= p.GetProperty("turnId").GetString();
                    if (p.GetProperty("turnId").GetString()==turn) output += p.GetProperty("delta").GetString();
                    continue;
                }
                var result = p.GetProperty("turn");
                if (result.GetProperty("id").GetString()!=turn) continue;
                if (result.GetProperty("status").GetString()!="completed" || output!=expected)
                    throw new Exception("Reply differed between clients");
                return turn;
            }
        }
        public void Dispose() { ws.Dispose(); http.Dispose(); }
    }

    public static async Task Run(string path, string home, string dir, int idle) {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(22 + idle));
        using var a = new Peer(path,limit.Token);
        using var b = new Peer(path,limit.Token);
        await a.Init("cloud_dot_fixture_a",home);
        await b.Init("cloud_dot_fixture_b",home);
        Console.WriteLine("Two fixture clients connected");
        var started = await a.Call("thread/start",new {cwd=dir, sandbox="read-only"});
        if (started.GetProperty("modelProvider").GetString()!="fixture") throw new Exception("Wrong provider");
        var thread = started.GetProperty("thread").GetProperty("id").GetString();
        var first = await a.Start(thread, "fixture: first message");
        await a.WaitForReply(thread, first, "fixture reply 1");
        var resumed = await b.Call("thread/resume",new {threadId=thread, excludeTurns=true});
        if (resumed.GetProperty("thread").GetProperty("id").GetString()!=thread)
            throw new Exception("Mismatched thread");
        Console.WriteLine("Second client resumed first client's conversation");
        var second = await b.Start(thread, "fixture: follow up");
        await Task.WhenAll(a.WaitForReply(thread, second, "fixture reply 2"),
                           b.WaitForReply(thread, second, "fixture reply 2"));
        Console.WriteLine("Same thread, same turn, live reply and completion on both clients OK");
        var before = await a.Status(thread);
        Console.WriteLine($"Idle for {idle}s with no polling");
        await Task.Delay(TimeSpan.FromSeconds(idle), limit.Token);

        // The only input now is a local tool call. Neither test client starts a third turn.
        var wake = new {
            threadId=thread, server="cloud_dot", tool="cloud_dot_wake_test",
            arguments=new {confirm=true, requestId=before.GetProperty("nextRequestId").GetString()}
        };
        var scheduled = await Task.WhenAll(a.Call("mcpServer/tool/call", wake),
                                           b.Call("mcpServer/tool/call", wake));
        foreach (var response in scheduled)
            if (response.TryGetProperty("isError", out var fault) && fault.GetBoolean())
                throw new Exception("Wake test was rejected");
        var probe = scheduled[0].GetProperty("structuredContent");
        if (probe.GetProperty("state").GetString()!="scheduled") throw new Exception("Expected scheduled state");
        if (scheduled[1].GetProperty("structuredContent").GetProperty("code").GetString()!=probe.GetProperty("code").GetString())
            throw new Exception("Duplicate wake scheduled");
        Console.WriteLine("Waiting for the installed plugin to wake the idle conversation");
        var replies = await Task.WhenAll(a.WaitForReply(thread, null, "fixture reply 3"),
                                        b.WaitForReply(thread, null, "fixture reply 3"));
        if (replies[0]==second || replies[0]!=replies[1]) throw new Exception("Different wake turns");
        var history = await b.Call("thread/turns/list",new {threadId=thread, itemsView="full", sortDirection="asc"});
        var turns = history.GetProperty("data");
        if (turns.GetArrayLength()!=3 || turns[2].GetProperty("id").GetString()!=replies[0])
            throw new Exception("Wake did not result in exactly one new turn");
        var code = probe.GetProperty("code").GetString();
        int matches = 0;
        foreach (var item in turns[2].GetProperty("items").EnumerateArray()) {
            if (item.GetProperty("type").GetString() != "userMessage") continue;
            foreach (var part in item.GetProperty("content").EnumerateArray()) {
                if (part.GetProperty("text").GetString().Contains(code)) matches++;
            }
        }
        if (matches!=1) throw new Exception("Wake code was missing or repeated");
        var after = await a.Status(thread);
        if (after.GetProperty("startedAt").GetString()!=before.GetProperty("startedAt").GetString())
            throw new Exception("Connector restarted while idle");
        var replay = await b.Call("mcpServer/tool/call", wake);
        var receipt = replay.GetProperty("structuredContent");
        if (receipt.GetProperty("code").GetString()!=code || receipt.GetProperty("state").GetString()=="scheduled")
            throw new Exception("Replaying an acknowledged request scheduled another wake");
        Console.WriteLine("Plugin wake verified: one matching input, one new turn, both clients saw the reply");
    }
}
