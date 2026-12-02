package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestProbeAcceptsOnlyReadyFromVerifiedHelper(t *testing.T) {
	for _, tc := range []struct {
		name, body  string
		status      int
		owner, pass bool
	}{
		{"ready", `{"status":"ready"}`, 200, true, true},
		{"wrong owner", `{"status":"ready"}`, 200, false, false},
		{"starting", `{"status":"not-ready"}`, 200, true, false},
		{"unavailable", `{"status":"ready"}`, 503, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var received atomic.Int32
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/health/ready" {
					t.Errorf("unexpected path %s", r.URL.Path)
				}
				received.Add(1)
				w.WriteHeader(tc.status)
				w.Write([]byte(tc.body))
			}))
			defer s.Close()
			verify := func(net.Conn) error {
				if !tc.owner {
					return errOtherLink
				}
				return nil
			}
			err := probeLink(context.Background(), s.Listener.Addr().String(), verify)
			if (err == nil) != tc.pass || (received.Load() > 0) != tc.owner {
				t.Fatalf("readiness error %v, HTTP requests %d", err, received.Load())
			}
		})
	}
}

func TestLaunchGateStartsOnlyMissingHelper(t *testing.T) {
	for _, tc := range []struct {
		name    string
		answers []error
		starts  int
		want    error
	}{
		{"warm", []error{nil}, 0, nil},
		{"cold", []error{errNoLink, errNoLink, errOffline, nil}, 1, nil},
		{"other listener", []error{errOtherLink}, 0, errOtherLink},
	} {
		t.Run(tc.name, func(t *testing.T) {
			i := 0
			var starts atomic.Int32
			probe := func(context.Context) error {
				if i >= len(tc.answers) {
					t.Fatal("unnecessary retry")
				}
				i++
				return tc.answers[i-1]
			}
			start := func(context.Context) error { starts.Add(1); return nil }
			err := waitForLink(context.Background(), probe, start, time.Millisecond)
			if !errors.Is(err, tc.want) || int(starts.Load()) != tc.starts || i != len(tc.answers) {
				t.Fatalf("probes %d, starts %d, error %v", i, starts.Load(), err)
			}
		})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	err := waitForLink(ctx, func(context.Context) error { return errOffline }, func(context.Context) error { t.Fatal("unnecessary task start"); return nil }, time.Millisecond)
	if !errors.Is(err, errOffline) {
		t.Fatal("offline launch must expire")
	}
}

func TestReadyWhileTaskStartStillPending(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	taskStarted := make(chan struct{})
	taskReturned := make(chan struct{})
	wake := func(ctx context.Context) error {
		close(taskStarted)
		<-ctx.Done()
		close(taskReturned)
		return ctx.Err()
	}
	probe := func(context.Context) error {
		select {
		case <-taskStarted:
			return nil
		default:
			return errNoLink
		}
	}
	if err := waitForLink(ctx, probe, wake, time.Millisecond); err != nil {
		t.Fatalf("the verified link was ready while the task start was pending: %v", err)
	}
	select {
	case <-taskReturned:
	case <-ctx.Done():
		t.Fatal("the task start did not receive cancellation")
	}
}
