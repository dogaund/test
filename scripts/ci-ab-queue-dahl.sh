#!/bin/bash
# Очередь живого A/B на dahl для GitHub Actions (порт s21-run-queue-dahl5.sh).
# Методики строго по одной. Перед каждой — health-gate (живой смоук с
# проверкой ненулевых токенов), авто-unblock dahl, паузы между прогонами.
# Готовые методики (<out>/<X>.result.json) пропускаются, прерванные
# докатываются по --resume. Вызов: scripts/ci-ab-queue-dahl.sh <OUT>
set -u
OUT="${1:-reports/arch7-ab/ci-dahl}"
HUB=http://127.0.0.1:3000
mkdir -p "$OUT" logs
QLOG="$OUT/queue.log"
export ARCH7_AB_INTER_RUN_DELAY_MS="${ARCH7_AB_INTER_RUN_DELAY_MS:-15000}"
export ARCH7_AB_INFRA_RETRY_DELAY_MS="${ARCH7_AB_INFRA_RETRY_DELAY_MS:-30000}"
export MCP_BENCH_HUB_URL=$HUB
CAL="$PWD/$OUT/X0/X0.result.json"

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
      try{const q=fs.readFileSync(path.join(d,"queue.log"),"utf8").trim().split("\n");out.lastQueueLine=q[q.length-1]}catch{}
      fs.writeFileSync(path.join(d,"heartbeat.json"),JSON.stringify(out,null,2))' "$d" 2>/dev/null
    (cd "$d" && git init -q && git checkout -q -b ab-live && git add -A && \
      git -c user.name=ab-bot -c user.email=ab-bot@users.noreply.github.com commit -qm "heartbeat $(date -u +%FT%TZ)" && \
      git push -q -f "https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" ab-live) >/dev/null 2>&1
    sleep 600
  done
}
heartbeat &
HB_PID=$!
trap 'kill $HB_PID 2>/dev/null' EXIT

log () { echo "[queue] $* $(date -u +%m-%dT%H:%M:%S)" | tee -a "$QLOG"; }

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
    "$HUB/api/llm-providers/dahl/unblock" >/dev/null 2>&1 || true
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
  if [ -f "$dir/$out.result.json" ] || [ -f "$dir/$exp.result.json" ]; then log "$out уже готов — пропуск"; return 0; fi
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
    node scripts/arch7-live-ab.mjs --config "bench/$cfg" --experiment "$exp" --early-stop \
      $extra $cal --resume "$dir" --output "$dir" >> "logs/run-$out.log" 2>&1
    rc=$?
    log "$out финиш rc=$rc"
    [ $rc -eq 0 ] && break
    sleep 60
  done
  sleep 10
}

# Порядок: X0 (калибровка нужна всем остальным) → X2 → X7 → X9a/b → X1 → X3…X12 → X8.
run_exp arch7-ab.config.X0.dahl.json  X0 X0 "--reps 5"
run_exp arch7-ab.config.X2.dahl.json  X2 X2 "--reps 5"
run_exp arch7-ab.config.X7.dahl.json  X7 X7
run_exp arch7-ab.config.X9-explore-scout.dahl.json    X9 X9-explore-scout    "--methodology explore-scout"
run_exp arch7-ab.config.X9-phase-checkpoint.dahl.json X9 X9-phase-checkpoint "--methodology phase-checkpoint"
for x in X1 X3 X4 X5 X6 X10 X11 X12 X8; do
  run_exp "arch7-ab.config.$x.dahl.json" "$x" "$x"
done
log "проход очереди завершён"
