package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

var kernel = syscall.NewLazyDLL("kernel32.dll")

// The Windows local app, its Start menu link and the foreground launcher share
// the identifier from tauri.local-windows.conf.json.
const windowsLocalAppID = "io.github.smarttiger2338.akfes.messenger.windows.local"

func startMessenger(app string, appID *uint16) (uint32, error) {
	image, err := syscall.UTF16PtrFromString(app)
	if err != nil {
		return 0, err
	}
	commandLine, err := syscall.UTF16PtrFromString(syscall.EscapeArg(app))
	if err != nil {
		return 0, err
	}
	workingDir, err := syscall.UTF16PtrFromString(filepath.Dir(app))
	if err != nil {
		return 0, err
	}
	// STARTF_TITLEISAPPID associates the original messenger with the same
	// shortcut before it creates a window. Inherit the user's environment only.
	const startfTitleIsAppID = 0x1000
	var startup syscall.StartupInfo
	startup.Cb = uint32(unsafe.Sizeof(startup))
	startup.Flags = startfTitleIsAppID
	startup.Title = appID
	var process syscall.ProcessInformation
	if err := syscall.CreateProcess(image, commandLine, nil, nil, false, 0, nil, workingDir, &startup, &process); err != nil {
		return 0, err
	}
	syscall.CloseHandle(process.Thread)
	syscall.CloseHandle(process.Process)
	return process.ProcessId, nil
}

func systemDirectory() (string, error) {
	var buf [32768]uint16
	n, _, err := kernel.NewProc("GetSystemDirectoryW").Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 || n >= uintptr(len(buf)) {
		return "", err
	}
	return syscall.UTF16ToString(buf[:n]), nil
}

func showLaunchError(problem error) {
	dir, err := systemDirectory()
	if err != nil {
		return
	}
	title, _ := syscall.UTF16PtrFromString("AKFES 메신저")
	text, _ := syscall.UTF16PtrFromString(problem.Error())
	box := syscall.NewLazyDLL(filepath.Join(dir, "user32.dll")).NewProc("MessageBoxW")
	box.Call(0, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(title)), 0x00010010)
}

func currentSID() (string, error) {
	token, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return "", err
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return "", err
	}
	return user.User.Sid.String()
}

// GetExtendedTcpTable returns MIB_TCPTABLE_OWNER_PID for IPv4. Its rows
// contain six DWORDs; addresses and the low two port bytes use network order.
func connectedPID(proc *syscall.LazyProc, serverPort, clientPort int) (uint32, error) {
	size := uint32(65536)
	for tries := 0; tries < 4 && size <= 16<<20; tries++ {
		table := make([]byte, size)
		// TCP_TABLE_OWNER_PID_CONNECTIONS = 4.
		r, _, _ := proc.Call(uintptr(unsafe.Pointer(&table[0])), uintptr(unsafe.Pointer(&size)), 0, syscall.AF_INET, 4, 0)
		if syscall.Errno(r) == syscall.ERROR_INSUFFICIENT_BUFFER {
			continue
		}
		if r != 0 {
			return 0, syscall.Errno(r)
		}
		if size < 4 || uint64(size) > uint64(len(table)) {
			break
		}
		count := binary.LittleEndian.Uint32(table[:4])
		if uint64(count)*24+4 > uint64(size) {
			break
		}
		for i := uint32(0); i < count; i++ {
			row := table[4+i*24 : 4+(i+1)*24]
			const loopback = 0x7f000001
			if binary.LittleEndian.Uint32(row[0:4]) == 5 && // ESTABLISHED
				binary.BigEndian.Uint32(row[4:8]) == loopback && int(binary.BigEndian.Uint16(row[8:10])) == serverPort &&
				binary.BigEndian.Uint32(row[12:16]) == loopback && int(binary.BigEndian.Uint16(row[16:18])) == clientPort {
				if pid := binary.LittleEndian.Uint32(row[20:24]); pid != 0 {
					return pid, nil
				}
			}
		}
		break
	}
	return 0, errors.New("local connection ownership unavailable")
}

func verifyHelper(c net.Conn, proc *syscall.LazyProc, expected string) error {
	// Match both ports of this live connection, not a listener observed in a
	// previous snapshot. Never query the image paths of unrelated processes.
	pid, err := connectedPID(proc, c.RemoteAddr().(*net.TCPAddr).Port, c.LocalAddr().(*net.TCPAddr).Port)
	if err != nil {
		return err
	}
	const queryLimitedInformation = 0x1000
	h, err := syscall.OpenProcess(queryLimitedInformation, false, pid)
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(h)
	var image [32768]uint16
	n := uint32(len(image))
	ok, _, err := kernel.NewProc("QueryFullProcessImageNameW").Call(uintptr(h), 0, uintptr(unsafe.Pointer(&image[0])), uintptr(unsafe.Pointer(&n)))
	if ok == 0 {
		return err
	}
	if !strings.EqualFold(filepath.Clean(syscall.UTF16ToString(image[:n])), expected) {
		return errOtherLink
	}
	return nil
}

type launchReceipt struct {
	StartedUTC        time.Time `json:"startedUtc"`
	ReadinessAttempts int       `json:"readinessAttempts"`
	Ready             bool      `json:"ready"`
	ReadyAfterMs      int64     `json:"readyAfterMs"`
	MessengerStarted  bool      `json:"messengerStarted"`
	ExplicitAppID     bool      `json:"explicitAppId"`
	MessengerPID      uint32    `json:"messengerPid,omitempty"`
}

// Atomically keep the most recent result for each operation in the user's app directory.
func saveDiagnostic(stateDir, name string, receipt any) {
	f, err := os.CreateTemp(stateDir, "."+name+"-*")
	if err != nil {
		return
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(receipt)
	closeErr := f.Close()
	if err == nil && closeErr == nil {
		_ = os.Rename(f.Name(), filepath.Join(stateDir, name))
	}
}

func launchInstalled(stateDir string) error {
	self, err := os.Executable()
	if err != nil || !filepath.IsAbs(stateDir) || !strings.EqualFold(filepath.Clean(self), filepath.Join(stateDir, "AKFES-Mac-Link.exe")) {
		return errors.New("설치된 AKFES 메신저의 시작 메뉴 바로가기를 열어 주세요.")
	}
	app := filepath.Join(filepath.Dir(stateDir), "AKFES-Secure-Messenger.exe")
	if st, err := os.Stat(app); err != nil || !st.Mode().IsRegular() {
		return errors.New("설치된 Windows 메신저를 찾을 수 없습니다. AKFES 앱 설치를 확인해 주세요.")
	}
	sid, err := currentSID()
	if err != nil {
		return errTask
	}
	// Collapse overlapping opens while the first click is waiting for readiness.
	name, _ := syscall.UTF16PtrFromString(`Local\AKFES-Mac-Link-Launch-` + sid)
	mutex, _, status := kernel.NewProc("CreateMutexW").Call(0, 0, uintptr(unsafe.Pointer(name)))
	if mutex == 0 {
		return errTask
	}
	defer syscall.CloseHandle(syscall.Handle(mutex))
	if status == syscall.ERROR_ALREADY_EXISTS {
		return nil
	}
	dir, err := systemDirectory()
	if err != nil {
		return errTask
	}
	table := syscall.NewLazyDLL(filepath.Join(dir, "iphlpapi.dll")).NewProc("GetExtendedTcpTable")
	verify := func(c net.Conn) error { return verifyHelper(c, table, filepath.Clean(self)) }
	started := time.Now()
	receipt := launchReceipt{StartedUTC: started.UTC()}
	defer func() { saveDiagnostic(stateDir, "last-launch.json", receipt) }()
	appID, _ := syscall.UTF16PtrFromString(windowsLocalAppID)
	setID := syscall.NewLazyDLL(filepath.Join(dir, "shell32.dll")).NewProc("SetCurrentProcessExplicitAppUserModelID")
	if setID.Find() == nil {
		hr, _, _ := setID.Call(uintptr(unsafe.Pointer(appID)))
		receipt.ExplicitAppID = int32(hr) >= 0
	}
	probe := func(ctx context.Context) error {
		receipt.ReadinessAttempts++
		return probeLink(ctx, "127.0.0.1:1420", verify)
	}
	startTask := func(ctx context.Context) error {
		ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, filepath.Join(dir, "schtasks.exe"), "/Run", "/TN", `\AKFES Mac Link - `+sid)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		return cmd.Run()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 75*time.Second)
	defer cancel()
	if err := waitForLink(ctx, probe, startTask, 300*time.Millisecond); err != nil {
		return err
	}
	receipt.Ready = true
	receipt.ReadyAfterMs = time.Since(started).Milliseconds()
	receipt.MessengerPID, err = startMessenger(app, appID)
	if err != nil {
		return errors.New("Windows 메신저를 열 수 없습니다. AKFES 앱 설치를 확인해 주세요.")
	}
	receipt.MessengerStarted = true
	return nil
}
