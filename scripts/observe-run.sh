#!/bin/bash
# observe-run.sh — 观测期判据的定时承载脚本（launchd 用；人工也可直接跑）。
#
# 为什么要有这层壳（而不是让 plist 直接调 observe.mjs）：
#   1. 判据要**落账**：每次判定一行 append 到 ~/.dsh/memory-inject/observe-YYYY-MM.jsonl，
#      「它今天跑过几次、结论怎么变的」才有证据面，而不是只有 launchd 的 out/err。
#   2. 失败要**有人收**：rc≠0 时按小时幂等推飞书（同 key 不刷屏，跨小时才重发）。
#   3. 三态透传：0 通过 / 1 真实失败 / 2 判不了（2 不当 1，也不当 0）。
#
# 用法：bash scripts/observe-run.sh [--window-hours N]
set -u

REPO="$(cd "$(dirname "$0")/.." && pwd)"
LEDGER_DIR="$HOME/.dsh/memory-inject"
OUT="$LEDGER_DIR/observe-$(date +%Y-%m).jsonl"
WINDOW="${2:-24}"

NODE="/Users/echerlos/Library/Application Support/fnm/aliases/default/bin/node"
if [ ! -x "$NODE" ]; then NODE="$(command -v node)"; fi
mkdir -p "$LEDGER_DIR"

TMP="$(mktemp -t memory-inject-observe)"
trap 'rm -f "$TMP"' EXIT

"$NODE" "$REPO/scripts/observe.mjs" --json --window-hours "$WINDOW" >"$TMP" 2>&1
RC=$?

# 落账：一行一次判定（时间戳 + rc + 结论 + 失败清单）。解析失败也要留一行——沉默是结论。
python3 - "$TMP" "$OUT" "$RC" <<'PY'
import datetime, json, sys

tmp, out, rc = sys.argv[1], sys.argv[2], int(sys.argv[3])
raw = open(tmp, encoding='utf-8', errors='replace').read()
try:
    data = json.loads(raw)
except Exception:
    data = {"verdict": "unjudgeable", "reason": "判据输出不是 JSON：" + raw[:300]}
row = {
    "recordedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "rc": rc,
    "verdict": data.get("verdict"),
    "reason": data.get("reason"),
    "failures": data.get("failures") or [],
    "newestRender": data.get("newestRender"),
    "checks": data.get("checks") or [],
    # na（判不了）单独留痕：空窗 ⇒ freshness=na 是正常态，趋势分析要能把
    # 「没人用」与「坏了」分开，而不是只看到 rc=0。
    "unjudgeable": data.get("unjudgeable") or [],
}
with open(out, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(row, ensure_ascii=False) + "\n")
print("verdict=%s rc=%d failures=%s na=%d" % (row["verdict"], rc, "; ".join(row["failures"]) or "-", len(row["unjudgeable"])))
PY

if [ "$RC" -ne 0 ]; then
  MSG="$(python3 - "$TMP" "$RC" <<'PY'
import json, sys, os
tmp, rc = sys.argv[1], sys.argv[2]
# 文案契约（E_PATH_ABS）：正文不出现本机绝对路径 —— 手机上读的人既看不懂也暴露布局。
# 明细（含 /Users/...）仍原样留在台账里，这里只改**推给聊天**的那份。
_home = os.path.expanduser("~")
def scrub(s):
    s = str(s)
    return s.replace(_home, "~") if _home else s
try:
    d = json.loads(open(tmp, encoding='utf-8', errors='replace').read())
except Exception as exc:
    print(scrub(f"memory-inject 观测判据判不了（rc={rc}）：{exc}"))
    raise SystemExit
head = "memory-inject 观测判据 %s（rc=%s）" % (d.get("verdict"), rc)
body = d.get("reason") or "; ".join(d.get("failures") or []) or "见台账"
print(scrub(head + "\n" + body[:800]))
PY
)"
  KEY="memory-inject-observe-$(date +%Y%m%d%H)"
  "$HOME/.dsh/scripts/feishu-push.sh" --key "$KEY" --max-chars 1200 "$MSG" >/dev/null 2>&1 || true
fi

exit "$RC"
