package main

import (
	"bytes"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"os"
	"regexp"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	maxConnections = 256
	writeTimeout   = 5 * time.Second
	roleTaken      = 4009
)

func main() {
	server := &http.Server{
		Addr:              ":8080",
		Handler:           newRelay(os.Getenv("DOT_ORIGIN")),
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    8192,
		// net/http can include peer addresses in its diagnostic output.
		ErrorLog: log.New(io.Discard, "", 0),
	}
	if server.ListenAndServe() != nil {
		os.Exit(1)
	}
}

type relay struct {
	upgrade      websocket.Upgrader
	slots        chan struct{}
	joinTimeout  time.Duration
	pingInterval time.Duration
	pongTimeout  time.Duration
	messageRate  float64

	mu    sync.Mutex
	rooms map[string]*room
}

func newRelay(origin string) *relay {
	return &relay{
		upgrade: websocket.Upgrader{
			HandshakeTimeout: 5 * time.Second,
			CheckOrigin: func(r *http.Request) bool {
				values := r.Header.Values("Origin")
				return len(values) == 0 || (len(values) == 1 && origin != "" && values[0] == origin)
			},
		},
		slots:        make(chan struct{}, maxConnections),
		joinTimeout:  5 * time.Second,
		pingInterval: 20 * time.Second,
		pongTimeout:  50 * time.Second,
		messageRate:  64,
		rooms:        make(map[string]*room),
	}
}

func (s *relay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.URL.ForceQuery {
		http.NotFound(w, r)
		return
	}
	switch r.URL.EscapedPath() {
	case "/api/health":
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	case "/ws":
		select {
		case s.slots <- struct{}{}:
			defer func() { <-s.slots }()
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		conn, err := s.upgrade.Upgrade(w, r, nil)
		if err == nil {
			defer conn.Close()
			s.serveConn(conn)
		}
	default:
		http.NotFound(w, r)
	}
}

var roomPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// Only a join envelope is interpreted. Reject extra, duplicate or ambiguous keys.
func parseJoin(body []byte) (string, int, bool) {
	dec := json.NewDecoder(bytes.NewReader(body))
	if token, err := dec.Token(); err != nil || token != json.Delim('{') {
		return "", 0, false
	}
	fields := make(map[string]string, 3)
	for dec.More() {
		key, err := dec.Token()
		name, ok := key.(string)
		if _, duplicate := fields[name]; err != nil || !ok || duplicate || len(fields) == 3 {
			return "", 0, false
		}
		var value string
		if dec.Decode(&value) != nil {
			return "", 0, false
		}
		fields[name] = value
	}
	if token, err := dec.Token(); err != nil || token != json.Delim('}') {
		return "", 0, false
	}
	if _, err := dec.Token(); err != io.EOF || fields["type"] != "join" || !roomPattern.MatchString(fields["room"]) {
		return "", 0, false
	}
	switch fields["role"] {
	case "desktop":
		return fields["room"], 0, true
	case "phone":
		return fields["room"], 1, true
	default:
		return "", 0, false
	}
}

func reject(conn *websocket.Conn, code int) {
	_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, ""), time.Now().Add(writeTimeout))
}

func (s *relay) serveConn(conn *websocket.Conn) {
	conn.SetReadLimit(256)
	if conn.SetReadDeadline(time.Now().Add(s.joinTimeout)) != nil {
		return
	}
	// The read loop also invokes ping/pong handlers, so one budget covers all three.
	tokens, last := s.messageRate, time.Now()
	allow := func() bool {
		now := time.Now()
		tokens = min(s.messageRate, tokens+now.Sub(last).Seconds()*s.messageRate)
		last = now
		if tokens < 1 {
			reject(conn, websocket.ClosePolicyViolation)
			return false
		}
		tokens--
		return true
	}
	conn.SetPingHandler(func(data string) error {
		if !allow() {
			return websocket.ErrCloseSent
		}
		return conn.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(writeTimeout))
	})
	joined := false
	conn.SetPongHandler(func(string) error {
		if !allow() {
			return websocket.ErrCloseSent
		}
		if !joined {
			return nil // Pre-join pongs must not extend the join deadline.
		}
		return conn.SetReadDeadline(time.Now().Add(s.pongTimeout))
	})
	kind, body, err := conn.ReadMessage()
	if err != nil {
		return
	}
	if kind != websocket.TextMessage {
		reject(conn, websocket.ClosePolicyViolation)
		return
	}
	id, role, ok := parseJoin(body)
	if !ok {
		reject(conn, websocket.ClosePolicyViolation)
		return
	}
	room := s.acquire(id)
	defer s.release(id, room)
	if !room.join(role, conn) {
		return
	}
	defer room.leave(role)
	joined = true
	conn.SetReadLimit(65536)
	if conn.SetReadDeadline(time.Now().Add(s.pongTimeout)) != nil {
		return
	}
	done := make(chan struct{})
	defer close(done)
	go s.heartbeat(conn, done)
	for {
		kind, data, err := conn.ReadMessage()
		if err != nil || !allow() {
			return
		}
		if kind != websocket.BinaryMessage || len(data) < 28 {
			reject(conn, websocket.ClosePolicyViolation)
			return
		}
		room.forward(role, data)
	}
}

func (s *relay) heartbeat(conn *websocket.Conn, done <-chan struct{}) {
	ticker := time.NewTicker(s.pingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			if conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout)) != nil {
				_ = conn.Close()
				return
			}
		}
	}
}
