# AKFES Secure Messenger

AKFES는 종단간 암호화 메신저입니다. Windows, macOS, Android, iPhone·iPad에서 사용할 앱은 [클라이언트 설치 안내](CLIENT_INSTALL.md)를 참고하세요.

## 웹 서버의 동작 원리

보내는 기기가 메시지와 파일을 암호화합니다. 서버는 계정·기기를 인증하고 대화 참여 권한을 확인한 뒤 암호문을 저장합니다. 받는 기기는 실시간 알림을 받거나 다시 접속했을 때 암호문을 가져와 자기 기기에서 복호화합니다.

- [서버 코드](server/app/)
- [데이터베이스 스키마](server/migrations/)
- [라이선스](LICENSE) · [상표 정책](TRADEMARKS.md)
