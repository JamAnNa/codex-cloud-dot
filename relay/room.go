package main

import (
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type room struct {
	// Count pending joins as well as live connections under relay.mu.
	refs int
	// Serialize presence changes and data writes only within this room.
	// No network write holds relay.mu or queues messages for a later peer.
	mu    sync.Mutex
	peers [2]*websocket.Conn
}

func (s *relay) acquire(id string) *room {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.rooms[id]
	if r == nil {
		r = &room{}
		s.rooms[id] = r
	}
	r.refs++
	return r
}

func (s *relay) release(id string, r *room) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r.refs--
	if r.refs == 0 {
		delete(s.rooms, id)
	}
}

func write(conn *websocket.Conn, kind int, data []byte) bool {
	if conn.SetWriteDeadline(time.Now().Add(writeTimeout)) != nil || conn.WriteMessage(kind, data) != nil {
		_ = conn.Close() // Wake its read loop and announce the disconnection.
		return false
	}
	return true
}

func notify(conn *websocket.Conn, online bool) bool {
	if online {
		return write(conn, websocket.TextMessage, []byte(`{"type":"peer","online":true}`))
	}
	return write(conn, websocket.TextMessage, []byte(`{"type":"peer","online":false}`))
}

func (r *room) join(role int, conn *websocket.Conn) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.peers[role] != nil {
		reject(conn, roleTaken)
		return false
	}
	other := r.peers[1-role]
	if !notify(conn, other != nil) {
		return false
	}
	r.peers[role] = conn
	if other != nil {
		notify(other, true)
	}
	return true
}

func (r *room) leave(role int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.peers[role] = nil
	if other := r.peers[1-role]; other != nil {
		notify(other, false)
	}
}

func (r *room) forward(role int, data []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if other := r.peers[1-role]; other != nil {
		write(other, websocket.BinaryMessage, data)
	}
}
