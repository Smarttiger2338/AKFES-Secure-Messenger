#!/bin/zsh
cd "${0:A:h}"
./START_LOCAL_TEST_MACOS.sh
launch_result=$?
if [[ "$launch_result" -ne 0 ]]; then
  print 'AKFES를 시작하지 못했습니다. 위 안내를 확인해 주세요.'
fi
read '?Enter를 누르면 이 창을 닫습니다. '
exit "$launch_result"
