#!/usr/bin/env bash
# 卸载由 install.sh 部署的 web-ssh。请从独立的 SSH 连接或服务器控制台执行。
# curl -fsSL https://github.com/bitscr/web-ssh/releases/latest/download/uninstall.sh | sudo bash
set -euo pipefail

BIN_DIR=/opt/web-ssh
SERVICE=web-ssh.service
UNIT_FILE="/etc/systemd/system/$SERVICE"
WANTS_LINK="/etc/systemd/system/multi-user.target.wants/$SERVICE"

log() { printf '[web-ssh] %s\n' "$*"; }
die() { log "$1" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "需要 root 权限运行(请用 sudo bash)"
[ ! -L "$BIN_DIR" ] || die "$BIN_DIR 是符号链接，请核对路径后手动卸载"
[ ! -L "$UNIT_FILE" ] || die "$UNIT_FILE 是符号链接，请核对服务后手动卸载"

if [ -f "$UNIT_FILE" ]; then
  grep -Fxq "ExecStart=$BIN_DIR/webssh" "$UNIT_FILE" \
    || die "$UNIT_FILE 与安装脚本写入的启动命令不符，已中止卸载"
  log "停止 $SERVICE 并取消开机自启"
  systemctl stop "$SERVICE" || die "无法停止 $SERVICE，已中止卸载"
  systemctl disable "$SERVICE" || die "无法禁用 $SERVICE，已中止卸载"
  rm -f -- "$UNIT_FILE"
  systemctl daemon-reload
elif [ -e "$BIN_DIR/webssh" ] || [ -L "$WANTS_LINK" ]; then
  # 单元文件被手动删除后，systemd 仍可能保留运行中的服务和自启链接。
  if systemctl is-active --quiet "$SERVICE"; then
    fragment=$(systemctl show -p FragmentPath --value "$SERVICE")
    [ -z "$fragment" ] || [ "$fragment" = "$UNIT_FILE" ] \
      || die "同名服务来自 $fragment，已中止卸载"
    systemctl stop "$SERVICE"
  fi
  if [ -L "$WANTS_LINK" ] && [ "$(readlink -m "$WANTS_LINK")" = "$UNIT_FILE" ]; then
    rm -f -- "$WANTS_LINK"
  fi
  systemctl daemon-reload
fi

# 只移除安装脚本写入的文件，保留用户放在安装目录中的其他内容。
rm -f -- "$BIN_DIR/webssh" "$BIN_DIR/webssh.new"
if [ -d "$BIN_DIR" ] && ! rmdir -- "$BIN_DIR" 2>/dev/null; then
  log "已保留目录 $BIN_DIR 及其中的其他文件"
fi
log "卸载完成"
