#!/bin/bash
# 録音中でなければ bot を終了させる（常駐の仕組み＝launchd の KeepAlive / systemd の Restart=always が再起動する前提）。
# 長時間起動で音声接続（DAVE）が確立しなくなる問題の予防用。bot.js 自身も毎日の自主終了を持っている（DAILY_RESTART）ので、
# こちらは手動や cron で使う補助。
# 録音中の判定: bot プロセスが UDP ソケット（Discord 音声）を持っていれば録音中とみなしてスキップする。
# 使い方: restart-if-idle.sh [--dry-run]
#   BOT_PATTERN: pgrep -f に渡す bot プロセスの目印（既定: "node .*bot/bot.js"）
DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
LOG="${RESTART_LOG:-$DIR/restart.log}"
PATTERN="${BOT_PATTERN:-node .*bot/bot.js}"
PID=$(pgrep -f "$PATTERN" | head -1)
ts() { date "+%Y-%m-%d %H:%M:%S"; }
if [ -z "$PID" ]; then echo "$(ts) bot 未起動（常駐の仕組み側で復帰待ち）" >> "$LOG"; exit 0; fi
if lsof -nP -p "$PID" 2>/dev/null | grep -q " UDP "; then echo "$(ts) 録音中のためスキップ (pid $PID)" >> "$LOG"; exit 0; fi
if [ "$1" = "--dry-run" ]; then echo "$(ts) dry-run: pid $PID を再起動する条件を満たしている" >> "$LOG"; tail -1 "$LOG"; exit 0; fi
kill "$PID" && echo "$(ts) 再起動: pid $PID を終了（常駐の仕組みで復帰）" >> "$LOG"
