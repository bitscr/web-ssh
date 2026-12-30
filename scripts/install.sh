#!/usr/bin/env bash
# web-ssh 一键部署 — 下载预编译二进制 + 注册 systemd 服务
#
# 用法(一行命令):
#   curl -fsSL https://github.com/bitscr/web-ssh/releases/latest/download/install.sh | sudo bash
#
# 指定版本:
#   curl -fsSL https://github.com/bitscr/web-ssh/releases/latest/download/install.sh | sudo TAG=v0.2.0 bash
#
# 卸载(也可给本脚本传入 --uninstall):
#   curl -fsSL https://github.com/bitscr/web-ssh/releases/latest/download/uninstall.sh | sudo bash
#
# 行为:
#   1. 识别架构(amd64/arm64)
#   2. 下载对应 tar.gz + 校验 sha256(不匹配即中止)
#   3. 解压安装到 /opt/web-ssh/webssh
#   4. 写 systemd 单元 web-ssh.service,enable --now
#   5. 健康检查 127.0.0.1:23456
#
# 二进制内置监听 127.0.0.1:23456;服务单元同时设置 CPU、内存、进程数、文件描述符上限，
# 且默认不把程序日志和 core dump 写入网关磁盘。
set -euo pipefail

BIN_DIR=/opt/web-ssh
SERVICE_NAME=web-ssh
REPO=bitscr/web-ssh
TAG="${TAG:-latest}"
UNINSTALL_URL="https://github.com/${REPO}/releases/latest/download/uninstall.sh"

log() { printf '[web-ssh] %s\n' "$*"; }
die() { printf '[web-ssh] %s\n' "$1" >&2; exit "${2:-1}"; }

[ "$(id -u)" -eq 0 ] || die "需要 root 权限运行(请用 sudo bash)" 1

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

case "${1:-}" in
  --uninstall|uninstall)
    curl -fsSL --max-time 30 -o "${TMP}/uninstall.sh" "$UNINSTALL_URL" \
      || die "下载卸载脚本失败: $UNINSTALL_URL"
    bash "${TMP}/uninstall.sh"
    exit 0
    ;;
  '') ;;
  *) die "用法: bash install.sh [--uninstall]" ;;
esac

case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "不支持的架构: $(uname -m)(仅提供 amd64/arm64)" 1 ;;
esac
log "架构=$ARCH 版本=$TAG"

# --- 解析 latest ---
if [ "$TAG" = "latest" ]; then
  TAG=$(curl -fsSL --max-time 15 -o /dev/null -w '%{url_effective}' \
    "https://github.com/${REPO}/releases/latest" | grep -oE '[^/]+$') \
    || die "无法获取最新版本(网络不通?)" 1
  [[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] \
    || die "没有正式版 Release(pre-release 不算 latest),请用 TAG=vX.Y.Z 指定版本" 1
  log "最新版本=$TAG"
fi

BASE="https://github.com/${REPO}/releases/download/${TAG}"
PKG="webssh-linux-${ARCH}.tar.gz"

# --- 下载 + 校验 ---
log "下载 $PKG"
curl -fsSL --max-time 120 -o "${TMP}/${PKG}" "${BASE}/${PKG}" \
  || die "下载失败: ${BASE}/${PKG}(版本或架构包是否存在?)" 1

if curl -fsSL --max-time 30 -o "${TMP}/${PKG}.sha256" "${BASE}/${PKG}.sha256"; then
  ( cd "$TMP" && sha256sum -c "${PKG}.sha256" ) >/dev/null \
    || die "sha256 校验失败,已中止(下载损坏或被篡改)" 1
  log "sha256 校验通过"
else
  log "警告: 未找到 ${PKG}.sha256,跳过校验"
fi

tar -xzf "${TMP}/${PKG}" -C "$TMP" || die "解压失败" 1
[ -f "${TMP}/webssh" ] || die "压缩包内缺少 webssh 二进制" 1

# --- 安装(mv 到同目录再 rename,避免 Text file busy) ---
mkdir -p "$BIN_DIR"
if ! mv -f "${TMP}/webssh" "${BIN_DIR}/webssh" 2>/dev/null; then
  cp -f "${TMP}/webssh" "${BIN_DIR}/webssh.new"
  mv -f "${BIN_DIR}/webssh.new" "${BIN_DIR}/webssh"
fi
chmod +x "${BIN_DIR}/webssh"
log "二进制就位: ${BIN_DIR}/webssh"

# --- systemd ---
cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=Web SSH gateway
After=network.target

[Service]
Type=simple
WorkingDirectory=${BIN_DIR}
ExecStart=${BIN_DIR}/webssh
Restart=on-failure
RestartSec=3

# 网关不保存 AI 协作命令、回执或输出；标准输出/错误也不交给 journald，避免日志持续占用磁盘。
StandardOutput=null
StandardError=null
LimitCORE=0

# 防止公网反向代理被异常请求拖垮:与程序内并发上限形成双重边界。
MemoryMax=512M
CPUQuota=100%
TasksMax=256
LimitNOFILE=4096
LimitNPROC=256

# 该网关只需要出站网络和读取自身静态文件,不应获得额外系统权限。
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
RestrictSUIDSGID=true
RestrictRealtime=true
LockPersonality=true

# 程序自身的会话/请求上限(可在 systemd drop-in 中覆盖)。
Environment=WEBSSH_MAX_SESSIONS=64
Environment=WEBSSH_MAX_SFTP_SESSIONS=32
Environment=WEBSSH_MAX_HTTP_REQUESTS=128
Environment=WEBSSH_MAX_HTTP_CONNECTIONS=256

[Install]
WantedBy=multi-user.target
EOF
log "写入单元文件: /etc/systemd/system/${SERVICE_NAME}.service"

systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME" >/dev/null 2>&1
systemctl restart "$SERVICE_NAME"

# --- 健康检查(最多等 10 秒) ---
ok=0
for _ in $(seq 1 10); do
  if curl -fs --max-time 2 -o /dev/null http://127.0.0.1:23456/; then ok=1; break; fi
  sleep 1
done
if [ "$ok" = 1 ]; then
  log "✅ 部署完成"
  log "   监听: http://127.0.0.1:23456/（仅本机）"
  log "   请将域名的 HTTPS 反向代理指向 127.0.0.1:23456"
  log "   服务: systemctl status ${SERVICE_NAME}"
  log "   卸载: curl -fsSL $UNINSTALL_URL | sudo bash"
else
  die "健康检查失败: 127.0.0.1:23456 无响应(查看 systemctl status ${SERVICE_NAME} 和反向代理配置)" 3
fi
