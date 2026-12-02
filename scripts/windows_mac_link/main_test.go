package main

import (
	"bytes"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestInterruptedPairing(t *testing.T) {
	dir := t.TempDir()
	key, cert := filepath.Join(dir, "self.key"), filepath.Join(dir, "self.crt")
	read := func(path string) []byte {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	if _, err := pairingKey(key); err != nil {
		t.Fatal(err)
	}
	originalKey := read(key)
	if err := initialize(cert, key); err != nil {
		t.Fatal(err)
	}
	originalCert := read(cert)
	if err := os.WriteFile(filepath.Join(dir, "peer.crt"), []byte("paired"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := initialize(cert, key); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(read(key), originalKey) || !bytes.Equal(read(cert), originalCert) {
		t.Fatal("reinitialization changed the existing identity")
	}
	if err := os.Remove(cert); err != nil {
		t.Fatal(err)
	}
	if err := initialize(cert, key); err == nil || !bytes.Equal(read(key), originalKey) {
		t.Fatal("incomplete paired identity was silently replaced")
	}
	if _, err := os.Stat(cert); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("regenerated a paired certificate")
	}
}

func tcpPair(t *testing.T) (*net.TCPConn, *net.TCPConn) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	a, err := net.Dial("tcp4", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	b, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	deadline := time.Now().Add(5 * time.Second)
	a.SetDeadline(deadline)
	b.SetDeadline(deadline)
	return a.(*net.TCPConn), b.(*net.TCPConn)
}

func TestHalfCloseDrain(t *testing.T) {
	for _, active := range []bool{false, true} {
		name := "idle"
		if active {
			name = "active"
		}
		t.Run(name, func(t *testing.T) {
			client, input := tcpPair(t)
			server, output := tcpPair(t)
			const idle = 200 * time.Millisecond
			done := make(chan struct{})
			go func() {
				relay(input, output, idle)
				close(done)
			}()
			if err := client.CloseWrite(); err != nil {
				t.Fatal(err)
			}
			if b, err := io.ReadAll(server); err != nil || len(b) > 0 {
				t.Fatalf("request half-close did not propagate: %v", err)
			}
			if active {
				chunk := bytes.Repeat([]byte{0x35}, 128*1024)
				got := make([]byte, len(chunk))
				for i := 0; i < 8; i++ {
					if _, err := server.Write(chunk); err != nil {
						t.Fatal(err)
					}
					if _, err := io.ReadFull(client, got); err != nil || !bytes.Equal(got, chunk) {
						t.Fatalf("draining response was interrupted: %v", err)
					}
					time.Sleep(idle / 4)
				}
				if err := server.CloseWrite(); err != nil {
					t.Fatal(err)
				}
			}
			select {
			case <-done:
			case <-time.After(5 * idle):
				t.Fatal("half-closed relay failed to release the connection")
			}
		})
	}
}

type interruptedListener struct {
	net.Listener
	attempts int
}

func (l *interruptedListener) Accept() (net.Conn, error) {
	l.attempts++
	if l.attempts == 1 {
		return nil, &net.DNSError{IsTemporary: true}
	}
	return nil, net.ErrClosed
}

func TestAcceptRetriesOnlyTemporaryErrors(t *testing.T) {
	listener := &interruptedListener{}
	if _, err := acceptWithRetry(listener); !errors.Is(err, net.ErrClosed) || listener.attempts != 2 {
		t.Fatalf("expected a retry followed by a closed listener, got %v after %d attempts", err, listener.attempts)
	}
}
