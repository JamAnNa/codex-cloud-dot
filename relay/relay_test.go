package main

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const testOrigin = "https://dot.example.com"

var testRoom = strings.Repeat("A", 43)

func serve(t *testing.T, s *relay) string {
	t.Helper()
	server := httptest.NewServer(s)
	t.Cleanup(server.Close)
	return "ws" + strings.TrimPrefix(server.URL, "http") + "/ws"
}

func dial(t *testing.T, url string, headers http.Header) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.DefaultDialer.Dial(url, headers)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return c
}

func denied(t *testing.T, url string, headers http.Header, status int) {
	t.Helper()
	c, res, err := websocket.DefaultDialer.Dial(url, headers)
	if c != nil {
		c.Close()
	}
	if res == nil || err == nil {
		t.Fatalf("expected HTTP %d, got %v", status, err)
	}
	defer res.Body.Close()
	if res.StatusCode != status {
		t.Fatalf("expected HTTP %d, got %v", status, res.StatusCode)
	}
}

func send(t *testing.T, c *websocket.Conn, kind int, data []byte) {
	t.Helper()
	if err := c.WriteMessage(kind, data); err != nil {
		t.Fatal(err)
	}
}

func join(role, id string) []byte {
	return []byte(fmt.Sprintf(`{"type":"join","role":"%s","room":"%s"}`, role, id))
}

func expect(t *testing.T, c *websocket.Conn, kind int, data []byte) {
	t.Helper()
	k, b, err := c.ReadMessage()
	if err != nil || k != kind || !bytes.Equal(b, data) {
		t.Fatalf("expected type %d, %d bytes, got type %d, %d bytes, err %v", kind, len(data), k, len(b), err)
	}
}

func peer(t *testing.T, c *websocket.Conn, online bool) {
	t.Helper()
	expect(t, c, websocket.TextMessage, []byte(fmt.Sprintf(`{"type":"peer","online":%t}`, online)))
}

func closed(t *testing.T, c *websocket.Conn, code int) {
	t.Helper()
	_, _, err := c.ReadMessage()
	if !websocket.IsCloseError(err, code) {
		t.Fatalf("expected close %d, got %v", code, err)
	}
}

func waitEmpty(t *testing.T, s *relay) {
	t.Helper()
	end := time.Now().Add(3 * time.Second)
	for time.Now().Before(end) {
		s.mu.Lock()
		empty := len(s.rooms) == 0 && len(s.slots) == 0
		s.mu.Unlock()
		if empty {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("room or connection slot still in use")
}

func TestHTTPAndOrigin(t *testing.T) {
	s := newRelay(testOrigin)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest("GET", "/api/health", nil))
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/json" || w.Body.String() != `{"ok":true}` {
		t.Fatal("unexpected health response")
	}
	for _, req := range []*http.Request{
		httptest.NewRequest("POST", "/ws", nil), httptest.NewRequest("GET", "/", nil),
		httptest.NewRequest("GET", "/ws?room=ignored", nil), httptest.NewRequest("HEAD", "/api/health", nil),
	} {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		if w.Code != 404 {
			t.Fatalf("expected 404, got %d", w.Code)
		}
	}
	url := serve(t, s)
	for _, values := range [][]string{{"null"}, {"http://dot.example.com"}, {testOrigin + ".invalid"}, {testOrigin, testOrigin}} {
		denied(t, url, http.Header{"Origin": values}, 403)
	}
	withoutOrigin := serve(t, newRelay(""))
	denied(t, withoutOrigin, http.Header{"Origin": {testOrigin}}, 403)
	dial(t, withoutOrigin, nil)
}

func TestPresenceIsolationForwardAndReconnect(t *testing.T) {
	s := newRelay(testOrigin)
	url := serve(t, s)
	desktop := dial(t, url, nil)
	send(t, desktop, websocket.TextMessage, join("desktop", testRoom))
	peer(t, desktop, false)

	isolated := dial(t, url, nil)
	send(t, isolated, websocket.TextMessage, join("phone", strings.Repeat("_-", 21)+"A"))
	peer(t, isolated, false)

	phone := dial(t, url, http.Header{"Origin": {testOrigin}})
	// Pong confirms the unpaired message was consumed before the phone joins.
	send(t, desktop, websocket.BinaryMessage, bytes.Repeat([]byte{7}, 32))
	desktop.SetPongHandler(func(string) error {
		return phone.WriteMessage(websocket.TextMessage, join("phone", testRoom))
	})
	send(t, desktop, websocket.PingMessage, nil)
	peer(t, desktop, true)
	peer(t, phone, true)
	desktop.SetPongHandler(nil)

	for _, role := range []string{"desktop", "phone"} {
		duplicate := dial(t, url, nil)
		send(t, duplicate, websocket.TextMessage, join(role, testRoom))
		closed(t, duplicate, 4009)
	}
	minimum := bytes.Repeat([]byte{0, 255}, 14)
	maximum := bytes.Repeat([]byte{0, 128, 255, 1}, 16384)
	send(t, desktop, websocket.BinaryMessage, maximum)
	send(t, phone, websocket.BinaryMessage, minimum)
	expect(t, phone, websocket.BinaryMessage, maximum)
	expect(t, desktop, websocket.BinaryMessage, minimum)

	phone.Close()
	peer(t, desktop, false)
	replacement := dial(t, url, nil)
	send(t, replacement, websocket.TextMessage, join("phone", testRoom))
	peer(t, replacement, true)
	peer(t, desktop, true)
	desktop.Close()
	peer(t, replacement, false)
	replacement.Close()
	isolated.Close()
	waitEmpty(t, s)
}

func TestInvalidFrames(t *testing.T) {
	s := newRelay("")
	url := serve(t, s)
	valid := join("phone", testRoom)
	for _, tc := range []struct {
		joined bool
		kind   int
		body   []byte
		code   int
	}{
		{false, websocket.BinaryMessage, valid, 1008},
		{false, websocket.TextMessage, []byte("bad json"), 1008},
		{false, websocket.TextMessage, join("unknown", testRoom), 1008},
		{false, websocket.TextMessage, join("phone", testRoom[:42]), 1008},
		{false, websocket.TextMessage, join("phone", testRoom[:42]+"="), 1008},
		{false, websocket.TextMessage, append(valid, []byte("{}")...), 1008},
		{false, websocket.TextMessage, bytes.Replace(valid, []byte("{"), []byte(`{"type":"join",`), 1), 1008},
		{false, websocket.TextMessage, bytes.Replace(valid, []byte("{"), []byte(`{"extra":"",`), 1), 1008},
		{false, websocket.TextMessage, make([]byte, 257), 1009},
		{true, websocket.TextMessage, valid, 1008},
		{true, websocket.BinaryMessage, make([]byte, 27), 1008},
		{true, websocket.BinaryMessage, make([]byte, 65537), 1009},
	} {
		c := dial(t, url, nil)
		if tc.joined {
			send(t, c, websocket.TextMessage, valid)
			peer(t, c, false)
		}
		send(t, c, tc.kind, tc.body)
		closed(t, c, tc.code)
		waitEmpty(t, s)
	}
}

func TestJoinDeadlineAndCapacity(t *testing.T) {
	s := newRelay("")
	s.slots = make(chan struct{}, 1)
	s.joinTimeout = 300 * time.Millisecond
	url := serve(t, s)
	idle := dial(t, url, nil)
	denied(t, url, nil, 503)
	send(t, idle, websocket.PongMessage, nil)
	waitEmpty(t, s)
	next := dial(t, url, nil)
	send(t, next, websocket.TextMessage, join("desktop", testRoom))
	peer(t, next, false)
}

func TestHeartbeatReclaimsUnresponsivePeer(t *testing.T) {
	s := newRelay("")
	s.pingInterval = 25 * time.Millisecond
	s.pongTimeout = 400 * time.Millisecond
	url := serve(t, s)
	desktop := dial(t, url, nil)
	send(t, desktop, websocket.TextMessage, join("desktop", testRoom))
	peer(t, desktop, false)
	phone := dial(t, url, nil)
	send(t, phone, websocket.TextMessage, join("phone", testRoom))
	peer(t, phone, true)
	peer(t, desktop, true)
	// Only desktop keeps reading and answering pings.
	peer(t, desktop, false)
	desktop.Close()
	waitEmpty(t, s)
}

func TestConnectionRateLimit(t *testing.T) {
	s := newRelay("")
	s.messageRate = 1
	url := serve(t, s)
	desktop, phone := dial(t, url, nil), dial(t, url, nil)
	send(t, desktop, websocket.TextMessage, join("desktop", testRoom))
	peer(t, desktop, false)
	send(t, phone, websocket.TextMessage, join("phone", testRoom))
	peer(t, phone, true)
	peer(t, desktop, true)
	data := make([]byte, 28)
	send(t, desktop, websocket.BinaryMessage, data)
	send(t, phone, websocket.BinaryMessage, data)
	expect(t, desktop, websocket.BinaryMessage, data)
	expect(t, phone, websocket.BinaryMessage, data)
	send(t, phone, websocket.BinaryMessage, data)
	closed(t, phone, 1008)
	peer(t, desktop, false)
	desktop.Close()
	waitEmpty(t, s)
}
