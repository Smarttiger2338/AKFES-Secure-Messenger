#!/bin/zsh
cd "${0:A:h}" || exit 1
if (( $# )); then
  exec python3 scripts/friend_access.py "$@"
fi
print 'AKFES 친구 접속'
print '친구가 처음 접속하려면 Tailscale에서 akfes-messenger 장치 공유를 수락해야 합니다.'
PS3='번호를 선택하세요  '
select task in '친구에게 보낼 대화 링크 만들기' '친구용 가입 코드 보기' '친구 접속 켜기' '연결 상태 확인' '친구 접속 끄기' '닫기'; do
  case "$REPLY" in
    1) action=link ;;
    2) action=invite ;;
    3) action=start ;;
    4) action=status ;;
    5) action=stop ;;
    6) exit 0 ;;
    *) continue ;;
  esac
  python3 scripts/friend_access.py "$action"
  print
  REPLY=
done
