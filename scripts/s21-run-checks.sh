#!/bin/bash
# s21-run-checks.sh — прогон проверок §6 ТЗ S21 с логами и шапками START/END/EXIT/DURATION.
# Использование: bash scripts/s21-run-checks.sh <префикс-логов> <команды...>
# Пример: bash scripts/s21-run-checks.sh s21-0 pnpm typecheck
set -u
PREFIX="$1"; shift
LOGDIR="${S21_LOGDIR:-$(pwd)/logs}"
mkdir -p "$LOGDIR"
N=0
for CMD in "$@"; do
  N=$((N+1))
  SAFE=$(echo "$CMD" | tr -c 'a-zA-Z0-9._-' '_' | sed 's/_+/_/g' | cut -c1-40)
  LOG="$LOGDIR/${PREFIX}-$(printf '%02d' $N)-${SAFE}.log"
  {
    echo "START $(date -u '+%Y-%m-%dT%H:%M:%SZ') CMD: $CMD"
  } > "$LOG"
  T0=$(date +%s)
  bash -c "$CMD" >> "$LOG" 2>&1
  RC=$?
  T1=$(date +%s)
  {
    echo "END $(date -u '+%Y-%m-%dT%H:%M:%SZ') EXIT CODE: $RC DURATION: $((T1-T0))s"
  } >> "$LOG"
  echo "[$PREFIX-$N] $CMD → exit $RC ($((T1-T0))s) → $LOG"
  if [ $RC -ne 0 ]; then LAST_FAIL=$RC; fi
done
exit ${LAST_FAIL:-0}
