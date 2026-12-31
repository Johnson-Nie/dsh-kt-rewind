#!/usr/bin/env bash
# scripts/compat-watch/install-launchd.sh — 安装 / 卸载每 12 小时巡检一次 DSH 新版的 launchd 任务。
#
#   scripts/compat-watch/install-launchd.sh             # 安装并立即加载（RunAtLoad 触发一次巡检）
#   scripts/compat-watch/install-launchd.sh --status    # 查看 launchd 状态与上次巡检摘要
#   scripts/compat-watch/install-launchd.sh --run-now   # 手动触发一次后台巡检
#   scripts/compat-watch/install-launchd.sh --uninstall # 卸载任务（保留日志与状态）
set -euo pipefail

LABEL="com.cpuser.kt-rewind-compat-watch"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd)"
WATCH="$SCRIPT_DIR/watch.mjs"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/Library/Logs/kt-rewind-compat-watch"
UID_NUM="$(id -u)"
DOMAIN="gui/$UID_NUM"

action="${1:-install}"

case "$action" in
  --status)
    launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state =|run interval|last exit code|program =" || echo "未加载：$LABEL"
    echo "plist: $PLIST"
    echo "logs : $LOG_DIR"
    node "$WATCH" --status
    exit 0
    ;;
  --run-now)
    launchctl kickstart -k "$DOMAIN/$LABEL"
    echo "已触发：${LABEL}（日志：${LOG_DIR}）"
    exit 0
    ;;
  --uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "已卸载 ${LABEL}（状态与日志保留在 ~/.dsh/kt-rewind-compat-watch 与 ${LOG_DIR}）"
    exit 0
    ;;
  install) ;;
  *)
    echo "未知参数：${action}（支持 install / --status / --run-now / --uninstall）" >&2
    exit 2
    ;;
esac

NODE_BIN="$(command -v node)"
DSH_BIN="$(command -v dsh || true)"
if [ -z "$DSH_BIN" ]; then
  echo "找不到 dsh 可执行文件，自动适配代理无法运行；请先确认 dsh 在 PATH 中" >&2
  exit 1
fi

NODE_DIR="$(dirname "$NODE_BIN")"
DSH_DIR="$(dirname "$DSH_BIN")"
PLIST_PATH="$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:$DSH_DIR:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mkdir -p "$(dirname "$PLIST")" "$LOG_DIR" "$HOME/.dsh/kt-rewind-compat-watch/logs"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$WATCH</string>
  </array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>$HOME</string>
    <key>PATH</key><string>$PLIST_PATH</string>
    <key>LANG</key><string>zh_CN.UTF-8</string>
    <key>LC_ALL</key><string>zh_CN.UTF-8</string>
  </dict>
  <key>StartInterval</key><integer>43200</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/launchd.out.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/launchd.err.log</string>
</dict>
</plist>
EOF

plutil -lint "$PLIST" >/dev/null
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
echo "已安装并加载 ${LABEL}：每 12 小时（43200 秒）巡检一次，加载时立即跑一次。"
echo "  plist: $PLIST"
echo "  node : $NODE_BIN"
echo "  dsh  : $DSH_BIN"
echo "  logs : $LOG_DIR"
