# AKFES Vultr 운영 배포

호스팅 서버를 별도로 운영할 때 사용하는 배포 구성입니다. 서버의 공인 주소는 운영자가 도메인의 DNS에서 설정합니다.

- 도메인: `api.akfes.pe.kr`
- 설치 위치: `/opt/akfes/app`
- 영구 데이터: `/opt/akfes/data`
- 운영 비밀값: `/opt/akfes/secrets`
- 백업: `/opt/akfes/backups`
- 외부 공개: Caddy의 `80/443`만
- API: 호스트 루프백 `127.0.0.1:18001`
- 인증/Arduino: 호스트 루프백 `127.0.0.1:18003`
- PostgreSQL과 두 Redis는 Docker 내부 네트워크에서만 접근 가능

## 서버와 웹 배포 파일 만들기

저장소 루트에서 Node.js 22와 PowerShell로 실행합니다.

```powershell
.\AKFES_RELEASE.ps1 -ServerOnly -BuildOnly
```

저장소 루트에 `AKFES-Server-Release.tar.gz`가 생기고 SHA-256이 표시됩니다. 패키지에는 `server-source/release/server-files.txt`에 지정한 파일과 웹 빌드가 기록한 자산만 들어갑니다. 서버 실행 파일이나 고정 웹 자산을 추가하면 이 목록도 갱신하세요.

SSH로 직접 배포하려면 호스팅 콘솔에서 서버의 ED25519 호스트 키 지문을 먼저 확인하세요. `AKFES_DEPLOY_SERVER`에는 SSH 호스트, `AKFES_DEPLOY_USER`에는 SSH 계정, `AKFES_DEPLOY_IDENTITY_FILE`에는 개인 키 파일 경로, `AKFES_DEPLOY_HOST_FINGERPRINT`에는 확인한 `SHA256:…` 지문을 지정합니다. 이후 `.\AKFES_RELEASE.ps1 -ServerOnly`를 실행하면 빌드한 파일을 전송합니다. 이미 만든 파일을 `DEPLOY_AKFES_VULTR_V10.ps1`로 전송할 때는 빌드 시 받은 SHA-256을 `-ExpectedArchiveHash`로 넘겨주세요.

## 최초 설치

서버 패키지를 `/opt/akfes/app`에 업로드한 후 실행합니다.

```bash
cd /opt/akfes/app/deploy/vultr-production
chmod +x *.sh
sudo ./first-install.sh
```

초대 코드는 서버의 `/opt/akfes/secrets/registration-invite.txt`에만 저장됩니다. 클라이언트 패키지에 포함하면 안 됩니다.

새 계정은 보드 없이 가입하고 로그인합니다. 보드 등록과 새 기기 로그인 2차 인증은 사용자가 각각 선택합니다. 기존 설치를 올릴 때는 스키마를 갱신하는 동안 이전 `REQUIRE_FIRST_DEVICE_ARDUINO` 값을 보존하세요. 이전에 하드웨어 승인을 요구했고 사용 가능한 보드가 있는 계정에는 기존 보호 수준을 한 번 이관합니다. SQL로 직접 마이그레이션한다면 012 스크립트의 `akfes.legacy_hardware_approval` 안내를 따르세요.

## 이후 서버 업데이트

새 서버 패키지를 별도 릴리스 경로에 풀고 `/opt/akfes/app`의 코드만 갱신합니다. `/opt/akfes/data`와 `/opt/akfes/secrets`는 교체하거나 삭제하지 않습니다. 코드 갱신 후 `sudo ./update-server.sh`를 실행하면 먼저 백업하고 기존 데이터와 비밀값을 유지한 채 이미지를 재빌드합니다.

## 클라이언트 독립 업데이트

클라이언트는 `https://api.akfes.pe.kr` 및 `wss://api.akfes.pe.kr`에 고정됩니다. 클라이언트 업데이트는 서버 컨테이너나 데이터베이스를 재설치하지 않습니다.

## iOS 푸시 알림 활성화

Apple Developer에서 발급한 APNs `.p8` 키를 `/opt/akfes/secrets/generated/node1-api/apns-key.p8`에 소유자 읽기 권한으로 저장합니다. `/opt/akfes/secrets/production.env`에는 `APNS_ENABLED=true`, `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_TOPIC=io.github.smarttiger2338.akfes.messenger.ios`를 설정합니다. 키 파일과 `APNS_TOKEN_ENCRYPTION_KEY`는 저장소나 클라이언트 패키지에 포함하면 안 됩니다.

서버는 APNs 장치 토큰을 별도 키로 암호화해 저장하며, 알림에는 발신자 이름이나 메시지 내용을 포함하지 않습니다. 로그아웃, 장치 폐기, 토큰 재할당, APNs의 영구 무효 응답이 발생하면 등록을 제거합니다.

호환성 수정 배포 시 서버를 먼저 갱신한 뒤 웹·데스크톱·iOS 클라이언트를 갱신합니다. `update-server.sh`가 보안 Redis ACL과 DB 권한 파일도 반영하도록 전체 배포 디렉터리를 함께 배포해야 합니다. API 프로세스만 재시작하면 푸시 등록 제한 키와 로그아웃 삭제 쿼리에 필요한 권한이 반영되지 않습니다. 메시지 조회의 `include_session_starts=true`와 `session_starts`는 선택적 확장으로 기존 E2EE v4 클라이언트의 페이지·커서 형식을 유지합니다. E2EE v1~v3 클라이언트와의 암호화 하향 호환은 제공하지 않습니다.
