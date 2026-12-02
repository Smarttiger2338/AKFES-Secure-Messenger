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

## 실행 및 검증

Mac에서 저장소 루트의 `AKFES 서버 열기.command`를 실행하면 로컬 웹과 관리자 패널을 이용할 수 있습니다. 장치별 연결 절차와 초대 코드 확인 방법은 [로컬 사용 안내](../LOCAL_TEST_GUIDE_KO.md)를 참조하세요. 서버 소스 검증은 [검사 방법](VALIDATION_REPORT_KO.md)에 있습니다.

운영 배포 패키지는 같은 출처에서 웹과 API를 제공합니다. Caddy가 80/443에서 요청을 받고 PostgreSQL·Redis는 Docker 내부 네트워크를 사용합니다. 운영 호스트의 초대 코드는 `sudo akfes-invite`로 확인합니다.

## 장치 승인과 Arduino

Windows 키패드 펌웨어는 PIN을 Arduino의 4×3/4×4 키패드에서 직접 두 번 등록합니다. 서버는 등록 시 받은 PIN 검증 키를 장치별 AES Key Wrap으로 보호합니다. 구버전 저장 형식은 해당 보드가 다음 인증에 성공하면 갱신됩니다. 새 저장 형식을 쓰기 전에 인증 서버를 모두 같은 버전으로 갱신하세요.

최초 등록 장치가 승인 대기 중이고 계정에서 이전에 승인한 장치가 없을 때 `/api/arduino/bootstrap-provisioning`이 장치 전용 키를 제공합니다. 첫 장치 승인은 키패드 등록과 챌린지 인증을 마친 뒤 진행합니다. 승인된 장치에서 펌웨어를 다시 설정하거나 PIN을 변경할 때는 기존 보드로 인증하고 PIN 변경 절차를 사용하세요.

등록을 수행하는 PC는 장치 키와 키패드가 생성한 검증 키를 처리하므로 신뢰하는 PC에서 등록하세요. 이 프로토콜은 등록 PC로부터 보드의 신원을 독립적으로 증명하지 않습니다.

웹 브라우저는 독립 E2EE 장치로 등록됩니다. 일반 설정에서 새 장치는 이미 승인된 웹이나 데스크톱 장치에서 확인 코드와 계정 비밀번호를 입력해 승인합니다. 첫 장치부터 하드웨어 승인을 요구하는 설치에서는 Arduino 절차를 사용합니다.
