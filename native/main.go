package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"runtime/debug"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	minFrame = 28
	maxFrame = 65536
	maxLine  = 90 << 10
)

var (
	tokenShape = regexp.MustCompile("^[a-zA-Z0-9_-]{43}$")
	nameShape  = regexp.MustCompile("^dot-[0-9a-f]{16}$")
	keyShape   = regexp.MustCompile("^[A-Za-z0-9_.-]+$")
)

type command struct {
	Type       string
	ControlURL string
	AuthKey    string
	Hostname   string
	PeerIP     string
	Token      string
	Port       uint16
	Data       string
}

func decodeCommand(line []byte) (c command, ok bool) {
	d := json.NewDecoder(bytes.NewReader(line))
	d.DisallowUnknownFields()
	if d.Decode(&c) != nil || d.Decode(new(any)) != io.EOF {
		return command{}, false
	}
	return c, true
}

func (c command) peer() (netip.Addr, bool) {
	ip, err := netip.ParseAddr(c.PeerIP)
	if err != nil || ip.Zone() != "" || !ip.IsGlobalUnicast() || ip.IsLoopback() || ip.Is4In6() {
		return netip.Addr{}, false
	}
	u, err := url.Parse(c.ControlURL)
	if err != nil || len(c.ControlURL) > 2048 || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.Contains(c.ControlURL, "#") {
		return ip, false
	}
	if u.Scheme != "https" {
		addr, _ := netip.ParseAddr(u.Hostname())
		if u.Scheme != "http" || !(addr.IsLoopback() || u.Hostname() == "localhost") {
			return ip, false
		}
	}
	return ip, c.Type == "start" && c.Port != 0 && nameShape.MatchString(c.Hostname) && tokenShape.MatchString(c.Token) && len(c.AuthKey) <= 1024 && keyShape.MatchString(c.AuthKey) && c.Data == ""
}

type event struct {
	Type   string `json:"type"`
	IP     string `json:"ip,omitempty"`
	Direct *bool  `json:"direct,omitempty"`
	Data   []byte `json:"data,omitempty"`
}

type sink struct {
	mu     sync.Mutex
	encode *json.Encoder
}

func (s *sink) emit(e event) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.encode.Encode(e) == nil
}

// Only the framed desktop/phone ciphertext is accepted here. There is no
// generic TCP destination, command execution, credential or logging interface.
func readFrame(r io.Reader) ([]byte, error) {
	var buf [4]byte
	if _, err := io.ReadFull(r, buf[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(buf[:])
	if n < minFrame || n > maxFrame {
		return nil, io.ErrUnexpectedEOF
	}
	data := make([]byte, n)
	_, err := io.ReadFull(r, data)
	return data, err
}
func writeAll(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		if n <= 0 || n > len(data) {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}
func writeFrame(w io.Writer, data []byte) error {
	if len(data) < minFrame || len(data) > maxFrame {
		return io.ErrShortBuffer
	}
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], uint32(len(data)))
	if err := writeAll(w, b[:]); err != nil {
		return err
	}
	return writeAll(w, data)
}

func acceptPeer(ctx context.Context, ln net.Listener, peer netip.Addr, token string) net.Conn {
	closeListener := sync.OnceFunc(func() { ln.Close() })
	stop := context.AfterFunc(ctx, closeListener)
	defer stop()
	defer closeListener()
	for ctx.Err() == nil {
		conn, err := ln.Accept()
		if err != nil {
			return nil
		}
		src, e := netip.ParseAddrPort(conn.RemoteAddr().String())
		if e != nil || src.Addr().Unmap() != peer {
			conn.Close()
			continue
		}
		stopAuth := context.AfterFunc(ctx, func() { conn.Close() })
		var challenge [43]byte
		deadline := conn.SetDeadline(time.Now().Add(5 * time.Second))
		if deadline == nil {
			_, e = io.ReadFull(conn, challenge[:])
		}
		valid := deadline == nil && e == nil && subtle.ConstantTimeCompare(challenge[:], []byte(token)) == 1
		clear(challenge[:])
		if valid && writeAll(conn, []byte("OK")) == nil && conn.SetDeadline(time.Time{}) == nil && stopAuth() && ctx.Err() == nil {
			return conn
		}
		stopAuth()
		conn.Close()
	}
	return nil
}

// Keep bounded queues. A producer that ignores backpressure triggers ordinary
// transport failure and recovery on the paired, end-to-end encrypted relay.
func readParent(scan *bufio.Scanner, queue chan<- []byte, cancel context.CancelFunc) {
	defer cancel()
	for scan.Scan() {
		c, ok := decodeCommand(scan.Bytes())
		if !ok || c.Type != "frame" || c.Token != "" || c.Hostname != "" || c.PeerIP != "" || c.ControlURL != "" || c.AuthKey != "" || c.Port != 0 {
			return
		}
		data, e := base64.StdEncoding.Strict().DecodeString(c.Data)
		if e != nil || len(data) < minFrame || len(data) > maxFrame || strings.ContainsAny(c.Data, "\r\n") {
			return
		}
		select {
		case queue <- data:
		default:
			return
		}
	}
}

type endpoint struct {
	listener net.Listener
	address  netip.Addr
	path     func(context.Context) (direct bool, alive bool)
	close    func()
}
type joiner func(context.Context, command, netip.Addr) *endpoint

func run(ctx context.Context, input io.Reader, output io.Writer, join joiner) {
	out := &sink{encode: json.NewEncoder(output)}
	defer out.emit(event{Type: "closed"})
	scan := bufio.NewScanner(input)
	scan.Buffer(make([]byte, 4096), maxLine)
	if !scan.Scan() {
		return
	}
	cfg, ok := decodeCommand(scan.Bytes())
	clear(scan.Bytes())
	peer, valid := cfg.peer()
	if !ok || !valid {
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	frames := make(chan []byte, 128)
	go readParent(scan, frames, cancel)
	ep := join(ctx, cfg, peer)
	if ep == nil {
		return
	}
	defer ep.close()
	if ctx.Err() != nil || !out.emit(event{Type: "ready", IP: ep.address.String()}) {
		return
	}
	wait, stopWait := context.WithTimeout(ctx, 45*time.Second)
	// Revocation may precede the phone's first packet. Stop waiting if either
	// endpoint disappears from the authorized map while accepting a connection.
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-wait.Done():
				return
			case <-ticker.C:
				check, done := context.WithTimeout(wait, 3*time.Second)
				_, alive := ep.path(check)
				done()
				if !alive {
					stopWait()
					return
				}
			}
		}
	}()
	conn := acceptPeer(wait, ep.listener, peer, cfg.Token)
	stopWait()
	<-watched
	if conn == nil {
		return
	}
	defer conn.Close()
	if !out.emit(event{Type: "open"}) {
		return
	}

	var writers sync.WaitGroup
	defer func() { cancel(); conn.Close(); writers.Wait() }()
	writers.Add(1)
	go func() {
		defer writers.Done()
		defer cancel()
		for {
			data, err := readFrame(conn)
			if err != nil || ctx.Err() != nil || !out.emit(event{Type: "frame", Data: data}) {
				return
			}
		}
	}()
	writers.Add(1)
	go func() {
		defer writers.Done()
		defer cancel()
		for {
			select {
			case <-ctx.Done():
				return
			case data := <-frames:
				if conn.SetWriteDeadline(time.Now().Add(15*time.Second)) != nil || writeFrame(conn, data) != nil {
					return
				}
			}
		}
	}()
	var last bool
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for initial := true; ctx.Err() == nil; initial = false {
		query, done := context.WithTimeout(ctx, 3*time.Second)
		direct, alive := ep.path(query)
		done()
		if !alive || ctx.Err() != nil {
			return
		}
		if initial || direct != last {
			if !out.emit(event{Type: "path", Direct: &direct}) {
				return
			}
			last = direct
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func main() {
	// Never let library diagnostics or panic stack traces reach the parent.
	log.SetOutput(io.Discard)
	debug.SetTraceback("none")
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	run(ctx, os.Stdin, os.Stdout, joinMesh)
}
