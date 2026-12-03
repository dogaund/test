#!/bin/bash
# Обход карточек build.nvidia.com через agent-browser (антибот пропускает реальный Chrome).
# Текст каждой карточки складывается в /tmp/nvcards/<slug>.txt — в контекст агента не попадает.
set -u
mkdir -p /tmp/nvcards
CFG=/vercel/share/v0-project/llm-providers.json

ids=$(python3 -c "
import json
c=json.load(open('$CFG'))
p=[x for x in c['providers'] if x['id']=='nvidia'][0]
print('\n'.join(m['id'] for m in p['models']))")

ok=0; fail=0
while IFS= read -r id; do
  org="${id%%/*}"; name="${id#*/}"
  slug_us=$(echo "$name" | sed 's/\./_/g')
  outfile="/tmp/nvcards/$(echo "$id" | tr '/' '_').txt"
  got=""
  for cand in "$name" "$slug_us"; do
    url="https://build.nvidia.com/$org/$cand/modelcard"
    # </dev/null обязательно: внутри while-read agent-browser иначе съедает stdin (список моделей)
    agent-browser open "$url" >/dev/null 2>&1 </dev/null
    agent-browser wait --load networkidle >/dev/null 2>&1 </dev/null
    agent-browser wait 2000 >/dev/null 2>&1 </dev/null
    len=$(agent-browser eval "document.body.innerText.length" 2>/dev/null </dev/null | tr -dc '0-9')
    if [ -n "$len" ] && [ "$len" -gt 3000 ]; then
      agent-browser eval "document.body.innerText" > "$outfile" 2>/dev/null </dev/null
      got="$url"
      break
    fi
  done
  if [ -n "$got" ]; then ok=$((ok+1)); echo "OK  $id"; else fail=$((fail+1)); echo "NET $id"; fi
done <<< "$ids"
echo "итого: ok=$ok fail=$fail"
