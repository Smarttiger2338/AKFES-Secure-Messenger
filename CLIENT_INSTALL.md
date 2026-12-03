# 클라이언트 설치

현재 릴리스는 네이티브 앱을 직접 빌드해 설치하는 방식입니다. 클라이언트 소스용 복호화 키와 서비스 운영자가 알려준 앱 접속 주소를 준비하세요.

## 소스 열기

릴리스의 **Assets**에서 `AKFES-Client-Source.tar.gz.age`를 받습니다. 새 폴더에 이 파일을 두고 아래 명령을 실행하세요. `my-key.txt`는 본인의 수신 키 파일 경로로 바꿉니다. [릴리스 다운로드](https://github.com/Smarttiger2338/AKFES-Secure-Messenger/releases/latest) · [age 도구](https://age-encryption.org/)

```sh
age -d -i "my-key.txt" -o AKFES-Client-Source.tar.gz AKFES-Client-Source.tar.gz.age
tar -xzf AKFES-Client-Source.tar.gz
```

## Windows · macOS · Android

1. Node.js 22.12 이상과 Rust를 준비합니다. Windows에는 Visual Studio C++ 빌드 도구와 WebView2가, Mac에는 Xcode 명령줄 도구가 필요합니다. Android는 Android Studio에서 SDK 36, Build Tools 36.0.0, NDK 28.2.13676358을 준비하고 Rust에 `aarch64-linux-android` 타깃을 추가하세요. [플랫폼별 개발 도구 설정](https://v2.tauri.app/start/prerequisites/)
2. 압축을 푼 `client-source/client` 폴더에서 `npm ci`를 실행합니다. 같은 폴더의 `.env.local`에 `VITE_AKFES_API_BASE`를 운영자가 알려준 HTTPS 주소로 설정하세요. 인증·실시간 연결 주소가 별도인 경우 `VITE_AKFES_AUTH_BASE`와 `VITE_AKFES_WS_BASE`도 지정합니다. 해당 주소는 앱의 Tauri 설정에서 `connect-src`로 허용된 주소와 일치해야 합니다.
3. 같은 폴더에서 기기에 맞는 명령을 실행하고, 빌드가 끝나면 출력된 파일을 설치합니다.

| 기기 | 빌드 명령 | 설치 |
| --- | --- | --- |
| Windows | `npm run tauri -- build --bundles nsis` | Windows에서 빌드한 뒤 출력된 `-setup.exe`를 열어 설치 마법사를 진행합니다. |
| macOS 13 이상 | `npm run tauri -- build --bundles app` | Mac에서 빌드한 뒤 출력된 `.app`을 Finder의 **응용 프로그램** 폴더로 옮겨 엽니다. |
| Android 9 이상 · ARM64 | `npm run tauri -- android build --debug --target aarch64 --apk` | 개인 기기에서 USB 디버깅을 켜고 연결을 승인한 뒤 `adb install -r "APK파일경로"`로 생성된 개발용 APK를 설치합니다. |

## iPhone · iPad

1. Swift 6을 지원하는 Xcode에서 `client-source/ios/AKFESMessenger.xcodeproj`를 엽니다.
2. `AKFESMessenger` 타깃의 **Signing & Capabilities**에서 Push Notifications를 사용할 수 있는 개발 팀과 해당 팀의 고유한 번들 ID를 선택합니다. **Build Settings**의 `AKFES_API_BASE`와 `AKFES_AUTH_BASE`에는 안내받은 HTTPS 주소를 입력합니다.
3. iOS·iPadOS 17 이상 기기를 Mac에 연결하고 기기에서 **개발자 모드**를 켭니다. Xcode에서 `AKFESMessenger` 스킴과 연결한 기기를 선택한 뒤 **Run ▶**을 누르면 기기에 앱이 설치됩니다. [Apple 기기 실행 안내](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)
