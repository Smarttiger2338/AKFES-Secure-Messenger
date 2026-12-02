# Arduino 펌웨어

이 디렉터리에 게시하는 파일은 이 안내와 [암호화한 원본](firmware-source.tar.gz.age)입니다. 묶음에는 장치 키를 넣기 전의 스케치, 헤더, 준비 스크립트와 테스트 소스가 들어 있습니다. 복호화 키는 소유자가 따로 보관합니다. 일반 가입, 채팅, 파일 전송에는 펌웨어 원본이 필요하지 않습니다.

## 소유자 Mac에서 갱신

Python 3.9 이상과 [age](https://age-encryption.org/)가 필요합니다. 초기 설정에서는 저장소 밖에 다음과 같이 복호화 키를 한 번 생성합니다. 기존 암호화본을 갱신할 때는 같은 키를 사용합니다.

```sh
install -d -m 700 "$HOME/Library/Application Support/AKFES/firmware"
age-keygen -o "$HOME/Library/Application Support/AKFES/firmware/owner.agekey"
```

저장소 최상위 폴더에서 아래 명령을 실행하면 소유자만 읽을 수 있는 새 폴더에 여섯 파일을 복원합니다. 작업 폴더와 키는 Git 저장소 밖에 두세요. 키가 기본 경로와 다른 곳에 있으면 명령 이름 앞에 `--identity 경로`를 붙입니다.

```sh
python3 scripts/firmware_archive.py restore "$HOME/AKFES-firmware-work"
```

작업 폴더의 소스를 수정한 뒤 다음 명령으로 다시 암호화합니다. 도구는 장치 키가 주입된 스케치를 거부하고, 복호화한 여섯 파일이 수정본과 모두 일치할 때 게시 파일을 교체합니다.

```sh
python3 scripts/firmware_archive.py seal --source-dir "$HOME/AKFES-firmware-work"
python3 scripts/firmware_archive.py verify --source-dir "$HOME/AKFES-firmware-work"
```

검증을 마쳐도 작업 폴더에는 평문이 남습니다. Mac에 암호화본만 보관하려면 복구가 가능한지 확인한 후 해당 작업 사본을 정리하세요. 기존에 이 디렉터리의 무시된 경로에서 원본을 관리했다면 `--source-dir`을 생략해 그 원본을 사용할 수 있습니다.

복호화에는 원래 키가 필요합니다. 키 백업은 소유자가 관리하는 별도 보안 저장소에 보관하세요. 묶음에 새 소스가 필요할 때는 `scripts/firmware_archive.py`의 파일 목록도 갱신하세요. 장치별 키가 주입된 출력은 게시용 묶음에서 제외됩니다.
