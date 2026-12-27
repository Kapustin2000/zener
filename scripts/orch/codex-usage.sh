#!/bin/bash
python3 - <<'EOF2'
import json,os,subprocess
a=json.load(open(os.path.expanduser("~/.pi/agent/auth.json")))["openai-codex"]
tok=a.get("access") or a.get("access_token"); acc=a.get("accountId") or a.get("account_id")
# Headers go through stdin, so the token never appears in the process list.
headers=['header = "Authorization: Bearer %s"' % tok]
if acc: headers.append('header = "ChatGPT-Account-Id: %s"' % acc)
cmd=["curl","-s","-m","20","-A","codex-cli","--config","-","https://chatgpt.com/backend-api/wham/usage"]
d=json.loads(subprocess.run(cmd,input="\n".join(headers),capture_output=True,text=True).stdout)["rate_limit"]
reached = d.get("limit_reached") is True
# Prefer a reset for a window actually at its limit; do not infer a long cooldown from
# the HUD footer or from an unrelated weekly reset. Output contains usage metadata only.
windows = [d.get("primary_window", {}), d.get("secondary_window", {})]
resets = [w.get("reset_at") for w in windows if isinstance(w, dict) and w.get("used_percent", 0) >= 100 and isinstance(w.get("reset_at"), (int, float))]
reset_at = min(resets) if reached and resets else None
print("codex 5h {}% weekly {}% limit_reached={} reset_at={}".format(d["primary_window"]["used_percent"], d["secondary_window"]["used_percent"], reached, reset_at if reset_at is not None else "unknown"))
EOF2
