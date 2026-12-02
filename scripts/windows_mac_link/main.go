// Pair a single Windows VM with the Mac's loopback-only AKFES server.
// Both sides run as the signed-in user and accept only their paired certificate.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"time"
)

var role = flag.String("role", "", "mac or windows")
var state = flag.String("state", "", "private pairing directory")
var initOnly = flag.Bool("init", false, "create this endpoint's identity and exit")
var launch = flag.Bool("launch", false, "open the installed Windows messenger when its Mac link is ready")
var gateway = flag.String("gateway", "192.168.64.1", "Mac address on the UTM bridge")
var bridge = flag.String("interface", "bridge100", "Mac UTM bridge interface")
var port = flag.Int("web-port", 1425, "Mac loopback web server port")

const tunnelPort = "24782"
const serverName = "akfes-mac.vm-link"

// Publish only a complete file. The hard link is atomic and cannot replace a
// certificate or key another initializer has already installed on APFS or NTFS.
func writeNewPEM(path, kind string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".pairing-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = pem.Encode(f, &pem.Block{Type: kind, Bytes: data})
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Link(f.Name(), path)
}

func pairingKey(path string) (ed25519.PrivateKey, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		_, key, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return nil, err
		}
		der, err := x509.MarshalPKCS8PrivateKey(key)
		if err != nil {
			return nil, err
		}
		if err := writeNewPEM(path, "PRIVATE KEY", der); !errors.Is(err, os.ErrExist) {
			return key, err
		}
		// Another initializer published its key first.
		data, err = os.ReadFile(path)
		if err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, errors.New("invalid pairing key")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	priv, ok := key.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("pairing key must use Ed25519")
	}
	return priv, nil
}

func initialize(certPath, keyPath string) error {
	if _, err := os.Lstat(certPath); !errors.Is(err, os.ErrNotExist) {
		if err == nil {
			_, err = tls.LoadX509KeyPair(certPath, keyPath)
		}
		return err
	}
	// The peer trusts the exact issued certificate. Never regenerate it after
	// pairing, even if the original private key is still present.
	if _, err := os.Lstat(filepath.Join(filepath.Dir(certPath), "peer.crt")); !errors.Is(err, os.ErrNotExist) {
		if err == nil {
			return errors.New("paired identity is incomplete; restore the original certificate and key")
		}
		return err
	}
	priv, err := pairingKey(keyPath)
	if err != nil {
		return err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return err
	}
	cert := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "AKFES " + *role + " VM link"},
		NotBefore: time.Now().Add(-24 * time.Hour), NotAfter: time.Now().AddDate(10, 0, 0),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
	if *role == "mac" {
		cert.DNSNames = []string{serverName}
		cert.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, priv.Public(), priv)
	if err != nil {
		return err
	}
	if err := writeNewPEM(certPath, "CERTIFICATE", der); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	_, err = tls.LoadX509KeyPair(certPath, keyPath)
	return err
}

func bridgeReady(ip net.IP) bool {
	iface, err := net.InterfaceByName(*bridge)
	if err != nil || iface.Flags&net.FlagUp == 0 {
		return false
	}
	addrs, err := iface.Addrs()
	if err != nil {
		return false
	}
	for _, addr := range addrs {
		if network, ok := addr.(*net.IPNet); ok && network.IP.Equal(ip) {
			return true
		}
	}
	return false
}

func copyConnection(src net.Conn, cfg *tls.Config, remote string) {
	defer src.Close()
	var dst net.Conn
	var err error
	dialer := &net.Dialer{Timeout: 6 * time.Second}
	if *role == "mac" {
		secured := tls.Server(src, cfg)
		secured.SetDeadline(time.Now().Add(8 * time.Second))
		if err = secured.Handshake(); err != nil {
			return
		}
		secured.SetDeadline(time.Time{})
		src = secured
		dst, err = dialer.Dial("tcp4", remote)
	} else {
		dst, err = tls.DialWithDialer(dialer, "tcp4", remote, cfg)
	}
	if err != nil {
		return
	}
	defer dst.Close()
	relay(src, dst, 2*time.Minute)
}

type relayDirection struct {
	source, target net.Conn
	draining       atomic.Bool
	idle           time.Duration
}

func (d *relayDirection) refreshDeadline() {
	deadline := time.Now().Add(d.idle)
	d.source.SetReadDeadline(deadline)
	d.target.SetWriteDeadline(deadline)
}

func (d *relayDirection) Write(p []byte) (int, error) {
	n, err := d.target.Write(p)
	if n > 0 && d.draining.Load() {
		d.refreshDeadline()
	}
	return n, err
}

func relay(src, dst net.Conn, drainIdle time.Duration) {
	forward := &relayDirection{source: src, target: dst, idle: drainIdle}
	reverse := &relayDirection{source: dst, target: src, idle: drainIdle}
	done := make(chan struct{}, 1)
	copyHalf := func(current, remaining *relayDirection) {
		_, err := io.Copy(current, current.source)
		if err == nil {
			if w, ok := current.target.(interface{ CloseWrite() error }); ok && w.CloseWrite() == nil {
				// Healthy two-way sessions have no deadline. After EOF, each
				// successful write extends the remaining direction's drain time.
				remaining.draining.Store(true)
				remaining.refreshDeadline()
				return
			}
		}
		current.target.Close()
		current.source.Close()
	}
	go func() { copyHalf(forward, reverse); done <- struct{}{} }()
	copyHalf(reverse, forward)
	<-done
}

func acceptWithRetry(listener net.Listener) (net.Conn, error) {
	delay := 10 * time.Millisecond
	for {
		conn, err := listener.Accept()
		// Temporary accept errors include OS resource limits and aborted
		// pending connections. A closed listener remains a terminal error.
		var temporary net.Error
		if !errors.As(err, &temporary) || !temporary.Temporary() {
			return conn, err
		}
		time.Sleep(delay)
		delay = min(2*delay, time.Second)
	}
}

func run() error {
	flag.Parse()
	if (*role != "mac" && *role != "windows") || *state == "" {
		return errors.New("role and state are required")
	}
	ip := net.ParseIP(*gateway)
	if ip == nil || ip.To4() == nil || !ip.IsPrivate() || *port < 1 || *port > 65535 {
		return errors.New("invalid private bridge or local port")
	}
	if *launch {
		if *role != "windows" || *initOnly {
			return errors.New("launch requires the Windows role and an existing installation")
		}
		return launchInstalled(*state)
	}
	if err := os.MkdirAll(*state, 0700); err != nil {
		return err
	}
	cert, key := filepath.Join(*state, "self.crt"), filepath.Join(*state, "self.key")
	if *initOnly {
		return initialize(cert, key)
	}
	identity, err := tls.LoadX509KeyPair(cert, key)
	if err != nil {
		return err
	}
	peer, err := os.ReadFile(filepath.Join(*state, "peer.crt"))
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(peer) {
		return errors.New("invalid peer certificate")
	}
	cfg := &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{identity}}
	listen, remote := "127.0.0.1:1420", net.JoinHostPort(*gateway, tunnelPort)
	if *role == "mac" {
		cfg.ClientCAs = roots
		cfg.ClientAuth = tls.RequireAndVerifyClientCert
		listen, remote = remote, net.JoinHostPort("127.0.0.1", strconv.Itoa(*port))
		for !bridgeReady(ip) {
			time.Sleep(5 * time.Second)
		}
	} else {
		cfg.RootCAs = roots
		cfg.ServerName = serverName
	}
	listener, err := net.Listen("tcp4", listen)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", listen, err)
	}
	defer listener.Close()
	slots := make(chan struct{}, 128)
	for {
		conn, err := acceptWithRetry(listener)
		if err != nil {
			return err
		}
		select {
		case slots <- struct{}{}:
			go func() { defer func() { <-slots }(); copyConnection(conn, cfg, remote) }()
		default:
			conn.Close()
		}
	}
}

func main() {
	if err := run(); err != nil {
		if *launch {
			showLaunchError(err)
		}
		log.Fatal(err)
	}
}
