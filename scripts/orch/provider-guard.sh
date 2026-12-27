#!/usr/bin/env bash
# Provider guard (orchestrator tool). Usage: provider-guard.sh status | can-spawn <glm|codex|anthropic> | note-error <provider> [reason] | note-limit <provider> <seconds> [reason]
# Codex model: gpt-6-luna ONLY, thinking MEDIUM for everything incl. gates; anthropic spawns stopped (cap 0).
# State: var/provider-guard/<provider>.cooldown (epoch until which spawning is paused). Caps per owner 2026-10-04:
#   glm 5 (observed safe ceiling; 10 caused kicked sessions), codex 6, anthropic(slot3) 4.
set -uo pipefail
D="${PROVIDER_GUARD_DIR:-$(cd "$(dirname "$0")/../.." && pwd)/var/provider-guard}"; mkdir -p "$D"
cap() { case "$1" in glm) echo 5;;  # owner 2026-10-08: GLM glm-5.3-flash ENABLED again (observed safe ceiling 5; 10 caused kicked sessions); zai-coding-cn honours only low/high thinking, never medium
       codex) echo 10;; anthropic) echo 10;;  # owner 2026-10-08: use Codex to the end before its reset; Anthropic+Codex+GLM OK, lane cap 14
 *) echo 0;; esac; }  # bash 3.2 (macOS): no associative arrays
COOL=${COOLDOWN_SECONDS:-1200}
live_count() { # count live leaf panes by the MODEL shown in the pane footer
  # codex: "(openai-codex)" or "gpt-*"; anthropic: "claude-*" (footer may omit "(anthropic)"); glm: "(zai)" or "glm-*".
  # Counts every agent pane that is not finished (working|idle|blocked), not only "working".
  local p=$1 n=0 id pat
  case $p in glm) pat='\(zai|glm-';; codex) pat='\(openai-codex|gpt-[0-9]';; *) pat='claude-[a-z]+-[0-9]';; esac
  for id in $(herdr agent list 2>/dev/null | python3 -c "
import sys,json
for a in json.load(sys.stdin)['result']['agents']:
    if a.get('agent_status') in ('working','idle','blocked'): print(a.get('pane_id') or a.get('id'))" 2>/dev/null); do
    herdr agent read "$id" 2>/dev/null | tail -6 | grep -qE "$pat" && n=$((n+1))
  done; echo $n
}
case "${1:-status}" in
  status) for p in glm codex anthropic; do u=0; [ -f $D/$p.cooldown ] && u=$(cat $D/$p.cooldown); now=$(date +%s); echo "$p cap=$(cap $p) live=$(live_count $p) cooldown_left=$(( u>now ? u-now : 0 ))s"; done;;
  can-spawn) p=${2:?}; now=$(date +%s); u=0; [ -f $D/$p.cooldown ] && u=$(cat $D/$p.cooldown); if [ $u -gt $now ]; then echo "NO cooldown $((u-now))s"; exit 1; fi; l=$(live_count $p); if [ $l -ge $(cap $p) ]; then echo "NO live=$l cap=$(cap $p)"; exit 1; fi; echo "YES live=$l cap=$(cap $p)";;
  note-error) p=${2:?}; echo $(( $(date +%s) + COOL )) > $D/$p.cooldown; echo "$(date -u +%FT%TZ) $p ${3:-error}" >> $D/events.log; echo "cooldown set ${COOL}s for $p";;
  note-limit)
    p=${2:?}; s=${3:?seconds}; reason=${4:-limit}
    case "$s" in ''|*[!0-9]*) echo "seconds must be an integer"; exit 2;; esac
    short=${ZENER_RATE_LIMIT_COOLDOWN_SECONDS:-180}
    case "$short" in ''|*[!0-9]*) short=180;; esac
    [ "$short" -ge 120 ] && [ "$short" -le 300 ] || short=180
    case "$reason" in
      *rate_limit*|*rate-limit*|*429*) s=$short ;;
      *usage_limit*|*usage-limit*|*limit_reached*)
        # Weekly cooldowns are permitted only when the Codex usage probe confirms exhaustion.
        # The pane/HUD reset is deliberately ignored. Anthropic has no equivalent probe here,
        # so it receives the same safe short backoff unless a future probe is wired explicitly.
        if [ "$p" = codex ]; then
          usage=$(bash "$(cd "$(dirname "$0")/../.." && pwd)/scripts/orch/codex-usage.sh" 2>/dev/null || true)
          reset_at=$(printf '%s\n' "$usage" | sed -E 's/.*reset_at=([0-9]+).*/\1/')
          case "$usage" in *limit_reached=True*)
            case "$reset_at" in ''|*[!0-9]*) s=$short;; *) remaining=$(( reset_at - $(date +%s) + 30 )); [ "$remaining" -gt 0 ] && s=$remaining || s=$short;; esac
            ;;
            *) s=$short;;
          esac
        else s=$short; fi
        ;;
      *) s=$short ;;
    esac
    new=$(( $(date +%s) + s )); u=0; [ -f "$D/$p.cooldown" ] && u=$(cat "$D/$p.cooldown"); [ "$new" -gt "$u" ] && echo "$new" > "$D/$p.cooldown"; echo "$(date -u +%FT%TZ) $p $reason" >> "$D/events.log"; echo "cooldown set ${s}s for $p (extend-only; verified usage reset only)";;
  *) echo "usage: $0 status|can-spawn P|note-error P [reason]|note-limit P SECONDS [reason]"; exit 2;;
esac
