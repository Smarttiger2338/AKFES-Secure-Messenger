# AKFES 서버

웹·데스크톱·모바일 클라이언트가 함께 사용하는 인증, 메시지, 파일, 커뮤니티 API와 배포 구성이 이 디렉터리에 있습니다. 웹 화면의 원본은 [클라이언트 소스](../client-source/client)에 있습니다.

| 경로 | 용도 |
| --- | --- |
| [server/app](server/app) | FastAPI 서버와 WebSocket 처리 |
| [server/migrations](server/migrations) | 데이터베이스 변경 스크립트 |
| [server/tests](server/tests) | API, 권한, 메시지 호환성과 배포 설정 테스트 |
| [deploy/macos-local](deploy/macos-local) | Mac의 PostgreSQL·Redis·웹 구성 |
| [deploy/windows-local](deploy/windows-local) | Windows 개발용 Docker 구성 |
| [deploy/vultr-production](deploy/vultr-production/README_KO.md) | 운영자 관리 호스트용 배포 구성 |

## 실행

Mac에서 저장소 루트의 `AKFES 서버 열기.command`를 실행한 뒤 웹 메신저 또는 관리자 패널을 선택합니다. 기본 웹 주소는 `http://127.0.0.1:1425/`입니다. 같은 Wi-Fi에서 접속하거나 가입 코드를 확인하는 방법은 [로컬 사용 안내](../LOCAL_TEST_GUIDE_KO.md)에 있습니다.

운영 환경에서 Caddy가 웹과 API를 제공하고 PostgreSQL·Redis는 Docker 내부 네트워크를 사용합니다. 운영 호스트의 초대 코드는 `sudo akfes-invite`로 확인합니다. [운영 배포 안내](deploy/vultr-production/README_KO.md)

## 장치 승인과 Arduino

Windows 키패드 펌웨어는 PIN을 Arduino의 4×3/4×4 키패드에서 직접 두 번 등록합니다. 서버는 등록 시 받은 PIN 검증 키를 장치별 AES Key Wrap으로 보호합니다. 구버전 저장 형식은 해당 보드가 다음 인증에 성공하면 갱신됩니다. 새 저장 형식을 쓰기 전에 인증 서버를 모두 같은 버전으로 갱신하세요.

가입 시 보드 등록을 건너뛸 수 있습니다. 나중에 첫 보드를 등록할 때는 펌웨어가 준비된 Windows 앱에서 계정 비밀번호를 다시 입력하고 현재 로그인 기기의 키를 증명합니다. 등록한 보드로 인증해야 비밀 메시지·파일을 사용할 수 있습니다.

등록을 수행하는 PC는 장치 키와 키패드가 생성한 검증 키를 처리하므로 신뢰하는 PC에서 등록하세요. 이 프로토콜은 등록 PC로부터 보드의 신원을 독립적으로 증명하지 않습니다.

새 기기 로그인용 Arduino 2차 인증은 계정별로 선택하며 새 계정에서는 꺼져 있습니다. **기기 관리**에서 보드와 비밀번호로 설정을 변경할 수 있습니다. 켠 계정에서는 새 기기에 보드를 연결하거나, 기존 로그인 기기에서 보드와 새 기기의 확인 코드로 승인한 후 다시 로그인합니다. 다른 기기의 연결을 해제할 때는 계정 비밀번호를 확인합니다.

## 검증

저장소 루트에서 Python 3.12로 서버 테스트를 실행합니다.

```sh
cd server-source/server
python3 -m venv .venv
.venv/bin/python -m pip install --require-hashes -r requirements.lock
.venv/bin/python -m compileall -q app tests
.venv/bin/python -m pytest -q
```

- **Docker 구성**은 저장소 루트에서 아래 명령으로 검사합니다.

  ```sh
  docker compose -f server-source/deploy/vultr-production/docker-compose.yml --env-file server-source/deploy/vultr-production/.env.production.example config --no-interpolate --quiet
  ```

- **로컬 서버**는 `AKFES 서버 열기.command`의 재시작 검사로 데이터 보존을 확인합니다. [PostgreSQL·Redis 및 브라우저 검증](../LOCAL_TEST_GUIDE_KO.md#macos-docker-실구동-회귀-검증)
- **자체 호스팅 서버**는 설치 후 `verify-production.sh`로 서비스 준비 상태, HTTPS 응답과 포트 바인딩을 확인합니다. [검사 스크립트](deploy/vultr-production/verify-production.sh)
