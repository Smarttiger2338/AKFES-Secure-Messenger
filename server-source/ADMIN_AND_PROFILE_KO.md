# 관리자 패널과 프로필 설정

승인된 장치에서 관리자 계정으로 로그인한 뒤 **메뉴 → 관리자 패널**을 엽니다. 웹에서는 배포한 웹 주소의 `/admin`에서도 열립니다. 운영 서버는 배포 설정의 `ADMIN_USER_IDS`에 등록된 계정에 관리자 권한을 부여합니다. 목록이 비어 있으면 일반 서비스는 계속 동작하고 관리자 패널은 닫힙니다. 로컬 설정은 [Mac 로컬 실행 안내](../LOCAL_TEST_GUIDE_KO.md#로컬-관리-콘솔-열기)를 따릅니다.

기존 운영 서버를 업그레이드하기 전에 현재 관리자 패널의 **사용자 → 해당 운영자 → 사용자 ID**에서 각 운영자가 관리하는 계정의 UUID를 확인합니다. 새 설치에서는 운영자가 직접 계정을 만든 뒤 그 계정으로 로그인해 `GET /api/profile/me` 응답의 `user_id`를 확인합니다. `/opt/akfes/app/deploy/vultr-production/.env.production`에 `ADMIN_USER_IDS='["확인한 계정 UUID"]'` 형식으로 저장하고 재배포합니다. 운영 설정에 남은 `ADMIN_USERNAMES`는 권한을 부여하지 않습니다.

- **운영 현황**에서 전체 사용자, 정상·정지 계정, 승인·승인 대기 장치, 최근 24시간의 감사 기록을 확인합니다. 추가 인증 저장소의 연결 상태도 여기에서 확인할 수 있습니다.
- **사용자**에서 아이디·닉네임과 상태로 검색합니다. 사용자를 열면 등록 장치와 최근 접속을 확인하고, 계정 정지·재활성화 또는 장치 폐기를 할 수 있습니다.
- **감사 기록**에서 작업, 관리자 아이디, 장치 ID, 사유를 검색하고 결과를 필터링합니다. 작업 사유에는 비밀번호, 인증 코드, 대화 내용을 입력하지 않습니다.
- **관리자 보안**에서 비밀번호를 확인하고 인증 앱으로 QR을 스캔한 뒤 6자리 등록 코드를 입력합니다. 서버에 설정된 웹 주소에서는 패스키를 추가할 수 있습니다.

계정·장치 변경에는 사유와 작업별 추가 인증이 필요합니다. 계정 정지는 기존 세션을 종료합니다. 장치 폐기는 해당 장치를 차단하며 계정을 재활성화해도 폐기 상태가 유지됩니다. 대화와 파일은 참여자의 장치에서 복호화됩니다.

## 이메일 인증 연결

비밀값은 `/opt/akfes/secrets/production.env`에 추가합니다.

```text
EMAIL_SMTP_PASSWORD=SMTP_PASSWORD
```

비밀이 아닌 값은 `/opt/akfes/app/deploy/vultr-production/.env.production`에 설정합니다.

```text
EMAIL_SMTP_HOST=smtp.example.com
EMAIL_SMTP_PORT=587
EMAIL_SMTP_USERNAME=mailer@example.com
EMAIL_FROM=mailer@example.com
EMAIL_SMTP_STARTTLS=true
```

## 휴대전화 인증 연결

SMS 서비스 앞에 HTTPS 웹훅을 두고 다음 값을 설정합니다.

```text
SMS_WEBHOOK_URL=https://sms-gateway.example.com/send
SMS_WEBHOOK_BEARER=WEBHOOK_SECRET
```

AKFES는 웹훅에 `{"to":"+821012345678","message":"AKFES 인증 코드: 123456"}` 형식의 JSON을 전송합니다. 실제 SMS 업체 키는 브라우저나 AKFES 데이터베이스에 저장하지 않습니다.

설정 후 기존 `DEPLOY_AKFES_VULTR_V10.ps1`을 다시 실행하면 적용됩니다.
