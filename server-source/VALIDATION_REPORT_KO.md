# AKFES 서버 검증

## 공개 소스 검사

저장소 루트에서 다음 명령으로 Python 가상 환경을 준비합니다. GitHub Actions는 Python 3.12를 사용합니다.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install --require-hashes -r server-source/server/requirements.lock
(cd server-source/server && ../../.venv/bin/python -m compileall -q app tests && ../../.venv/bin/python -m pytest -q)
```

기본 테스트는 메모리 SQLite를 사용합니다. Compose가 설치돼 있으면 다음 명령으로 운영 구성의 구문을 독립적으로 확인할 수 있습니다.

```sh
docker compose -f server-source/deploy/vultr-production/docker-compose.yml --env-file server-source/deploy/vultr-production/.env.production.example config --no-interpolate --quiet
```

## 실행 중인 서비스 검사

Mac에서는 저장소 루트의 `AKFES 서버 열기.command` 메뉴에서 재시작 검사를 선택하면 별도의 Docker 프로젝트로 실행과 데이터 보존을 확인합니다.

자체 호스팅 환경에서는 [운영 배포 안내](deploy/vultr-production/README_KO.md)에 따라 서버를 시작한 뒤 `verify-production.sh`를 실행합니다. 이 검사는 설치된 서비스의 준비 상태, HTTPS 웹 응답과 포트 바인딩을 확인합니다.
