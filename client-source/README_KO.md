# AKFES 클라이언트

웹·Windows·Mac·Android는 React로 작성한 대화 화면을 공유합니다. iPhone과 iPad는 SwiftUI 화면에서 같은 서버 API와 종단간 암호화 규약을 사용합니다.

| 구성 요소 | 소스 |
| --- | --- |
| 웹 화면과 브라우저 장치 | [client/src](client/src/) |
| Windows·Mac·Android 앱과 운영체제 연동 | [client/src-tauri](client/src-tauri/) |
| iPhone·iPad 앱과 Xcode 설정 | [ios](ios/README.md) |
| Rust 암호화 라이브러리와 상호운용 규약 | [akfes-core](akfes-core/) · [E2EE v4](PROTOCOL_E2EE_V4.md) |
| Arduino 비밀 기능과 암호화된 펌웨어 원본 | [Arduino 원본 관리](arduino/) |

## 로컬 실행과 운영 빌드

로컬 서버를 시작하고 웹으로 접속하는 방법은 [로컬 실행 안내](../LOCAL_TEST_GUIDE_KO.md)에 있습니다. 로컬 네이티브 앱은 저장소 루트의 [Mac 빌드](../BUILD_MACOS_APP.sh), [Windows 빌드](../BUILD_WINDOWS_APP.ps1), [Android 빌드](../BUILD_ANDROID_APP.sh) 또는 [iOS Xcode 프로젝트](ios/README.md)를 사용합니다.

Windows의 [Vultr 운영 빌드 스크립트](scripts/build-vultr-production-client.ps1)는 API와 인증을 `https://api.akfes.pe.kr`, 실시간 연결을 `wss://api.akfes.pe.kr`로 설정합니다. `-WebOnly`를 지정하면 `client/dist/`에 정적 웹 파일을 만듭니다. 전체 빌드는 Windows 실행 파일과 설치 프로그램을 만들고, 고정 버전 Arduino CLI와 AVR 코어를 설치 프로그램에 포함합니다.

### Windows에서 새 Arduino 설정하기

이미 설정한 Arduino로 인증하거나 일반 메시지를 주고받을 때는 펌웨어 원본이 필요하지 않습니다. 새 보드 등록과 키패드 재설정에는 소유자가 복호화한 원본을 사용합니다. [암호화본과 복원 안내](arduino/)에 따라 개인 설정 PC에서 원본을 준비하세요. Windows PowerShell에서 `$env:AKFES_ARDUINO_FIRMWARE_DIR`에 `AKFES_Device_Authenticator.ino`와 `akfes_sha256.h`가 함께 있는 폴더의 절대 경로를 지정하고, 같은 창에서 앱을 실행하세요. Windows 앱은 설정할 때만 이 두 파일을 읽습니다.

Windows 앱은 임시 폴더에서 장치별 펌웨어를 빌드하고, 업로드한 보드가 예상한 장치 키로 응답하는지 확인합니다. 복구용 키는 앱의 암호화된 장치 저장소에 보관합니다. 앱을 강제로 종료해 임시 파일이 남으면 다음 실행에서 정리를 다시 시도합니다.

가입 중 건너뛰었다면 **메뉴 → 비밀채팅용 Arduino**에서 첫 보드를 등록하세요. 등록에는 계정 비밀번호와 로그인 기기의 키가 필요합니다.

## 웹 장치

- `client/src/web-crypto.ts`는 Tauri가 없는 브라우저에서 Ed25519/X25519, PreKey, E2EE v4 Ratchet, Safety Number와 암호화 파일 기능을 제공합니다.
- 웹 장치 상태는 계정 비밀번호 기반 PBKDF2/AES-GCM으로 암호화되어 IndexedDB에 저장됩니다.
- 접근 토큰은 메모리에만 유지됩니다.
- 새 기기는 기본적으로 계정 비밀번호로 로그인합니다. **기기 관리 → 새 기기 로그인 시 Arduino 확인**에서 비밀번호와 등록된 보드로 2차 인증을 켜거나 끌 수 있습니다.
- 가입 응답을 받기 전에 앱을 닫았다면 같은 아이디와 비밀번호로 로그인하세요.
- 내 다른 기기의 안전번호를 확인하면 이후 보내는 일반 메시지·파일을 해당 기기용으로도 암호화해 전송합니다. 비밀채팅은 내 기기 간 동기화에서 제외됩니다.

## 화면 캡처·비밀 내용 보호

- Windows 설치 앱은 전체 창에 운영체제의 `WDA_EXCLUDEFROMCAPTURE` 보호를 적용합니다. 지원되는 Windows 캡처·화면 녹화·화면 공유 경로에서는 앱 영역이 제외됩니다.
- 비밀 메시지와 비밀 첨부는 복사, 잘라내기, 드래그, 컨텍스트 메뉴와 인쇄를 차단합니다.
- 비밀 내용이 열린 상태에서 다른 창이나 탭으로 전환하거나 페이지가 숨겨지면 복호화 키와 메모리 미리보기를 즉시 폐기합니다. 다시 보려면 Arduino PIN 승인이 필요합니다.
- 웹 브라우저는 다른 프로그램이나 운영체제의 캡처를 확실히 차단할 권한이 없습니다. 웹판은 화면공유 API 비활성화, 자동 잠금, 복사·인쇄 제한을 적용하지만 외부 카메라, 관리자 권한 캡처, 하드웨어 캡처까지 막는다고 보장하지 않습니다.

## Arduino 키패드 연결과 PIN

Windows 앱의 **메뉴 → 비밀채팅용 Arduino → 키패드 PIN·키 배치 변경**에서 4×3 또는 4×4 키패드를 선택할 수 있습니다. 기본 4×3 연결은 다음과 같습니다.

```text
키패드 R1 R2 R3 R4 -> Arduino D2 D3 D4 D5
키패드 C1 C2 C3    -> Arduino D6 D7 D8
기본 키 배치       -> 1 2 3 / 4 5 6 / 7 8 9 / * 0 #
*                   -> 입력 전체 지우기
#                   -> PIN 확인
```

4×4는 C4에 D9를 추가합니다. 앱에서 행·열 GPIO, 물리 키 배치, 지우기 키와 확인 키를 바꿀 수 있습니다. D0·D1은 USB 직렬 통신용이므로 키패드에 사용할 수 없습니다.

새 PIN은 6~12자리 숫자입니다. 보드 키패드에서 두 번 입력하고 각 입력 뒤 확인 키를 누르세요. 서버에는 장치별 검증 키를 암호화해 보관합니다.

앱에 직접 PIN을 입력하는 이전 펌웨어를 사용 중이면 **이전 펌웨어를 키패드용으로 전환**을 누르세요. 기존 기기를 설정한 PC에서 업로드한 뒤 키패드에 기존 PIN을 입력해 확인합니다. 등록된 보드는 USB 직렬 연결을 지원하는 브라우저에서도 비밀채팅과 새 기기 승인에 사용할 수 있습니다.
