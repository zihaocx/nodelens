#!/bin/sh
# NodeLens 一键安装脚本
#   curl -fsSL http://<面板地址>/install.sh | bash -s -- --token nl_xxx --server http://<面板地址>
# 以 root 运行。支持 systemd（Debian/Ubuntu/CentOS/Rocky/Alma 等）与 OpenRC（Alpine）。

set -e

TOKEN=""
SERVER=""
INTERVAL=""
NO_PROBES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="${2:-}"; shift 2 ;;
    --token=*) TOKEN="${1#*=}"; shift ;;
    --server) SERVER="${2:-}"; shift 2 ;;
    --server=*) SERVER="${1#*=}"; shift ;;
    --interval) INTERVAL="${2:-}"; shift 2 ;;
    --interval=*) INTERVAL="${1#*=}"; shift ;;
    --no-probes) NO_PROBES=1; shift ;;
    -h|--help)
      echo "用法: install.sh --token <节点token> --server <面板地址> [--interval 15] [--no-probes]"; exit 0 ;;
    *) shift ;;
  esac
done

if [ -z "$TOKEN" ] || [ -z "$SERVER" ]; then
  echo "缺少参数：--token 与 --server 都是必需的" >&2
  exit 1
fi
SERVER="${SERVER%/}"

if [ "$(id -u)" != "0" ]; then
  echo "请以 root 身份运行" >&2
  exit 1
fi

have() { command -v "$1" >/dev/null 2>&1; }
FETCH=""
if have curl; then FETCH="curl"
elif have wget; then FETCH="wget"
else
  echo "需要 curl 或 wget 才能下载 agent" >&2
  exit 1
fi

download() {
  # $1=url $2=输出文件
  if [ "$FETCH" = "curl" ]; then
    curl -fsSL -m 60 -o "$2" "$1"
  else
    wget -q -T 60 -O "$2" "$1"
  fi
}

echo "==> 安装 NodeLens agent"

if have apk; then
  apk add --no-cache curl iproute2 coreutils >/dev/null 2>&1 || true
elif have apt-get; then
  (apt-get update -qq && apt-get install -y -qq curl iproute2 procps >/dev/null 2>&1) || true
elif have dnf; then
  dnf install -y -q curl iproute procps-ng >/dev/null 2>&1 || true
elif have yum; then
  yum install -y -q curl iproute procps-ng >/dev/null 2>&1 || true
fi
# 重新探测（装了 curl 之后）
have curl && FETCH="curl"

install -d -m 700 /etc/nodelens /var/lib/nodelens
umask 077
cat > /etc/nodelens/agent.env <<EOF
TOKEN=$TOKEN
SERVER=$SERVER
EOF
[ -n "$INTERVAL" ] && echo "NL_INTERVAL=$INTERVAL" >> /etc/nodelens/agent.env
[ "$NO_PROBES" = "1" ] && echo "NL_PROBES=0" >> /etc/nodelens/agent.env
chmod 600 /etc/nodelens/agent.env

BIN=/usr/local/bin/nodelens-agent
tmp=$(mktemp)
download "$SERVER/agent.sh" "$tmp" || { echo "下载 agent.sh 失败，检查面板地址是否可达" >&2; rm -f "$tmp"; exit 1; }
head -n1 "$tmp" | grep -q '^#!' || { echo "agent.sh 内容异常" >&2; rm -f "$tmp"; exit 1; }
install -m 755 "$tmp" "$BIN"
rm -f "$tmp"

# ---------- 服务注册 ----------
if have systemctl && [ -d /run/systemd/system ]; then
  cat > /etc/systemd/system/nodelens-agent.service <<EOF
[Unit]
Description=NodeLens agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/nodelens/agent.env
ExecStart=/bin/sh $BIN
Restart=always
RestartSec=10
Nice=10

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable nodelens-agent >/dev/null 2>&1 || true
  systemctl restart nodelens-agent
  sleep 2
  systemctl is-active nodelens-agent >/dev/null 2>&1 || {
    echo "服务启动失败，最近日志：" >&2
    journalctl -u nodelens-agent -n 20 --no-pager >&2 || true
    exit 1
  }
elif [ -d /etc/init.d ] && have rc-update; then
  cat > /etc/init.d/nodelens-agent <<EOF
#!/sbin/openrc-run
name="nodelens-agent"
command="/bin/sh"
command_args="$BIN"
command_background=true
pidfile="/run/nodelens-agent.pid"
depend() { need net; after firewall; }
EOF
  chmod 755 /etc/init.d/nodelens-agent
  rc-update add nodelens-agent default >/dev/null 2>&1 || true
  rc-service nodelens-agent restart >/dev/null 2>&1 || rc-service nodelens-agent start
else
  echo "未检测到 systemd / openrc，使用 nohup 方式后台运行" >&2
  pkill -f "$BIN" 2>/dev/null || true
  nohup /bin/sh "$BIN" >/var/log/nodelens-agent.log 2>&1 &
  cat > /etc/cron.d/nodelens-agent 2>/dev/null <<EOF || true
@reboot root /bin/sh $BIN >/var/log/nodelens-agent.log 2>&1 &
EOF
fi

echo "==> 立即上报一次做验证"
/bin/sh "$BIN" --once || echo "首次上报失败，服务会继续重试（默认每 15 秒）" >&2

cat <<EOF

NodeLens agent 已安装并启动。
  服务名: nodelens-agent
  配置:   /etc/nodelens/agent.env
  程序:   $BIN
  日志:   journalctl -u nodelens-agent -f   (systemd)
          tail -f /var/log/nodelens-agent.log (nohup 模式)
EOF

echo "回到面板刷新页面即可看到该节点。"
