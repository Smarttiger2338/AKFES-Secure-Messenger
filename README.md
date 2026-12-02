# AKFES Secure Messenger

웹, macOS, Windows, Android, iPhone·iPad에서 메시지와 파일을 주고받는 자체 호스팅 종단간 암호화 메신저입니다.

## 프로젝트 구조

| 구성 | 역할 | 코드와 문서 |
| --- | --- | --- |
| 클라이언트 | 웹과 데스크톱·Android 앱은 React 화면을 공유하고, iPhone·iPad 앱은 SwiftUI를 사용합니다. | [React·Tauri](client-source/client/) · [SwiftUI](client-source/ios/) · [Rust 암호화 코어](client-source/akfes-core/) · [빌드 안내](client-source/README_KO.md) |
| 서버 | FastAPI가 계정·기기 인증, 암호화된 메시지·파일 전달, 관리자 기능을 담당합니다. 로컬 Docker 구성은 PostgreSQL과 Redis를 사용합니다. | [서버 코드](server-source/server/) · [배포 구성](server-source/deploy/) · [운영 안내](server-source/README_KO.md) |
| Arduino | 키패드가 달린 보드로 비밀채팅을 열고, 원하는 계정은 새 기기 로그인도 승인할 수 있습니다. 공개 저장소에는 암호화된 펌웨어 원본을 보관합니다. | [펌웨어와 복원 안내](client-source/arduino/) |

## 가입과 기기 관리

- **가입**할 때 보드를 등록하거나 건너뛰고 일반 대화를 시작할 수 있습니다. 나중에 비밀채팅을 쓰려면 Windows 앱에서 첫 보드를 등록하세요.
- **새 기기 로그인**은 기본적으로 비밀번호를 사용합니다. 등록된 보드로 추가 확인하려면 **메뉴 → 기기 관리 → 새 기기 로그인 시 Arduino 확인**을 켜세요.
- **기기 관리**에서 로그인한 기기를 확인하고, 비밀번호로 다른 기기의 연결을 해제할 수 있습니다.

## Mac에서 실행

1. Finder에서 `AKFES 서버 열기.command`를 더블클릭합니다.
2. **Enter**를 누르면 메신저가 열립니다. 관리자 패널은 **2**를 입력하고 **Enter**를 누릅니다.

초대 코드, 같은 Wi-Fi에서 접속하는 방법, Windows·SQLite 개발 환경은 [로컬 실행 안내](LOCAL_TEST_GUIDE_KO.md)를 참고하세요.

## 개발과 기여

인증·암호화 규약 변경에는 유지관리자 검토와 보안 검증이 필요합니다. [구조](ARCHITECTURE.md) · [기여 방법](CONTRIBUTING.md) · [보안 정책 및 제보](SECURITY.md)

UI와 프로토콜의 변경 범위는 별도 문서에서 관리합니다. [디자인 원칙](docs/DESIGN_FOUNDATIONS.md) · [커스터마이징 범위](docs/CUSTOMIZATION_BOUNDARY.md) · [프로토콜 변경 절차](docs/PROTOCOL_GOVERNANCE.md)

게시 전에는 다음 명령으로 작업 파일, 스테이징 영역, Git 이력과 암호화된 펌웨어를 검사하세요.

```sh
python3 scripts/check_publish.py --staged --history --require-firmware-archive
```

소스에는 MIT 라이선스가 적용됩니다. AKFES 이름·로고·공식 배포물에는 별도의 상표 정책이 적용됩니다. [라이선스](LICENSE) · [상표 정책](TRADEMARKS.md)
