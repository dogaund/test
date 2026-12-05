#!/bin/bash
# Очередь живого A/B на dahl для GitHub Actions (порт s21-run-queue-dahl5.sh).
# Методики строго по одной. Перед каждой — health-gate (живой смоук с
# проверкой ненулевых токенов), авто-unblock dahl, паузы между прогонами.
# Готовые методики (<out>/<X>.result.json) пропускаются, прерванные
# докатываются по --resume. Вызов: scripts/ci-ab-queue-dahl.sh <OUT>
# Параметры (ревизия 2026-12-04, вторая очередь на klio):
#   AB_PROVIDER     — провайдер для unblock (dahl | klio), по умолчанию dahl
#   AB_CFG_SUFFIX   — суффикс конфигов bench/arch7-ab.config.<X>.<suffix>.json
#   AB_LIVE_BRANCH  — ветка пульса (ab-live | ab-live-klio)
#   AB_QUEUE        — порядок методик через пробел (X0 всегда первым)
set -u
AB_PROVIDER="${AB_PROVIDER:-dahl}"
AB_CFG_SUFFIX="${AB_CFG_SUFFIX:-dahl}"
AB_LIVE_BRANCH="${AB_LIVE_BRANCH:-ab-live}"
OUT="${1:-reports/arch7-ab/ci-dahl}"
HUB=http://127.0.0.1:3000
mkdir -p "$OUT" logs
QLOG="$OUT/queue.log"
export ARCH7_AB_INTER_RUN_DELAY_MS="${ARCH7_AB_INTER_RUN_DELAY_MS:-15000}"
export ARCH7_AB_INFRA_RETRY_DELAY_MS="${ARCH7_AB_INFRA_RETRY_DELAY_MS:-30000}"
export MCP_BENCH_HUB_URL=$HUB
CAL="$PWD/$OUT/X0/X0.result.json"
log () { echo "[queue] $* $(date -u +%m-%dT%H:%M:%S)" | tee -a "$QLOG"; }

# Пульс: каждые 10 мин снимок $OUT (queue.log, runs.json, result.json) +
# heartbeat.json форс-пушится в ветку ab-live — прогон виден снаружи вживую,
# а надзор отличает «идёт» от «встал» по свежести пульса.
heartbeat () {
  [ -n "${GH_TOKEN:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] || return 0
  local d=/tmp/ab-live
  while true; do
    rm -rf "$d"; mkdir -p "$d"
    (cd "$OUT" && find . -maxdepth 2 \( -name 'queue.log' -o -name '*.runs.json' -o -name '*.result.json' \) -print0 | xargs -0 -r cp --parents -t "$d")
    [ -f logs/gate.log ] && tail -n 150 logs/gate.log | grep -viE 'bearer|sk-[a-z0-9]|api[_-]?key|authorization' > "$d/gate.log.tail" || true
    node -e '
      const fs=require("fs"),path=require("path");const d=process.argv[1];const out={at:new Date().toISOString(),run:process.env.GITHUB_RUN_ID,chain:process.env.AB_CHAIN,experiments:{}};
      for(const x of fs.readdirSync(d)){const f=path.join(d,x,x+".runs.json");if(!fs.existsSync(f))continue;const r=JSON.parse(fs.readFileSync(f));const c={};for(const e of r)c[e.failureClass]=(c[e.failureClass]||0)+1;out.experiments[x]={runs:r.length,classes:c,done:fs.existsSync(path.join(d,x,x+".result.json"))||fs.existsSync(path.join(d,x,"X9.result.json"))}}
      try{out.spendUsd=fs.readFileSync(process.argv[2],"utf8").trim();out.budgetUsd=process.env.AB_BUDGET_USD||null;out.budgetStop=fs.existsSync(process.argv[3]);try{out.http402=+fs.readFileSync(process.argv[3].replace("BUDGET_STOP","n402"),"utf8")}catch{}}catch{}
      try{const q=fs.readFileSync(path.join(d,"queue.log"),"utf8").trim().split("\n");out.lastQueueLine=q[q.length-1]}catch{}
      fs.writeFileSync(path.join(d,"heartbeat.json"),JSON.stringify(out,null,2))' "$d" "$OUT/spend.usd" "$OUT/BUDGET_STOP" 2>/dev/null
    (cd "$d" && git init -q && git checkout -q -b "$AB_LIVE_BRANCH" && git add -A && \
      git -c user.name=ab-bot -c user.email=ab-bot@users.noreply.github.com commit -qm "heartbeat $(date -u +%FT%TZ)" && \
      git push -q -f "https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" "$AB_LIVE_BRANCH") >/dev/null 2>&1
    sleep 600
  done
}
heartbeat &
HB_PID=$!

# Бюджет-гард (2026-12-04, klio: $1 на ключ). AB_BUDGET_USD — потолок расхода
# ЭТОЙ задачи (оценка по токенам runs.json × тариф AB_PRICE_IN/OUT за 1M,
# накопительно по звеньям, т.к. runs.json восстанавливается из ветки результатов).
# Пусто — гард выключен (dahl бесплатный). Также стоп по 402/insufficient в логах.
# При срабатывании: файл $OUT/BUDGET_STOP, убить прогон, следующее звено не пускается.
spend_usd () {
  node -e '
    const fs=require("fs"),path=require("path");const d=process.argv[1];const pi=+process.env.AB_PRICE_IN||0,po=+process.env.AB_PRICE_OUT||0;let i=0,o=0;
    const q=(process.env.AB_QUEUE||"").split(/\s+/).filter(Boolean);for(const x of fs.readdirSync(d)){if(q.length&&!q.includes(x))continue;const f=path.join(d,x,x+".runs.json");if(!fs.existsSync(f))continue;for(const e of JSON.parse(fs.readFileSync(f))){const m=e.metrics||{};i+=(m.inputTokens||0)+(m.cacheReadInputTokens||0)+(m.cacheCreationInputTokens||0);o+=(m.outputTokens||0)}}
    console.log(((i*pi+o*po)/1e6).toFixed(4))' "$OUT" 2>/dev/null || echo 0
}
budget_guard () {
  [ -n "${AB_BUDGET_USD:-}" ] || return 0
  while true; do
    local s; s=$(spend_usd); echo "$s" > "$OUT/spend.usd"
    local why=""
    awk -v s="$s" -v b="$AB_BUDGET_USD" 'BEGIN{exit !(s+0>=b+0)}' && why="расход \$$s ≥ бюджет \$$AB_BUDGET_USD"
    # 402 одного ключа — не стоп (хаб выводит ключ в quota и ротирует остальные);
    # стоп, только если пустых ответов много (все ключи сели): ≥ AB_402_STOP строк.
    local n402; n402=$(cat logs/run-*.log logs/hub.log 2>/dev/null | grep -ciE 'HTTP 402|insufficient[_ ](balance|credits?|funds)')
    echo "${n402:-0}" > "$OUT/n402"
    [ "${n402:-0}" -ge "${AB_402_STOP:-200}" ] && why="${why:+$why; }402/insufficient balance: $n402 строк в логах"
    if [ -n "$why" ]; then
      echo "$why" > "$OUT/BUDGET_STOP"; log "БЮДЖЕТ-СТОП: $why"
      pkill -f arch7-live-ab.mjs 2>/dev/null; return 0
    fi
    sleep 60
  done
}
budget_guard &
BG_PID=$!
trap 'kill $HB_PID $BG_PID 2>/dev/null' EXIT


hub_up () { curl -s -o /dev/null --max-time 5 "$HUB/api/agent/projects"; }

ensure_hub () {
  hub_up && return 0
  log "hub старт"
  nohup pnpm start > logs/hub.log 2>&1 &
  for i in $(seq 1 60); do sleep 3; hub_up && { log "hub up"; return 0; }; done
  log "hub НЕ поднялся"; return 1
}

unblock () {
  curl -s -X POST -H "Content-Type: application/json" -d '{}' --max-time 8 \
    "$HUB/api/llm-providers/$AB_PROVIDER/unblock" >/dev/null 2>&1 || true
}

health_gate () { # $1 config $2 experiment $3 extra
  local smdir="/tmp/gate-$(date +%s)"
  timeout 1200 node scripts/arch7-live-ab.mjs --config "bench/$1" --experiment "$2" $3 \
    --smoke --output "$smdir" >> logs/gate.log 2>&1
  local ok=0 f
  for f in "$smdir"/*.metrics.json; do
    [ -e "$f" ] || continue
    node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1]));process.exit((m.inputTokens||0)>0&&!m.failure?0:1)' "$f" && ok=1
  done
  rm -rf "$smdir"
  echo "$ok"
}

run_exp () { # $1 config $2 experiment $3 outdir $4 extra
  local cfg="$1" exp="$2" out="$3" extra="${4:-}"
  local dir="$OUT/$out"
  [ -f "$OUT/BUDGET_STOP" ] && { log "$out пропуск: BUDGET_STOP"; return 1; }
  # AB_REPS (2026-12-05): добор повторов к готовой методике. Готовый result.json
  # с меньшим числом повторов (и без окончательного стопа) откладывается в
  # *.result.prev.json — прогон идёт с --resume от чекпоинта runs.json.
  if [ -n "${AB_REPS:-}" ] && [ -f "$dir/$out.result.json" ]; then
    local reopen; reopen=$(node scripts/ab-reps-reopen.mjs "$dir/$out.result.json" "$dir/$out.runs.json" "$AB_REPS" 2>>"$QLOG")
    if [ "$reopen" = "reopen" ]; then mv -f "$dir/$out.result.json" "$dir/$out.result.prev.json"; log "$out добор до $AB_REPS повторов (result → result.prev.json)"; fi
  fi
  if [ -f "$dir/$out.result.json" ] || [ -f "$dir/$exp.result.json" ]; then log "$out уже готов — пропуск"; return 0; fi
  local reps_arg=""; [ -n "${AB_REPS:-}" ] && reps_arg="--reps $AB_REPS"
  local cal=""; [ "$exp" != "X0" ] && cal="--calibration $CAL"
  local gate=0 try
  for try in $(seq 1 60); do
    ensure_hub || { sleep 60; continue; }
    unblock
    gate=$(health_gate "$cfg" "$exp" "$extra")
    [ "$gate" = "1" ] && break
    log "$out health-gate #$try не прошёл — жду 2 мин"
    sleep 120
  done
  [ "$gate" = "1" ] || { log "$out health-gate не прошёл за 60 попыток — пропуск до следующего звена"; return 1; }
  mkdir -p "$dir"
  local rc i
  for i in 0 1 2 3; do
    ensure_hub || { sleep 60; continue; }
    unblock
    log "$out старт (попытка $i)"
    # --reps только основному прогону: смоук health-gate с --reps N прогнал бы N повторов
    node scripts/arch7-live-ab.mjs --config "bench/$cfg" --experiment "$exp" --early-stop \
      $extra $reps_arg $cal --resume "$dir" --output "$dir" >> "logs/run-$out.log" 2>&1
    rc=$?
    log "$out финиш rc=$rc"
    [ -f "$OUT/BUDGET_STOP" ] && break
    [ $rc -eq 0 ] && break
    sleep 60
  done
  sleep 10
}

# Порядок по умолчанию (dahl, ревизия 2026-12-04): методики без кэша ушли
# в очередь klio; на dahl остаются зависящие от кэша/reasoning:
# X0 → X7 (ревизия 2026-12-05: кэшевые X1/X8/X9a/b/X12 ушли на sandbase —
# бесплатный кэш с TTL ≥15 мин, без перегруза dahl).
AB_QUEUE="${AB_QUEUE:-X0 X7}"
for x in $AB_QUEUE; do
  cfg="arch7-ab.config.$x.$AB_CFG_SUFFIX.json"
  case "$x" in
    X0) run_exp "$cfg" X0 X0 "--reps 5" ;;
    X2) run_exp "$cfg" X2 X2 "--reps 5" ;;
    X9-explore-scout)    run_exp "$cfg" X9 X9-explore-scout    "--methodology explore-scout" ;;
    X9-phase-checkpoint) run_exp "$cfg" X9 X9-phase-checkpoint "--methodology phase-checkpoint" ;;
    *) run_exp "$cfg" "$x" "$x" ;;
  esac
done
log "проход очереди завершён"
