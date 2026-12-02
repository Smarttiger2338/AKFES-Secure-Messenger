#!/bin/zsh
cd "${0:A:h}" || exit 1

destination=messenger
check_mode=''
if (( $# == 0 )) && [[ -t 0 && -t 1 ]]; then
  print 'AKFES 서버 열기'
  print '  1  메신저 열기 (기본)'
  print '  2  관리자 패널 열기'
  print '  3  빠른 검사 (Docker 없이)'
  print '  4  재시작 검사 (임시 Docker 서버)'
  print '  5  Wi-Fi 친구 웹 열기'
  print '  0  닫기'
  while true; do
    read -r 'choice?번호를 입력하세요. Enter만 누르면 메신저를 엽니다. ' || exit 0
    case "$choice" in
      ''|1) break ;;
      2) destination=admin; break ;;
      3) check_mode=quick; break ;;
      4) check_mode=restart; break ;;
      5) exec python3 scripts/wifi_access.py ;;
      0) exit 0 ;;
      *) print '0~5 중에서 선택해 주세요.' ;;
    esac
  done
fi

case "${1:-}" in
  --check) check_mode=quick ;;
  --check-restart) check_mode=restart ;;
esac

if [[ -n "$check_mode" ]]; then
  if (( $# > 1 )); then
    print -u2 '검사하려면 --check 또는 --check-restart 하나만 지정해 주세요.'
    exit 2
  fi
  python3 scripts/check_local_server.py "$check_mode"
  result=$?
  if (( $# == 0 )) && [[ -t 0 && -t 1 ]]; then
    read -r '?결과를 확인한 뒤 Enter를 눌러 창을 닫으세요. '
  fi
  exit "$result"
fi

exec ./START_AKFES_DOCKER.command --open "$destination" "$@"
