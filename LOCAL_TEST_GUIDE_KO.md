# AKFES 로컬 2클라이언트 테스트

이 Mac에서 메신저를 쓰려면 Finder의 AKFES 폴더에서 **AKFES 서버 열기.command**를 더블클릭하고 **Enter**를 누르세요. 관리자 패널을 열려면 **2**를 입력하고 **Enter**를 누릅니다.

같은 Wi-Fi의 친구와 테스트하려면 **5 · Wi-Fi 친구 웹 열기**를 선택하세요. 실행 창에 표시된 공개 인증서를 친구에게 직접 전달해 친구 기기에서 신뢰하도록 설정한 뒤, 그 창의 HTTPS 주소를 브라우저로 엽니다. 종료하려면 Mac의 실행 창에서 **Ctrl+C**를 누르세요.

## Mac 서버 실행 검사

같은 메뉴에서 검사 번호를 입력하고 **Enter**를 누르세요. 결과를 읽은 뒤 **Enter**를 한 번 더 누르면 창이 닫힙니다.

- **3 · 빠른 검사**는 Docker가 꺼져 있어도 실행됩니다. 실행 메뉴, 관리자 확인, 서버 준비 상태 판단, 실사용 서버와 검사 환경을 분리하는 동작을 확인합니다.
- **4 · 재시작 검사**는 실행 중인 Docker Desktop에서 현재 코드로 임시 서버를 만듭니다. 첫 실행에는 이미지 다운로드와 빌드로 시간이 더 걸릴 수 있습니다. 메신저·관리자 화면이 응답하는지, 서버를 껐다 켜도 관리자 계정과 감사 기록이 남는지 확인한 뒤 검사 환경을 정리합니다.

터미널에서는 `./"AKFES 서버 열기.command" --check` 또는 `./"AKFES 서버 열기.command" --check-restart`를 실행합니다. 자동화에서 결과를 읽으려면 `python3 scripts/check_local_server.py quick --json`을 사용하세요. 재시작 검사에는 `quick` 대신 `restart`를 넣습니다.

## 집 밖의 친구와 Mac에서 대화하기

Mac이 깨어 있고 Docker가 실행 중이면 친구가 자신의 인터넷 회선에서 Tailscale로 이 Mac의 메신저에 접속할 수 있습니다. 대화와 파일은 기존 Mac 서버에 저장됩니다. 운영자는 원래 사용하던 Mac 브라우저나 Windows 앱에서 대화하면 됩니다.

1. 처음 설정하는 Mac에서는 Finder로 `AKFES_FRIENDS.command`를 열고 **친구 접속 켜기**를 선택합니다. Tailscale의 공식 등록 화면에서 `akfes-messenger`를 본인 계정에 연결하고 비공개 HTTPS(Serve)를 승인합니다.
2. 운영자는 Tailscale 기기 목록에서 **akfes-messenger → Share**를 열고 일회용 장치 공유 링크를 친구에게 전달합니다. 친구는 자기 기기에 Tailscale을 설치하고 본인 계정으로 로그인한 뒤 공유를 수락합니다. [Tailscale 기기 목록](https://login.tailscale.com/admin/machines) · [장치 공유 안내](https://tailscale.com/docs/features/sharing)
3. 평소 쓰는 Mac 웹이나 Windows 앱에서 로그인한 뒤 **대화 목록 상단의 계정 메뉴 → 내 대화 링크 복사**를 누릅니다. 현재 계정의 아이디가 들어간 링크를 친구에게 건네세요. 처음 가입하는 친구에게는 Mac의 `AKFES_FRIENDS.command`에서 **친구용 가입 코드 보기**를 선택해 코드를 따로 전달합니다. 복사가 허용되지 않는 환경에서는 화면에 선택된 링크를 직접 복사할 수 있습니다.
4. 친구는 Tailscale이 연결된 상태에서 대화 링크를 열고 가입하거나 기존 계정으로 로그인합니다. 검색창에 채워진 아이디를 확인하고 **이 아이디 검색**을 누른 뒤, 상대가 맞으면 **대화 요청**을 보냅니다. 상대가 수락하면 서로 아는 연락 수단으로 두 화면의 안전번호를 대조하고 메시지를 주고받을 수 있습니다.

이미 대화 중이라면 같은 탭에서 새 링크를 열어도 그 방에 머무릅니다. 상대를 찾으려면 안내에 표시된 아이디 옆의 **찾기**를 누르세요. 검색 중 **이전 대화로 돌아가기**를 누르면 작성하던 방이 다시 열립니다. 같은 탭에서 대화를 오가는 동안 일반 메시지의 첨부 파일은 선택한 방에 보관됩니다. 새로고침하거나 로그아웃하면 파일을 다시 선택해야 합니다. 비밀 메시지의 첨부 파일은 방을 떠날 때 해제됩니다.

대화 링크는 친구 접속이 설정돼 있고 프로필에서 **아이디 검색 허용**을 켰을 때 사용할 수 있습니다. Mac의 친구 접속 메뉴에서도 **친구에게 보낼 대화 링크 만들기**로 같은 링크를 만들 수 있습니다.

특정 친구의 접근을 끊으려면 Tailscale에서 그 친구의 장치 공유 권한을 회수합니다. 친구 접속 메뉴에서 **친구 접속 끄기**를 선택하면 로컬 메신저는 계속 사용할 수 있습니다. 친구 접속을 켜 둔 상태에서는 기존 Docker 시작·종료 도구로 함께 켜고 끌 수 있습니다. [Tailscale Serve 안내](https://tailscale.com/docs/features/tailscale-serve)

## 이 Mac에서 Docker 서버와 관리자 패널 사용

1. **AKFES 서버 열기.command**는 Docker Desktop과 서버를 필요할 때 시작한 뒤 선택한 화면을 엽니다. 서버가 켜져 있으면 브라우저에서도 바로 접속할 수 있습니다. [메신저](http://127.0.0.1:1425/) · [관리자 패널](http://127.0.0.1:1425/admin)
   Docker를 직접 일시정지한 상태라면 Mac 메뉴 막대의 고래 아이콘에서 **Resume**을 누른 뒤 실행 파일을 다시 여세요.
2. `AKFES_DOCKER_LOGIN.command`를 더블클릭해 관리자 `local-admin`의 최초 비밀번호를 확인합니다. 같은 창에 일반 사용자용 가입 초대 코드도 표시됩니다. 관리자는 이미 생성되어 있으므로 로그인 탭에서 시작합니다.
3. 처음에는 평소 사용할 브라우저의 일반 창에서 로그인합니다. 이 브라우저가 첫 승인 장치가 됩니다. 같은 브라우저 프로필과 같은 주소를 계속 사용해야 장치 키를 다시 쓸 수 있습니다. 계정 정지나 장치 폐기를 하려면 **관리자 보안 → TOTP 설정 시작**에서 인증 앱을 등록합니다.
4. 서버를 종료할 때는 `STOP_AKFES_DOCKER.command`를 엽니다. Mac을 재부팅한 뒤에도 **AKFES 서버 열기.command**로 다시 열 수 있습니다. Docker Desktop이 로그인할 때 자동으로 켜지면 이전에 실행 중이던 서비스도 함께 돌아옵니다. 기존 `START_AKFES_DOCKER.command`는 관리자 패널로 바로 연결됩니다.

Docker는 이 Mac의 `127.0.0.1:1425`에서 웹과 API를 제공합니다. 연결을 설정한 UTM Windows 앱도 아래의 전용 통로로 같은 서버를 사용합니다. 계정·장치·감사 기록은 PostgreSQL에 저장합니다. Docker 볼륨에는 데이터베이스, 보안용 Redis 데이터, 암호화 파일, 서버 서명 키가 보관됩니다. 프로젝트의 `.akfes-docker/akfes-mac-local/`에는 최초 로그인 정보와 서버 비밀 설정이 들어 있습니다. 백업할 때는 이 설정 폴더와 Docker 볼륨을 함께 보관하세요. Docker Desktop에서 볼륨을 삭제하면 그 안의 데이터도 지워집니다.

기존 SQLite 설치는 별도의 데이터 저장소와 포트 `1420`을 사용합니다. 기존 계정과 대화는 그 설치에 남아 있습니다. 코드를 수정한 뒤 Docker 버전에 반영할 때는 프로젝트 폴더에서 다음 명령을 실행합니다.

```zsh
./START_AKFES_DOCKER.command --build
```

### 새 기기에서 웹이나 Mac 앱으로 로그인하기

1. 기존 아이디와 비밀번호로 로그인합니다. 기본 설정이면 새 기기에서도 바로 일반 대화를 열 수 있습니다.
2. 비밀채팅을 쓰려면 펌웨어가 준비된 Windows 앱에서 첫 Arduino를 등록하세요. 가입 때 건너뛴 뒤에도 등록할 수 있습니다.
3. 새 기기 로그인에도 보드를 사용하려면 **기기 관리**에서 Arduino 2차 인증을 켜세요. 이후 새 기기에 보드를 연결해 확인하거나 기존 로그인 기기에 보드를 연결하고 새 기기에 표시된 코드를 확인해 승인합니다. 기기 목록에서 특정 기기의 연결을 해제할 때는 계정 비밀번호를 입력합니다.

### 친구 프로필 보기

**커뮤니티 → 친구 → 프로필 보기** 또는 수락한 1:1 대화 상단의 상대 이름을 누르세요. **메뉴 → 프로필 → 프로필 공개**에서 내 공개 범위를 설정합니다. **친구만**은 서로 친구 요청을 수락한 계정에 공개합니다. 대화 요청을 수락하는 것과 친구 수락은 별도입니다. **나만**이면 친구도 프로필을 열 수 없습니다. 이메일과 전화번호는 상대 프로필에 포함되지 않습니다.

### UTM Windows 앱과 Mac 웹을 함께 사용

1. Mac에서 **AKFES 서버 열기.command**를 열고 **Enter**를 눌러 메신저에 접속합니다.
2. UTM의 Windows에 로그인하면 바탕 화면이 뜨는 대로 시작 메뉴에서 **AKFES Secure Messenger**를 엽니다. Windows는 로그인할 때 연결 도우미를 시작합니다. 바로가기는 도우미가 아직 준비 중이면 Mac 서버의 응답을 기다린 뒤 앱을 엽니다. 앱에서 평소처럼 로그인하면 됩니다.
3. 서로 메시지를 보내려면 각 화면에 다른 일반 계정으로 로그인합니다. 새 계정을 만들 때 필요한 초대 코드는 Mac의 `.akfes-docker/akfes-mac-local/invite-code.txt`에 있습니다. 상대 아이디를 검색해 대화 요청을 수락하고, 두 화면의 안전번호를 비교해 확인합니다.

Mac과 Docker 서버가 켜져 있어야 Windows에서 사용할 수 있습니다. 연결을 확인하려면 Windows 브라우저에서 [서버 준비 상태](http://127.0.0.1:1420/health/ready)를 엽니다. Windows에서 별도의 로컬 서버가 1420 포트를 쓰고 있다면 그 서버를 먼저 종료하세요.

이 MacBook과 Windows 가상 컴퓨터는 각각 자신의 키를 보관하고 UTM 사설 네트워크에서 TLS로 서로를 인증합니다. Mac 웹 접속 주소, Docker 저장소, Windows 앱 장치 키는 이전과 같습니다.

연결 도우미를 다시 설치하려면 Mac에서 Docker 서버를 시작하고 Windows 바탕 화면에 로그인한 뒤 프로젝트 폴더에서 아래 명령을 실행합니다. 설치에는 Go 1.21 이상, UTM Guest Tools 및 Windows 로컬용 AKFES 앱이 필요합니다. 기존 인증서 쌍을 재사용합니다.

```zsh
python3 scripts/windows_mac_link/setup.py
```

## macOS에서 SQLite 개발 환경 실행

현재 사용하는 호스팅 서버는 없습니다. 아래 실행은 이 Mac 안에서만 동작하며,
가입 정보와 암호화 파일도 이 프로젝트의 `.local-test` 폴더에 저장합니다.

Finder에서 `START_AKFES.command`를 더블클릭하면 채팅 화면이 열립니다.
종료는 `STOP_AKFES.command`를 더블클릭합니다. 터미널에서는 다음 명령을 사용합니다.

```zsh
./START_LOCAL_TEST_MACOS.sh
```

스크립트는 프로젝트 전용 Python 가상환경과 Node 패키지를 확인한 뒤 SQLite,
FastAPI, Vite를 실행합니다. 일반 채팅의 요청 제한은 개발 전용 메모리 상태를,
실시간 알림은 프로세스 내부 전달을 사용합니다. 외부 Redis를 따로 실행하지 않는
기본 구성에서는 일반 가입·로그인·대화·메시지·암호화 파일은 테스트할 수 있지만,
Arduino 인증, 관리자 추가 인증, 이메일·전화 확인은 사용할 수 없습니다. 이 기능들은
약한 방식으로 우회하지 않고 실패하도록 되어 있습니다. 브라우저를 자동으로 열지
않으려면 `--no-browser`를 추가합니다.

종료할 때는 다음 명령을 사용합니다.

```zsh
./STOP_LOCAL_TEST_MACOS.sh
```

테스트 계정, SQLite 데이터베이스와 암호화 파일은 `.local-test`에 보존됩니다.
가입에 필요한 초대 코드는 실행 창과 `.local-test/invite-code.txt`에서 확인합니다.
재시작이나 새로고침 후에는 다시 로그인합니다. 같은 브라우저 프로필에 저장된
장치 키로 기존 대화를 읽습니다. 다른 브라우저는 새 기기로 표시되며 계정에서 Arduino 2차 인증을 켠 경우에 승인이 필요합니다.
기본 실행 주소는 `http://127.0.0.1:1420/`입니다.

### 로컬 관리 콘솔 열기

1. 먼저 같은 로컬 서버에서 본인 계정을 만들고 로그인합니다. 관리자로 사용할 실제 아이디를 확인합니다.
2. 프로젝트 폴더에서 `./START_LOCAL_TEST_MACOS.sh --admin-user 본인아이디`를 실행합니다.
3. 해당 계정으로 로그인한 뒤 **메뉴 → 관리자 패널**을 엽니다. 브라우저에서는 `http://127.0.0.1:1420/admin`으로도 열 수 있습니다.

관리자 지정은 이 Mac의 로컬 계정에만 적용됩니다. 설정을 해제하려면 `./START_LOCAL_TEST_MACOS.sh --clear-admin`을 실행합니다.
운영 현황, 사용자·장치 목록, 감사 기록은 로컬 데이터베이스에서 조회합니다.
계정 정지와 장치 폐기를 사용하려면 로컬 보안 Redis를 실행한 뒤 **관리자 보안 → TOTP 설정 시작**에서 인증 앱을 등록합니다.

Docker가 이미 준비된 Mac에서는 별도 터미널에서 로컬 인증 저장소를 실행할 수 있습니다.

```zsh
docker run --rm --publish 127.0.0.1:6379:6379 valkey/valkey:8-alpine valkey-server --save '' --appendonly no
```

관리 콘솔의 **운영 현황 → 관리 연결 상태**에서 연결 여부를 확인합니다. 이 컨테이너는 로컬 개발용입니다.

대화는 상대 아이디 검색 → 대화 요청 → 상대 수락 → 양쪽의 안전번호 비교·검증
순서로 시작합니다. 일반 메시지와 파일도 장치에서 암호화한 뒤 전송합니다.

### macOS 데스크톱 앱

Finder에서 `Mac 앱/AKFES Messenger.app` 아이콘을 더블클릭하면 브라우저와
별개의 **AKFES Messenger** 창이 열립니다. Dock에 이 앱을 끌어다 두어도 됩니다.
`START_MACOS_APP.command`도 같은 앱을 엽니다.

- 앱은 Mac의 Docker 서버(`127.0.0.1:1425`)에 연결합니다. Mac 웹과 같은 Wi-Fi의 친구용 웹이 이 서버의 계정·대화·파일을 함께 사용합니다. iPad에서 접속하려면 Mac의 Wi-Fi 친구 접속 창을 열어 두세요.
- 앱의 회원가입 화면에는 Docker 서버의 초대 코드가 자동 입력됩니다. 새 기기 2차 인증을 켠 계정은 첫 로그인 때 등록된 보드로 승인합니다. Mac 키체인이 이 앱의 기기 키를 보호합니다.
- 이전 SQLite 개발 서버의 계정과 대화는 그 서버에 보관됩니다. 예전 개발 데이터를 확인하려면 `START_AKFES.command`로 개발 웹을 여세요.
- 앱 창을 닫아도 Docker 서버는 계속 동작합니다. 서버를 종료하려면 `STOP_AKFES_DOCKER.command`를 사용하세요.
- 코드 수정 후 다시 만들려면 `./BUILD_MACOS_APP.sh`를 실행합니다. 자동 테스트는 이 빌드 과정에 포함하지 않습니다.

이 실행본은 이 Mac과 현재 프로젝트 폴더에 연결된 로컬 개발용 앱입니다.
프로젝트 폴더를 이동했다면 다시 빌드해야 합니다. 배포용 설치본·공증은 아직 준비하지 않았습니다.

### Android 앱을 Mac의 로컬 서버에 연결

1. Android 기기와 Mac을 같은 Wi-Fi에 연결합니다.
2. Finder에서 `START_ANDROID_SERVER.command`를 열고 연결 창을 켜 둡니다.
3. `Android 앱/AKFES Android Local.apk`를 Android 기기에 복사해서 설치합니다. 이 빌드는 Android 9 이상 ARM64 기기용입니다.
4. 앱을 열고 로그인합니다. 새 계정 생성에는 서버 창에서 안내하는 로컬 초대 코드를 사용합니다. 새 기기 로그인용 Arduino 2차 인증은 계정 설정을 따릅니다.

앱은 프로젝트의 로컬 서버에 HTTPS로 연결합니다. APK는 빌드할 때의 Mac 주소와 이 프로젝트의 공개 개발 인증서만 포함합니다. Mac 주소가 바뀌면 `./BUILD_ANDROID_APP.sh`로 APK를 다시 만든 뒤 업데이트합니다. 서버 연결 창에서 `Ctrl+C`를 누르면 Android용 연결을 닫습니다.

Android 로그인 화면에서 Mac 서버가 준비됐는지 확인할 수 있습니다. 연결에 실패하면 같은 Wi-Fi인지 확인하고 Mac의 연결 창을 연 뒤 앱에서 **연결 다시 확인**을 누릅니다. 같은 Wi-Fi 주소에서 연결 창을 새로 열 때 서버 인증서를 갱신하므로 기존 APK를 다시 설치할 필요가 없습니다.

빌드에는 JDK 17, Android SDK 36, Build Tools 35.0.0과 36.0.0, NDK 28.2.13676358 및 Rust `aarch64-linux-android` 타깃을 사용합니다. 프로젝트 전용 도구가 있으면 `.local-test/android-toolchain/activate.zsh`를 자동으로 읽습니다. 이 APK는 로컬 개발용입니다.

### iOS 앱을 같은 Mac에서 실행

웹 실행 파일을 먼저 실행하고 `client-source/ios/AKFESMessenger.xcodeproj`를
Xcode에서 엽니다. iPhone 시뮬레이터와 `Debug` 설정으로 실행하면 이 Mac의
`http://127.0.0.1:18001`에 연결합니다. 사용자 검색, 대화 요청·수락·거절을 지원합니다.
실물 iPhone의 `127.0.0.1`은 iPhone 자신을 가리키므로 이 기본 설정으로 Mac에
연결되지 않습니다. 실물 기기는 아래의 전용 설정으로 연결합니다.

### 내 iPhone에 설치하고 Mac에 연결

1. iOS 17 이상인 iPhone과 Mac을 같은 Wi-Fi에 연결합니다. Mac에서 `START_IPHONE_TEST.command`를
   더블클릭하고 열린 실행 창을 유지합니다. Mac 주소와 개발용 인증서, Xcode 연결
   설정을 자동 생성하고 HTTPS 연결을 시작합니다. 일반 Mac 웹 앱은 계속
   `http://127.0.0.1:1420/`에서 사용합니다.
2. iPhone을 USB 케이블로 Mac에 연결하고 잠금을 해제합니다. iPhone에
   `이 컴퓨터를 신뢰하겠습니까?`가 나타나면 본인이 신뢰를 선택합니다.
3. 열린 Xcode에서 `Xcode → Settings → Apple Accounts`로 이동해 본인의
   Apple 계정으로 로그인합니다. 프로젝트 폴더의 `.local-test/iphone/Signing.xcconfig`에
   `DEVELOPMENT_TEAM = 본인의팀ID`를 입력해 저장합니다. 파일이 없으면 새로 만드세요.
   이 설정은 이 Mac의 실기기 빌드에 사용되며 Git에서 제외됩니다.
   [Apple의 개인 기기 시험 안내](https://developer.apple.com/help/account/basics/about-your-developer-account)를 참고하세요.
4. Xcode 상단 실행 구성을 `AKFESMessenger-LocalPhone`으로 선택하고,
   실행 기기를 연결한 실제 iPhone으로 선택합니다. 요청되면 iPhone의
   `설정 → 개인정보 보호 및 보안 → 개발자 모드`를 켜고 재시동·확인을 완료합니다.
   [Apple의 개발자 모드 안내](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device)를 참고하세요.
5. Xcode의 ▶ 버튼 또는 `Command+R`을 누릅니다. Xcode가 본인 계정으로 앱을
   서명하고 iPhone에 설치합니다. 처음 열 때 로컬 네트워크 연결 요청은
   `허용`을 선택합니다. 연결 주소와 Mac의 개발용 인증서는 앱 안에 자동 포함됩니다.
6. iPhone 앱에서 새 아이디로 가입합니다. 초대 코드는 Mac 실행 창 또는
   `.local-test/invite-code.txt`에서 확인합니다. Mac 웹 앱에서는 다른 계정으로
   접속해 iPhone 계정에 대화를 요청하고, 수락과 안전번호 비교를 마친 뒤
   메시지·파일을 주고받습니다.

연결 주소는 실행 창의 `https://<Mac의 Wi-Fi 주소>:18443`입니다. 이 주소를 위한
인증서 검증과 WSS 실시간 연결을 함께 사용합니다. Mac의 Wi-Fi 주소가 바뀌면
시작 파일을 다시 실행하고 Xcode에서 `Command+R`로 앱을 갱신합니다.

`AKFES Local`은 일반 앱과 구분되는 별도 앱 ID를 사용하며, APNs 푸시를 제외한
실기기 시험 구성입니다. 시험 중에는 iPhone 앱을 화면에 열어 둡니다. 기존 웹
계정으로 iPhone에 로그인하거나 새 계정을 등록해 연결을 확인할 수 있습니다.
Arduino 2차 인증을 켠 기존 계정은 지원되는 기기에서 승인해 주세요. Mac의 계정·대화·파일은 기존
`.local-test`에 보존됩니다.

종료할 때는 `STOP_IPHONE_TEST.command`를 더블클릭합니다. iPhone 연결 실행 창에서
`Ctrl+C`를 누르면 HTTPS 연결만 종료되며, Mac 웹/API 종료는 종료 파일로 완료합니다.

| 증상 | 확인할 항목 |
| --- | --- |
| Team 또는 서명 오류 | Xcode Apple 계정 로그인, 본인 Team, LocalPhone 실행 구성 |
| iPhone이 실행 기기에 없음 | USB 연결, iPhone 잠금 해제와 컴퓨터 신뢰, Xcode의 Device Hub |
| 서버 연결 실패 | 같은 Wi-Fi, 실행 창 유지, 앱의 로컬 네트워크 권한, Mac 잠자기 상태 |
| 방화벽 알림 | 이번에 실행한 Node의 수신 연결을 허용 |
| 새 기기 승인 대기 | 계정의 Arduino 2차 인증이 켜져 있으면 기존 로그인 기기에서 보드와 표시된 확인 코드로 승인한 뒤 다시 로그인 |
| 주소가 바뀐 후 연결 실패 | 시작 파일 재실행 후 Xcode에서 앱 재빌드·설치 |

실물 iPhone에 실제 설치하려면 본인이 Apple 계정 로그인·기기 신뢰·개발자 모드를
완료해야 합니다. 이 단계는 Mac의 컴파일·시뮬레이터 검증과 별도로 확인합니다.

실제 iPhone 화면 조작을 포함한 검증은 루트에서 다음과 같이 실행합니다.

```zsh
./client-source/ios/Tests/run-ui-check.sh
```

가입 → 로그아웃 → 잘못된 비밀번호 거부 → 재로그인 → 대화 요청 → 안전번호 비교
→ 웹과 암호화 메시지·파일 교환 → iOS 파일 저장 → 앱 재실행을 시험합니다.
전용 시뮬레이터와 임시 데이터만 사용하고, 결과 화면과 Xcode 시험 결과는 출력된
`/tmp/akfes-ios-ui-...` 폴더에 보존합니다. Xcode의 iOS 27.2 런타임과 Chrome이
필요하며 포트 `1420`, `18001`, `18161`이 비어 있어야 합니다. 서명 없는 앱은
Keychain 접근이 실패하므로 이 실행기는 시뮬레이터용 로컬 서명을 적용합니다.

### 반복 검증

서버 회귀 검증은 `server-source/server`에서 `PYTHONPATH=. .venv/bin/python -m pytest -q`,
웹 빌드는 `client-source/client`에서 `npm run build`, 브라우저 검증은 같은 곳에서
`npm run test:e2e -- --grep 'two isolated'`로 실행합니다. 브라우저 시험은 실제
테스트 계정을 생성하므로 개발용 데이터에만 실행합니다.

Swift 세션·실시간 주소·암호화 호환 검증은 루트에서 다음과 같이 실행합니다.

```zsh
./client-source/ios/Tests/run-checks.sh
```

실행 중인 로컬 서버에 대한 네이티브 가입·검색·대화 요청·수락·거절·장치 증명·
세션 갱신·로그아웃 검증도 포함하려면 초대 코드 파일 경로를 인수로 추가합니다.
이 검증은 세 개의 시험 계정을 만들며 사용자 Keychain을 변경하지 않습니다.
짧은 시간에 반복하면 정상적인 가입 횟수 제한이 적용될 수 있습니다.

## Windows에서 실행

### Docker와 네이티브 앱 시작

Windows에서 Docker Desktop과 Node.js가 설치되어 있으면 PowerShell에서 프로젝트 폴더로 이동해 실행합니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\START_LOCAL_TEST.ps1 -NativeApp
```

PostgreSQL·Redis와 메시지 서버가 준비되면 `Windows-app\AKFES-Secure-Messenger.exe`가 열립니다. 앱과 같은 PC의 브라우저에서 `http://127.0.0.1:1420/`에 접속하면 두 계정 사이의 대화를 확인할 수 있습니다. 가입 코드는 실행 창과 `.local-test\windows-docker-invite.txt`에 표시됩니다.

`Windows-app` 폴더를 복사할 때는 안에 있는 DLL도 함께 복사합니다. 앱이 없으면 첫 실행 때 빌드합니다. 소스 수정 후 다시 빌드할 때는 Rust의 Windows 도구 체인과 Visual Studio C++ 빌드 도구를 설치한 뒤 `.\BUILD_WINDOWS_APP.ps1`을 실행합니다. 앱 실행에는 Microsoft Edge WebView2 Runtime이 필요합니다. 컨테이너는 `.\STOP_LOCAL_TEST.ps1`로 종료할 수 있습니다.

### Docker 없이 Windows 앱 또는 브라우저로 실행

Docker Desktop 오류를 우회할 수 있습니다. Python, Node.js와 npm이 설치된 Windows 노트북에서 실행하며 Arduino는 일반 채팅 테스트에 필요하지 않습니다.

PowerShell에서 프로젝트 폴더로 이동한 뒤 다음 명령을 실행하면 로컬 서버가 준비된 후 Windows 앱이 열립니다.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\START_LOCAL_TEST_NO_DOCKER.ps1 -NativeApp
```

브라우저 두 탭에서 검사하려면 같은 명령에서 `-NativeApp`을 생략합니다. 앱과 브라우저를 함께 쓰려면 앱이 열린 뒤 브라우저에서 `http://127.0.0.1:1420`에 접속합니다.

스크립트는 긴 경로 오류를 피하도록 `%LOCALAPPDATA%\AKFES-LocalTest\venv`에 Python 환경을 만들고 SQLite·FastAPI·Vite를 실행합니다. 이 개발용 구성은 요청 횟수 제한과 실시간 메시지 전달에 서버 프로세스의 메모리를 사용합니다.

### Windows 시험 서버 관리자 지정

예제 계정은 일반 사용자로 생성됩니다. 관리자 권한이 필요하면 해당 Windows 시험 서버에 운영자 계정으로 로그인해 `GET /api/profile/me` 응답의 `user_id`를 확인합니다. 아래 값에 그 UUID를 넣은 뒤 같은 PowerShell 창에서 사용 중인 시작 스크립트를 다시 실행합니다.

```powershell
$env:AKFES_LOCAL_ADMIN_USER_IDS = '["확인한 계정 UUID"]'
```

Docker에서 설정을 유지하려면 `.local-test\compose.env`의 `AKFES_LOCAL_ADMIN_USER_IDS`에 같은 JSON 배열을 작은따옴표로 감싸 저장합니다. 기존에 계정 이름으로 지정한 관리자도 이 절차로 이전합니다. 관리자 권한을 모두 해제하려면 목록을 `[]`로 비우고 다시 실행합니다.

## 권장 테스트 순서

1. 첫 번째 탭에서 `회원가입 또는 중단된 가입 복구`를 누릅니다.
2. 사용자 이름을 `alice-test`로 입력하고 테스트용 비밀번호와 PowerShell에 표시된 초대 코드를 입력합니다.
3. 두 번째 탭에서는 `bob-test` 계정을 만듭니다.
4. Alice에서 정확한 사용자 이름 `bob-test`를 검색하고 대화를 요청합니다.
5. Bob에서 요청을 수락합니다.
6. 양쪽에서 일반 메시지를 보내 다음 항목을 확인합니다.
   - 송수신
   - 온라인 상태
   - 입력 중 표시
   - 전송됨·읽음 표시
   - 대화 전환 후 작성 중인 초안 복원
7. 메시지를 50개 넘게 보낸 뒤 대화 상단의 `이전 메시지 불러오기`를 확인합니다.
8. 브라우저 개발자 도구의 Network에서 새 메시지 여러 개가 와도 짧은 시간 안에 대화 전체 요청이 반복 폭주하지 않는지 확인합니다.

비밀 메시지, 비밀 파일과 Arduino PIN은 보드가 있을 때 별도로 테스트합니다.

## 종료

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\STOP_LOCAL_TEST_NO_DOCKER.ps1
```

종료 명령은 이 스크립트가 실행한 API와 웹 프로세스만 정지하고 테스트 계정, SQLite 데이터베이스와 암호화 파일은 보존합니다. 다음 실행 때 같은 초대 코드와 데이터를 계속 사용합니다.

## macOS Docker 실구동 회귀 검증

Docker Desktop이 켜져 있고 서버 `.venv` 및 로컬 Node/Chrome 시험 도구가 준비된 상태에서 실행합니다. 운영 이미지 고정 파일의 PostgreSQL·Redis 이미지를 먼저 받아 둡니다. 아래 시험은 새 인증서와 임시 DB·Redis 컨테이너를 만들고 실제 운영 권한 파일을 적용합니다. 운영 서버와 운영 비밀값을 사용하지 않습니다.

```bash
cd server-source/server
AKFES_RUNTIME_STATE=$(PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py prepare)
PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py start "$AKFES_RUNTIME_STATE"
PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py verify "$AKFES_RUNTIME_STATE"
PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py browser "$AKFES_RUNTIME_STATE"
PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py cleanup "$AKFES_RUNTIME_STATE"
```

브라우저 검증에는 로컬 포트 `1420`, `18151`, `18152`, `18153`이 비어 있어야 합니다. DB와 Redis는 임의의 루프백 포트를 사용합니다. `cleanup`은 해당 시험 라벨을 확인한 컨테이너만 제거하며 임시 DB·Redis 데이터는 소멸합니다. 로그와 접근 권한이 제한된 임시 설정은 출력된 `/tmp/akfes-docker-check-.../` 경로에 남습니다. 브라우저 검사는 기본 설정에서 두 번째 기기로 로그인하고 일반 메시지를 확인합니다.

### 새 기기 Arduino 2차 인증 검증

빈 임시 DB에서 위의 `prepare`, `start`를 실행한 뒤 `verify`와 `browser` 대신 아래 명령을 실행합니다. 웹 포트는 `1435`입니다. 세 개의 브라우저에서 보드 등록, 2차 인증 켜기, 새 기기 승인, 끄기, 다음 기기의 비밀번호 로그인을 확인합니다. USB 보드와 키패드 입력은 시험용으로 모의합니다.

```bash
PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py hardware-browser "$AKFES_RUNTIME_STATE"
PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py cleanup "$AKFES_RUNTIME_STATE"
```

### 관리자 콘솔 검증

관리자 검증은 새 임시 데이터베이스로 실행합니다. `admin-browser`가 스키마와 운영 권한을 적용하고 웹 포트 `1434`에서 관리자와 일반 테스트 계정을 만듭니다. 실제 PostgreSQL·Redis 연결이 준비된 뒤 로그인, TOTP, 계정·장치 변경과 감사 기록을 브라우저에서 확인합니다.

```bash
cd server-source/server
AKFES_ADMIN_STATE=$(PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py prepare)
PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py start "$AKFES_ADMIN_STATE"
PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py admin-browser "$AKFES_ADMIN_STATE"
PYTHONPATH=. .venv/bin/python tests/runtime_docker_check.py cleanup "$AKFES_ADMIN_STATE"
```

## iPad와 웹의 통화 및 공통 화면

넓은 iPad 화면에서는 왼쪽 대화 목록과 오른쪽 채팅이 함께 표시됩니다.
작은 화면에서는 목록에서 대화를 선택해 이동합니다. 웹과 같은 파란색 계열,
보안 정보, 일반 보기·보안 보기 용어를 사용합니다. 표시 방식은 보호 수준을 바꾸지 않습니다.

1. Mac의 웹과 iPad 앱에 서로 다른 사용자로 로그인하고 대화 요청을 수락합니다.
2. 양쪽에서 **보안 정보**를 열어 서로 표시된 안전번호를 비교하고 확인합니다.
3. 대화 위쪽의 전화/카메라 버튼으로 통화를 시작하고, 상대 화면에서 **받기**를 누릅니다.
4. 처음 요청할 때 마이크와, 영상 통화라면 카메라 사용을 허용합니다. Mac 브라우저에도 별도 권한 창이 나올 수 있습니다.
5. 음소거·카메라 끄기·통화 종료를 각각 확인합니다. 같은 방에서는 이어폰을 사용하면 음성 되울림을 줄일 수 있습니다.

현재 iOS 통화는 앱을 화면에 열어 둔 상태에서 지원합니다. 앱을 뒤로 보내면
통화가 종료됩니다. 앱이 꺼져 있을 때 전화처럼 수신하는 기능과 네트워크
중계 서버는 아직 없습니다. 카메라가 없는 시뮬레이터의 영상 시험은 실제
iPad 카메라 시험을 대신하지 않습니다. 남은 기능 차이는 [기능 비교표](PLATFORM_PARITY_KO.md)에 기록합니다.
