#!/bin/zsh
cd "${0:A:h}"
./STOP_LOCAL_TEST_MACOS.sh
stop_result=$?
read '?Enter를 누르면 이 창을 닫습니다. '
exit "$stop_result"
