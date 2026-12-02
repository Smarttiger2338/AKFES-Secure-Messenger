#!/bin/zsh
cd "${0:A:h}" || exit 1
python3 scripts/local_docker.py start "$@"
result=$?
if (( result != 0 )) && [[ -t 0 ]]; then
  read '?안내를 확인한 뒤 Enter를 누르세요. '
fi
exit "$result"
