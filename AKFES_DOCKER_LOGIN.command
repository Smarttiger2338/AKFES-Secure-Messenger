#!/bin/zsh
cd "${0:A:h}" || exit 1
if [[ ! -t 1 ]]; then
  print -u2 '로그인 정보는 이 Mac의 터미널에서 확인해 주세요.'
  exit 1
fi
python3 scripts/local_docker.py login
result=$?
read '?로그인 정보를 확인한 뒤 Enter를 누르세요. '
printf '\033[2J\033[3J\033[H'
exit "$result"
