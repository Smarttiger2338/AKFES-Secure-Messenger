package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"time"
)

var (
	errNoLink    = errors.New("local link is not listening")
	errOtherLink = errors.New("다른 프로그램이 Windows의 1420 포트를 사용하고 있습니다. 해당 포트를 사용하는 별도 로컬 서버를 종료한 뒤 메신저를 열어 주세요.")
	errOffline   = errors.New("Mac 서버에 연결하지 못했습니다. Mac에서 Docker와 AKFES 로컬 서버가 실행 중인지, Windows 가상 컴퓨터의 네트워크가 연결돼 있는지 확인해 주세요.")
	errTask      = errors.New("Windows에서 AKFES 연결 도우미를 시작하지 못했습니다. 이 Windows 사용자의 Mac 연결 설정을 확인해 주세요.")
)

// Verify the connected socket before sending the probe. A listener that merely
// copies the ready JSON cannot authorize a launch. Don't follow redirects or
// use system proxies for this local endpoint.
func probeLink(ctx context.Context, address string, verify func(net.Conn) error) error {
	dialer := net.Dialer{Timeout: 750 * time.Millisecond}
	transport := &http.Transport{
		DisableKeepAlives: true, MaxResponseHeaderBytes: 4096,
		DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
			c, err := dialer.DialContext(ctx, "tcp4", address)
			if err != nil {
				return nil, errNoLink
			}
			if err = verify(c); err != nil {
				c.Close()
				return nil, err
			}
			return c, nil
		},
	}
	defer transport.CloseIdleConnections()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+address+"/health/ready", nil)
	if err != nil {
		return err
	}
	client := http.Client{Transport: transport, Timeout: 2500 * time.Millisecond, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return errOffline
	}
	var body struct{ Status string }
	data, err := io.ReadAll(io.LimitReader(response.Body, 4097))
	if err != nil || len(data) > 4096 || json.Unmarshal(data, &body) != nil || body.Status != "ready" {
		return errOffline
	}
	return nil
}

func waitForLink(ctx context.Context, probe func(context.Context) error, startTask func(context.Context) error, poll time.Duration) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var starting <-chan error
	nextStart := time.Time{}
	failure := errOffline
	for ctx.Err() == nil {
		err := probe(ctx)
		if err == nil {
			return nil
		}
		if errors.Is(err, errOtherLink) {
			return errOtherLink
		}
		if errors.Is(err, errNoLink) {
			select {
			case startErr := <-starting:
				starting = nil
				if startErr != nil {
					failure = errTask
				}
			default:
			}
			if starting == nil && !time.Now().Before(nextStart) {
				// The logon task can make the link ready while schtasks is still returning.
				// Keep polling the verified endpoint without starting a second task request.
				done := make(chan error, 1)
				starting = done
				go func() { done <- startTask(ctx) }()
				nextStart = time.Now().Add(8 * time.Second)
			}
		} else {
			failure = errOffline
		}
		select {
		case <-ctx.Done():
			return failure
		case <-time.After(poll):
		}
	}
	return failure
}
