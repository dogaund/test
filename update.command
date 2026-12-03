#!/bin/sh
cd "$(dirname "$0")" || exit 1
node scripts/install-update.mjs "$@"
result=$?
printf '\nНажмите Enter, чтобы закрыть окно.'
read -r answer
exit "$result"
