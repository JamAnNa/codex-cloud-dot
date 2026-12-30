package main

import (
	"context"
	"net"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"time"

	"tailscale.com/envknob"
	"tailscale.com/feature/buildfeatures"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/tsnet"
)

// build.py sets this only after validating the pinned tsnet source and
// suppressing logpolicy initialization. A plain go build must fail closed.
var noLogFiles string

func discard(string, ...any) {}

func ephemeralNode(cfg command, dir string) *tsnet.Server {
	return &tsnet.Server{
		Dir:        dir,
		Store:      new(mem.Store),
		Hostname:   cfg.Hostname,
		Ephemeral:  true,
		ControlURL: cfg.ControlURL,
		AuthKey:    cfg.AuthKey,
		Logf:       discard,
		UserLogf:   discard,
	}
}

func pathState(st *ipnstate.Status, own, peer netip.Addr) (direct, alive bool) {
	if st == nil || st.BackendState != "Running" || st.Self == nil || st.Self.Expired || !slices.Contains(st.TailscaleIPs, own) {
		return false, false
	}
	for _, p := range st.Peer {
		if p != nil && slices.Contains(p.TailscaleIPs, peer) && p.InNetworkMap && !p.Expired {
			// Relay is a home region, not the active transport. A peer relay is
			// not direct either, even when its endpoint has an address.
			return p.CurAddr != "" && p.PeerRelay == "", true
		}
	}
	return false, false
}

func joinMesh(ctx context.Context, cfg command, peer netip.Addr) *endpoint {
	if buildfeatures.HasLogTail || noLogFiles != "verified" || ctx.Err() != nil {
		return nil
	}
	envknob.SetNoLogsNoSupport()
	// tsnet expects a working directory even with an in-memory store.
	dir, err := os.MkdirTemp("", "cloud-dot-")
	if err != nil {
		return nil
	}
	node := ephemeralNode(cfg, dir)
	success := false
	started := false
	defer func() {
		if !success {
			// tsnet.Close requires a successfully initialized Server.
			if started {
				node.Close()
			}
			os.RemoveAll(dir)
		}
	}()
	if node.Start() != nil {
		return nil
	}
	started = true
	init, stop := context.WithTimeout(ctx, 30*time.Second)
	status, err := node.Up(init)
	stop()
	if err != nil || ctx.Err() != nil || status.Self == nil || status.Self.Expired {
		return nil
	}
	var own netip.Addr
	for _, ip := range status.TailscaleIPs {
		if ip.Is4() == peer.Is4() {
			own = ip
			break
		}
	}
	if !own.IsValid() || peer == own {
		return nil
	}
	lc, err := node.LocalClient()
	if err != nil {
		return nil
	}
	ln, err := node.Listen("tcp", net.JoinHostPort(own.String(), strconv.Itoa(int(cfg.Port))))
	if err != nil {
		return nil
	}
	success = true
	return &endpoint{
		listener: ln,
		address:  own,
		path: func(c context.Context) (bool, bool) {
			st, err := lc.Status(c)
			if err != nil {
				return false, false
			}
			return pathState(st, own, peer)
		},
		close: func() {
			ln.Close()
			deadline, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			_ = lc.Logout(deadline)
			cancel()
			_ = node.Close()
			os.RemoveAll(dir)
		},
	}
}
