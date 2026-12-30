package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/types/key"
)

var phone = netip.MustParseAddr("100.120.98.77")
var desktop = netip.MustParseAddr("100.120.98.78")

func testCommand() command {
	return command{Type: "start", ControlURL: "https://control.example.invalid", AuthKey: strings.Repeat("a", 44),
		Hostname: "dot-0123456789abcdef", Token: strings.Repeat("x", 43), Port: 40012, PeerIP: phone.String()}
}

func TestStartValidation(t *testing.T) {
	c := testCommand()
	node := ephemeralNode(c, t.TempDir())
	if _, ok := node.Store.(*mem.Store); !ok || !node.Ephemeral || node.Logf == nil || node.UserLogf == nil || node.RunWebClient {
		t.Fatal("node must be ephemeral and quiet")
	}
	b, _ := json.Marshal(c)
	if _, ok := decodeCommand(append(b, b...)); ok {
		t.Fatal("trailing command allowed")
	}
	if _, ok := decodeCommand([]byte("{\"type\":\"start\",\"unsupported\":true}")); ok {
		t.Fatal("extra field accepted")
	}
	for _, url := range []string{"https://control.example.invalid", "http://127.0.0.1:8000", "http://[::1]:8080"} {
		c.ControlURL = url
		if _, ok := c.peer(); !ok {
			t.Error("valid URL rejected")
		}
	}
	for _, url := range []string{"https://", "http://control.example.invalid", "https://user:pw@control.example.invalid", "https://control.example.invalid?auth", "ftp://127.0.0.1"} {
		c.ControlURL = url
		if _, ok := c.peer(); ok {
			t.Error("unsafe URL accepted")
		}
	}
	for _, change := range []func(*command){
		func(c *command) { c.Token = "short" }, func(c *command) { c.PeerIP = "localhost" }, func(c *command) { c.PeerIP = "0.0.0.0" },
		func(c *command) { c.Port = 0 }, func(c *command) { c.Hostname = "dot-me" }, func(c *command) { c.AuthKey = "" }, func(c *command) { c.AuthKey = "file:private" },
	} {
		c := testCommand()
		change(&c)
		if _, ok := c.peer(); ok {
			t.Fatal("invalid parameters accepted")
		}
	}
}
func TestBoundaries(t *testing.T) {
	for _, n := range []int{0, 27, 28, 60_000, 65_536, 65_537} {
		p := bytes.Repeat([]byte{91}, n)
		b := new(bytes.Buffer)
		err := writeFrame(b, p)
		if n >= minFrame && n <= maxFrame {
			got, e := readFrame(b)
			if err != nil || e != nil || !bytes.Equal(p, got) {
				t.Fatalf("invalid frame %d", n)
			}
		} else {
			if err == nil {
				t.Fatal("oversized frame encoded")
			}
			binary.Write(b, binary.BigEndian, uint32(n))
			if _, e := readFrame(b); e == nil {
				t.Fatal("invalid header accepted")
			}
		}
	}
}

func TestPathState(t *testing.T) {
	p := &ipnstate.PeerStatus{TailscaleIPs: []netip.Addr{phone}, InNetworkMap: true, Relay: "relay"}
	st := &ipnstate.Status{BackendState: "Running", Self: new(ipnstate.PeerStatus), TailscaleIPs: []netip.Addr{desktop}, Peer: map[key.NodePublic]*ipnstate.PeerStatus{{}: p}}
	check := func(direct, alive bool) {
		t.Helper()
		d, a := pathState(st, desktop, phone)
		if d != direct || a != alive {
			t.Fatalf("bad path: direct=%v alive=%v", d, a)
		}
	}
	check(false, true)
	p.CurAddr = "192.0.2.5:40222"
	check(true, true)
	p.PeerRelay = "192.0.2.2:5000"
	check(false, true)
	p.InNetworkMap = false
	check(false, false)
	p.InNetworkMap = true
	st.BackendState = "NeedsLogin"
	check(false, false)
	st.BackendState = "Running"
	st.Self.Expired = true
	check(false, false)
}

type peerPipe struct {
	net.Conn
	src netip.Addr
}

func (c *peerPipe) RemoteAddr() net.Addr {
	return net.TCPAddrFromAddrPort(netip.AddrPortFrom(c.src, 45678))
}

type fakeListener struct {
	conns  chan net.Conn
	closed chan struct{}
}

func (l *fakeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}
func (l *fakeListener) Close() error {
	select {
	case <-l.closed:
	default:
		close(l.closed)
	}
	return nil
}
func (l *fakeListener) Addr() net.Addr {
	return net.TCPAddrFromAddrPort(netip.AddrPortFrom(desktop, 40012))
}
func (l *fakeListener) connect(t *testing.T, addr netip.Addr) net.Conn {
	t.Helper()
	a, b := net.Pipe()
	t.Cleanup(func() { b.Close() })
	b.SetDeadline(time.Now().Add(4 * time.Second))
	select {
	case l.conns <- &peerPipe{a, addr}:
	case <-time.After(4 * time.Second):
		t.Fatal("accept not ready")
	}
	return b
}

func TestSession(t *testing.T) {
	for _, end := range []string{"close", "eof", "phone", "invalid", "unauthorized", "before-connect"} {
		t.Run(end, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 7*time.Second)
			defer cancel()
			ln := &fakeListener{make(chan net.Conn), make(chan struct{})}
			parent, w := io.Pipe()
			defer w.Close()
			r, output := io.Pipe()
			defer r.Close()
			joined := make(chan struct{})
			done := make(chan struct{})
			go func() {
				defer close(done)
				run(ctx, parent, output, func(ctx context.Context, cfg command, peer netip.Addr) *endpoint {
					return &endpoint{ln, desktop, func(context.Context) (bool, bool) { return true, true }, func() { close(joined) }}
				})
			}()
			events := make(chan event, 10)
			go func() {
				d := json.NewDecoder(r)
				for {
					var e event
					if d.Decode(&e) != nil {
						return
					}
					events <- e
				}
			}()
			next := func(kind string) event {
				t.Helper()
				select {
				case e := <-events:
					if e.Type != kind {
						t.Fatalf("got %s want %s", e.Type, kind)
					}
					return e
				case <-ctx.Done():
					t.Fatalf("no %s", kind)
					return event{}
				}
			}
			enc := json.NewEncoder(w)
			cfg := testCommand()
			if e := enc.Encode(cfg); e != nil {
				t.Fatal(e)
			}
			if next("ready").IP != desktop.String() {
				t.Fatal("missing local IP")
			}
			switch end {
			case "before-connect":
				w.Close()
			case "unauthorized":
				other := ln.connect(t, netip.MustParseAddr("100.120.98.79"))
				b := make([]byte, 2)
				if n, _ := other.Read(b); n > 0 {
					t.Fatal("unexpected peer accepted")
				}
				bad := ln.connect(t, phone)
				io.WriteString(bad, strings.Repeat("y", 43))
				if n, _ := bad.Read(b); n > 0 {
					t.Fatal("bad token accepted")
				}
				w.Close()
			default:
				remote := ln.connect(t, phone)
				if _, e := io.WriteString(remote, cfg.Token); e != nil {
					t.Fatal(e)
				}
				var ack [2]byte
				if _, e := io.ReadFull(remote, ack[:]); e != nil || string(ack[:]) != "OK" {
					t.Fatal("missing handshake")
				}
				next("open")
				path := next("path")
				if path.Direct == nil || !*path.Direct {
					t.Fatal("incorrect path")
				}
				select {
				case <-ln.closed:
				default:
					t.Fatal("listener must close after greeting")
				}
				data := bytes.Repeat([]byte{0xfb}, maxFrame)
				if e := writeFrame(remote, data); e != nil {
					t.Fatal(e)
				}
				if recv := next("frame"); !bytes.Equal(recv.Data, data) {
					t.Fatal("incoming bytes differ")
				}
				if e := enc.Encode(map[string]string{"type": "frame", "data": base64.StdEncoding.EncodeToString(data)}); e != nil {
					t.Fatal(e)
				}
				received, e := readFrame(bufio.NewReader(remote))
				if e != nil || !bytes.Equal(received, data) {
					t.Fatal("outgoing bytes differ")
				}
				switch end {
				case "eof":
					w.Close()
				case "phone":
					remote.Close()
				case "invalid":
					enc.Encode(map[string]string{"type": "frame", "data": "invalid"})
				case "close":
					enc.Encode(map[string]string{"type": "close"})
				}
			}
			next("closed")
			select {
			case <-done:
			case <-ctx.Done():
				t.Fatal("did not exit")
			}
			select {
			case <-joined:
			default:
				t.Fatal("node not closed")
			}
		})
	}
}

func TestInvalidInputIsSilent(t *testing.T) {
	var out bytes.Buffer
	run(t.Context(), strings.NewReader("{\"type\":\"start\",\"token\":\"do-not-log\"}\n"), &out, nil)
	if out.String() != "{\"type\":\"closed\"}\n" {
		t.Fatal("unexpected diagnostics")
	}
}
