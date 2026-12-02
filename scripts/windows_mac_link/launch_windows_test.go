package main

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestWindowsConnectedHelperImage(t *testing.T) {
	client, _ := tcpPair(t)
	expected, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir, err := systemDirectory()
	if err != nil {
		t.Fatal(err)
	}
	table := syscall.NewLazyDLL(filepath.Join(dir, "iphlpapi.dll")).NewProc("GetExtendedTcpTable")
	if err := verifyHelper(client, table, filepath.Clean(expected)); err != nil {
		t.Fatalf("established loopback connection owner: %v", err)
	}
	if err := verifyHelper(client, table, filepath.Join(filepath.Dir(expected), "other-image.exe")); !errors.Is(err, errOtherLink) {
		t.Fatal("different executable path must be rejected")
	}
}
