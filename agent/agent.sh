#!/bin/sh
# NodeLens agent —— 采集系统指标并上报
# 由 install.sh 安装为 systemd / openrc 服务；也可手动调试：
#   sh agent.sh --once        采集并上报一次，打印结果
#   sh agent.sh              持续运行（默认 15 秒一轮，网速取 3 秒窗口的瞬时值）

AGENT_VERSION="1.0.0"
CONF_FILE="${NODELENS_CONF:-/etc/nodelens/agent.env}"
STATE_DIR="${NODELENS_STATE:-/var/lib/nodelens}"
PING_INTERVAL=300          # 延迟探测间隔（秒），其余轮次复用上次结果
PING_COUNT=5

log() { printf '%s [nodelens-agent] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >&2; }

[ -f "$CONF_FILE" ] || { log "缺少配置文件 $CONF_FILE"; exit 1; }
# shellcheck disable=SC1090
. "$CONF_FILE"
TOKEN="${TOKEN:-}"
SERVER="${SERVER:-}"
[ -n "$TOKEN" ] && [ -n "$SERVER" ] || { log "TOKEN / SERVER 未配置"; exit 1; }
SERVER="${SERVER%/}"

mkdir -p "$STATE_DIR" 2>/dev/null || true

# ---------- 基础信息（每轮都取，便宜） ----------
read_cpu_ticks() {
  # 输出: total idle
  head -n1 /proc/stat | awk '{total=0; for(i=2;i<=NF;i++) total+=$i; print total, $5+$6}'
}

cpu_percent() {
  set -- $(read_cpu_ticks)
  t1=$1; i1=$2
  sleep 1
  set -- $(read_cpu_ticks)
  t2=$1; i2=$2
  dt=$((t2 - t1)); di=$((i2 - i1))
  if [ "$dt" -gt 0 ]; then
    awk -v d="$dt" -v i="$di" 'BEGIN { v = 100 * (d - i) / d; if (v < 0) v = 0; if (v > 100) v = 100; printf "%.2f", v }'
  else
    echo "0.00"
  fi
}

mem_info() {
  memtotal=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  memavail=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
  [ -n "$memavail" ] || memavail=$(awk '/^MemFree:/ {print $2}' /proc/meminfo)
  swaptotal=$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)
  swapfree=$(awk '/^SwapFree:/ {print $2}' /proc/meminfo)
  mem_used_mb=$(( (memtotal - memavail) / 1024 ))
  mem_total_mb=$(( memtotal / 1024 ))
  swap_used_mb=$(( (swaptotal - swapfree) / 1024 ))
}

disk_info() {
  set -- $(df -k / | tail -n1)
  used_kb=$3; avail_kb=$4
  disk_used_gb=$(awk -v u="$used_kb" 'BEGIN { printf "%.2f", u / 1048576 }')
  disk_total_gb=$(awk -v u="$used_kb" -v a="$avail_kb" 'BEGIN { printf "%.2f", (u + a) / 1048576 }')
}

net_sum() {
  # 所有物理网卡的累计字节（排除回环 / 容器网桥 / 虚拟网卡，避免重复计数）
  s_rx=0; s_tx=0
  for d in /sys/class/net/*; do
    [ -d "$d" ] || continue
    case "${d##*/}" in
      lo|docker*|br-*|veth*|virbr*|cni*|flannel*|kube*|dummy*|ifb*|tun*|tap*|wg*|tailscale*) continue ;;
    esac
    n=$(cat "$d/statistics/rx_bytes" 2>/dev/null || echo 0); s_rx=$((s_rx + ${n:-0}))
    n=$(cat "$d/statistics/tx_bytes" 2>/dev/null || echo 0); s_tx=$((s_tx + ${n:-0}))
  done
  echo "$s_rx $s_tx"
}

net_info() {
  # 采样一个很短的时间窗（默认 3 秒）算瞬时速率，单位 KB/s；
  # 同时把累计字节 rx/tx 交给服务端，用于区间与月流量统计。
  WIN="${NL_NET_WINDOW:-3}"
  set -- $(net_sum)
  r1=$1; t1=$2
  sleep "$WIN"
  set -- $(net_sum)
  rx=$1; tx=$2
  d_rx=$((rx - r1)); d_tx=$((tx - t1))
  [ "$d_rx" -lt 0 ] && d_rx=0
  [ "$d_tx" -lt 0 ] && d_tx=0
  net_rx_kbps=$(awk -v d="$d_rx" -v t="$WIN" 'BEGIN { printf "%.1f", d / t / 1024 }')
  net_tx_kbps=$(awk -v d="$d_tx" -v t="$WIN" 'BEGIN { printf "%.1f", d / t / 1024 }')
}

uptime_s() { awk '{print int($1)}' /proc/uptime; }

loads() {
  set -- $(cat /proc/loadavg)
  load1=$1; load5=$2; load15=$3
}

virt_info() {
  if command -v systemd-detect-virt >/dev/null 2>&1; then
    v=$(systemd-detect-virt 2>/dev/null || true)
    [ -n "$v" ] && [ "$v" != "none" ] && { echo "$v"; return; }
  fi
  if grep -qm1 'hypervisor' /proc/cpuinfo 2>/dev/null; then
    if grep -qm1 'KVM' /proc/cpuinfo 2>/dev/null; then echo "kvm"
    elif grep -qm1 'VMware' /proc/cpuinfo 2>/dev/null; then echo "vmware"
    elif grep -qm1 'Microsoft' /proc/cpuinfo 2>/dev/null; then echo "hyper-v"
    else echo "virtual"; fi
  else
    echo "unknown"
  fi
}

tz_name() {
  if [ -r /etc/timezone ]; then
    head -n1 /etc/timezone 2>/dev/null | tr -d '\r'; return
  fi
  if [ -L /etc/localtime ]; then
    readlink /etc/localtime 2>/dev/null | sed 's#.*/zoneinfo/##'; return
  fi
  date +%Z 2>/dev/null || true
}

ip_addrs() {
  ip4=""; ip6=""
  if command -v ip >/dev/null 2>&1; then
    ip4=$(ip -4 addr show scope global 2>/dev/null | awk '/inet / {sub(/\/.*/, "", $2); print $2; exit}')
    ip6=$(ip -6 addr show scope global 2>/dev/null | awk '/inet6 / {sub(/\/.*/, "", $2); print $2; exit}')
  fi
  [ -n "$ip4" ] || ip4=$(hostname -I 2>/dev/null | awk '{print $1}')
  [ -n "$ip4" ] || ip4="0.0.0.0"
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\t/ /g' | tr -d '\r\n'
}

os_name() {
  if [ -f /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    printf '%s %s' "${NAME:-Linux}" "${VERSION_ID:-}"
  else
    uname -s
  fi
}

kernel() { uname -r; }

cpu_model() {
  awk -F': ' '/model name|Hardware|Processor/ {print $2; exit}' /proc/cpuinfo | sed 's/  */ /g'
}

# ---------- 延迟探测 ----------
LAT_STATE="$STATE_DIR/latency.json"
LAT_LAST="$STATE_DIR/latency.ts"

ping_one() {
  # 输出 "min avg max"（ms，两位小数）；失败输出 "0 0 0"
  host="$1"
  if command -v ping >/dev/null 2>&1; then
    out=$(ping -n -c "$PING_COUNT" -W 1 -q "$host" 2>/dev/null || true)
    if [ -n "$out" ]; then
      echo "$out" | awk -F'/' '/min\/avg\/max/ { printf "%.2f %.2f %.2f", $4, $5, $6; found=1 } END { if (!found) print "0 0 0" }'
      return
    fi
  fi
  echo "0 0 0"
}

probe_latency() {
  now=$(date +%s)
  last=0
  [ -f "$LAT_LAST" ] && last=$(cat "$LAT_LAST" 2>/dev/null || echo 0)
  if [ -f "$LAT_STATE" ] && [ "$last" != "0" ] && [ $((now - last)) -lt "$PING_INTERVAL" ]; then
    cat "$LAT_STATE"
    return
  fi
  targets=""
  for spec in "电信:${NL_LAT_CT:-202.96.209.133}" "联通:${NL_LAT_CU:-210.22.97.1}" "移动:${NL_LAT_CM:-120.196.165.24}" "国际:${NL_LAT_CI:-1.1.1.1}"; do
    label=${spec%%:*}
    host=${spec#*:}
    set -- $(ping_one "$host")
    item=$(printf '{"net":"%s","min":%s,"avg":%s,"max":%s}' "$label" "$1" "$2" "$3")
    if [ -z "$targets" ]; then targets="$item"; else targets="$targets,$item"; fi
  done
  echo "[$targets]" > "$LAT_STATE"
  echo "$now" > "$LAT_LAST"
  cat "$LAT_STATE"
}

# ---------- 自定义探针（后台定义，icmp / tcp） ----------
PROBE_LIST="$STATE_DIR/probes.txt"     # 服务端下发的探针清单缓存
PROBE_LIST_TS="$STATE_DIR/probes.ts"   # 清单上次拉取时间
PROBE_RES="$STATE_DIR/probes.json"     # 上一轮的探测结果
PROBE_RES_TS="$STATE_DIR/probes-result.ts"
PROBE_REFRESH="${NL_PROBE_REFRESH:-300}"    # 清单刷新间隔（秒）
PROBE_EVERY="${NL_PROBE_EVERY:-60}"         # 探测执行间隔（秒），比指标上报间隔慢

ms_now() {
  # 输出毫秒时间戳；不支持 %N 的 date 返回 0
  v=$(date +%s%N 2>/dev/null)
  case "$v" in ''|*N*) echo 0 ;; *) echo $((v / 1000000)) ;; esac
}

fetch_probes() {
  [ "${NL_PROBES:-1}" = "0" ] && return 0
  now=$(date +%s)
  last=0
  [ -f "$PROBE_LIST_TS" ] && last=$(cat "$PROBE_LIST_TS" 2>/dev/null || echo 0)
  [ "$last" != "0" ] && [ $((now - last)) -lt "$PROBE_REFRESH" ] && return 0
  tf="$STATE_DIR/probes.new"
  ok=0
  if command -v curl >/dev/null 2>&1; then
    curl -fsS -m 8 -H "Authorization: Bearer $TOKEN" "$SERVER/api/agent/probes.txt" -o "$tf" 2>/dev/null && ok=1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 8 -O "$tf" --header="Authorization: Bearer $TOKEN" "$SERVER/api/agent/probes.txt" 2>/dev/null && ok=1
  fi
  if [ "$ok" = "1" ]; then
    mv "$tf" "$PROBE_LIST"
    echo "$now" > "$PROBE_LIST_TS"
  fi
  rm -f "$tf"
}

icmp_probe() {
  # 输出 "min avg max"（ms，一位小数）；全部丢包时返回 1
  host=$1
  command -v ping >/dev/null 2>&1 || return 1
  out=$(ping -n -c 3 -W 2 -q "$host" 2>/dev/null | sed -n 's/.*= *//p' | head -n 1)
  [ -n "$out" ] || return 1
  echo "$out" | awk -F'/' 'NF>=3 { printf "%.1f %.1f %.1f", $1, $2, $3; ok=1 } END { if (!ok) exit 1 }'
}

tcp_one() {
  host=$1; port=$2
  t0=$(ms_now)
  [ "$t0" = "0" ] && return 1
  timeout 3 bash -c "exec 3<>/dev/tcp/$host/$port" </dev/null >/dev/null 2>&1 || return 1
  t1=$(ms_now)
  [ "$t1" -ge "$t0" ] || return 1
  echo $((t1 - t0))
}

tcp_probe() {
  # 连 3 次取 min/avg/max；全部失败返回 1
  host=$1; port=$2
  command -v bash >/dev/null 2>&1 || return 1
  command -v timeout >/dev/null 2>&1 || return 1
  vals=""
  i=1
  while [ "$i" -le 3 ]; do
    v=$(tcp_one "$host" "$port" || true)
    case "$v" in ''|*[!0-9]*) : ;; *) vals="$vals $v" ;; esac
    i=$((i + 1))
  done
  [ -n "$vals" ] || return 1
  echo "$vals" | awk '{ min=$1; max=$1; s=0; n=0; for (i=1; i<=NF; i++) { v=$i; if (v<min) min=v; if (v>max) max=v; s+=v; n++ } printf "%.1f %.1f %.1f", min, s/n, max }'
}

probe_results() {
  [ -s "$PROBE_LIST" ] || { echo "[]"; return; }
  out=""
  while IFS="$(printf '\t')" read -r pid ptype phost pport pname; do
    [ -n "$pid" ] || continue
    case "$ptype" in
      icmp) res=$(icmp_probe "$phost" || true) ;;
      tcp)  res=$(tcp_probe "$phost" "$pport" || true) ;;
      *) continue ;;
    esac
    if [ -n "$res" ]; then
      set -- $res
      item=$(printf '{"id":%s,"min":%s,"avg":%s,"max":%s}' "$pid" "$1" "$2" "$3")
    else
      item=$(printf '{"id":%s,"latency":null}' "$pid")
    fi
    if [ -z "$out" ]; then out="$item"; else out="$out,$item"; fi
  done < "$PROBE_LIST"
  echo "[$out]"
}

probe_round() {
  # 探测比指标上报慢：默认每 60 秒才真正 ping/tcp 一轮，其余轮次上报空数组
  [ "${NL_PROBES:-1}" = "0" ] && { echo "[]"; return; }
  now=$(date +%s)
  last=0
  [ -f "$PROBE_RES_TS" ] && last=$(cat "$PROBE_RES_TS" 2>/dev/null || echo 0)
  if [ "$last" != "0" ] && [ $((now - last)) -lt "$PROBE_EVERY" ]; then
    echo "[]"
    return
  fi
  fetch_probes
  res=$(probe_results)
  printf '%s' "$res" > "$PROBE_RES" 2>/dev/null || true
  echo "$now" > "$PROBE_RES_TS" 2>/dev/null || true
  echo "$res"
}

# ---------- 上报 ----------
report() {
  cpu=$(cpu_percent)
  mem_info
  disk_info
  net_info
  uptime=$(uptime_s)
  loads
  virt=$(virt_info)
  ip_addrs
  host=$(hostname 2>/dev/null || echo "unnamed")
  name=$(printf '%s' "$host" | sed -e 's/[^A-Za-z0-9_.-]/-/g' | cut -c1-48)
  [ -n "$name" ] || name="vps"
  os=$(os_name)
  kern=$(kernel)
  model=$(cpu_model)
  cores=$(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo)
  lat='[]'
  # 内置四线路现在由后台下发的 ICMP 探针负责，老式 latency 上报默认关闭（NL_LATENCY=1 可打开）
  if [ "${NL_LATENCY:-0}" = "1" ]; then lat=$(probe_latency); fi
  fetch_probes
  probes=$(probe_round)
  tz=$(tz_name)

  meta=$(printf '{"name":"%s","os":"%s","kernel":"%s","virt":"%s","cpuModel":"%s","cores":%s,"memTotalMb":%s,"diskTotalGb":%s,"ip4":"%s","ip6":"%s","timezone":"%s"}' \
    "$(json_escape "$name")" "$(json_escape "$os")" "$(json_escape "$kern")" "$(json_escape "$virt")" \
    "$(json_escape "$model")" "${cores:-1}" "${mem_total_mb:-0}" "${disk_total_gb:-0}" \
    "$(json_escape "$ip4")" "$(json_escape "$ip6")" "$(json_escape "$tz")")

  body=$(printf '{"agent":2,"agentVersion":"%s","meta":%s,"metrics":{"cpu":%s,"load1":%s,"load5":%s,"load15":%s,"memUsedMb":%s,"memTotalMb":%s,"swapUsedMb":%s,"diskUsedGb":%s,"diskTotalGb":%s,"netRxKbps":%s,"netTxKbps":%s,"rxBytes":%s,"txBytes":%s,"uptimeS":%s},"latency":%s,"probes":%s}' \
    "$AGENT_VERSION" \
    "$meta" "${cpu:-0}" "${load1:-0}" "${load5:-0}" "${load15:-0}" "${mem_used_mb:-0}" "${mem_total_mb:-0}" "${swap_used_mb:-0}" \
    "${disk_used_gb:-0}" "${disk_total_gb:-0}" "${net_rx_kbps:-0}" "${net_tx_kbps:-0}" "${rx:-0}" "${tx:-0}" "${uptime:-0}" "$lat" "${probes:-[]}")

  if command -v curl >/dev/null 2>&1; then
    resp=$(printf '%s' "$body" | curl -fsS -m 20 -X POST "$SERVER/api/ingest" \
      -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @- 2>&1) || {
      log "上报失败: $resp"; return 1; }
  elif command -v wget >/dev/null 2>&1; then
    tf=$(mktemp)
    printf '%s' "$body" > "$tf"
    resp=$(wget -q -T 20 -O - --header="Authorization: Bearer $TOKEN" \
      --header='Content-Type: application/json' --post-file="$tf" "$SERVER/api/ingest" 2>&1) || { rm -f "$tf"; log "上报失败: $resp"; return 1; }
    rm -f "$tf"
  else
    log "缺少 curl/wget"; return 1
  fi
  # 服务端在响应里下发更新指令（仅当后台点了「一键更新」且当前版本落后）
  upd=$(requested_update "${resp:-}")
  if [ -n "$upd" ]; then apply_update "$upd" || true; fi
  return 0
}

# ---------- 自动更新 ----------
# 从上报表的 JSON 响应里提取 "update":"x.y.z"；没有指令时输出空
requested_update() {
  case "$1" in
    *'"update":"'*) ;;
    *) return 0 ;;
  esac
  printf '%s' "$1" | sed -n 's/.*"update":"\([0-9][0-9.]*\)".*/\1/p' | head -n1
}

# 下载新版 agent，校验后原子替换并重启自身；失败时只记录日志，下一轮上报会再次收到指令并重试
apply_update() {
  upd_target="$1"
  [ -n "$upd_target" ] || return 0
  [ "$upd_target" != "$AGENT_VERSION" ] || return 0
  upd_self="$0"
  if [ ! -f "$upd_self" ] || [ ! -w "$upd_self" ]; then
    log "收到更新指令 v$upd_target，但无法写入 $upd_self（请手动重新安装）"
    return 1
  fi
  upd_tmp="${upd_self}.new.$$"
  log "收到更新指令 v$AGENT_VERSION -> v$upd_target，开始更新"
  upd_ok=0
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -m 30 "$SERVER/agent.sh" -o "$upd_tmp" 2>/dev/null && upd_ok=1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 30 -O "$upd_tmp" "$SERVER/agent.sh" 2>/dev/null && upd_ok=1
  fi
  if [ "$upd_ok" != "1" ] || [ ! -s "$upd_tmp" ]; then
    rm -f "$upd_tmp"
    log "更新失败：下载 $SERVER/agent.sh 失败，下一轮重试"
    return 1
  fi
  # 必须确实是 NodeLens agent，且版本号与下发指令一致，避免代理错误页或半截文件把脚本弄坏
  if [ "$(head -n1 "$upd_tmp" 2>/dev/null)" != '#!/bin/sh' ] \
     || ! grep -q 'NodeLens agent' "$upd_tmp" 2>/dev/null \
     || ! grep -qF "AGENT_VERSION=\"$upd_target\"" "$upd_tmp" 2>/dev/null; then
    rm -f "$upd_tmp"
    log "更新失败：下载内容校验不通过，已放弃（当前版本 v$AGENT_VERSION）"
    return 1
  fi
  chmod 755 "$upd_tmp" 2>/dev/null || true
  if ! mv -f "$upd_tmp" "$upd_self"; then
    rm -f "$upd_tmp"
    log "更新失败：无法替换 $upd_self"
    return 1
  fi
  log "已更新到 v$upd_target"
  if [ "${NL_ONCE:-0}" = "1" ]; then return 0; fi
  # 原子替换后重新执行自身，新脚本立即生效（PID 不变，systemd/openrc 无需介入）
  exec /bin/sh "$upd_self"
}

case "${1:-}" in
  --once)
    NL_ONCE=1
    export NL_ONCE
    report && log "已上报一次"
    ;;
  *)
    log "启动，server=$SERVER，间隔 ${NL_INTERVAL:-15}s"
    while true; do
      t0=$(date +%s)
      report || true
      # 固定节奏：把这轮采集耗时从等待时间里扣掉，保证每 NL_INTERVAL 秒上报一次
      took=$(( $(date +%s) - t0 ))
      gap=$(( ${NL_INTERVAL:-15} - took ))
      [ "$gap" -lt 1 ] && gap=1
      sleep "$gap"
    done
    ;;
esac
