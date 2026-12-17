#!/usr/bin/env bash
# One-shot root installer for veqsio-jira-rproxy on hp.
#
#   sudo bash /home/panjunzhong/workspace/veqsio-jira-rproxy/install-jira-proxy.sh
#
# Installs /opt/veqsio-jira-rproxy/jira-proxy.mjs and a systemd system unit
# veqsio-jira-proxy.service listening on 0.0.0.0:8089 and forwarding to
# http://127.0.0.1:8088 (the local Veqsio stack installed by
# /home/panjunzhong/workspace/veqsio/install-veqsio.sh).
#
# Safe to re-run (idempotent): copies the current source, rewrites the unit only if changed,
# daemon-reload, enable --now / restart, then waits until the proxy answers on 8089.
#
# Environment overrides:
#   PROXY_DIR       install dir              default /opt/veqsio-jira-rproxy
#   PROXY_PORT      listen port              default 8089
#   PROXY_HOST      listen address           default 0.0.0.0
#   UPSTREAM        Veqsio upstream URL      default http://127.0.0.1:8088
#   NODE_BIN        node executable          default /home/panjunzhong/.nvm/versions/node/v24.13.0/bin/node (then `command -v node`)
#   SERVICE_NAME    systemd unit name        default veqsio-jira-proxy.service
#
# Uninstall (keeps no state):
#   sudo systemctl disable --now veqsio-jira-proxy.service
#   sudo rm -f /etc/systemd/system/veqsio-jira-proxy.service /etc/systemd/system/veqsio-jira-proxy.service.d/*.conf
#   sudo systemctl daemon-reload && sudo rm -rf /opt/veqsio-jira-rproxy

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$SCRIPT_DIR/jira-proxy.mjs"
PROXY_DIR="${PROXY_DIR:-/opt/veqsio-jira-proxy}"
PROXY_PORT="${PROXY_PORT:-8089}"
PROXY_HOST="${PROXY_HOST:-0.0.0.0}"
UPSTREAM="${UPSTREAM:-http://127.0.0.1:8088}"
SERVICE_NAME="${SERVICE_NAME:-veqsio-jira-proxy.service}"
DEFAULT_NODE="/home/panjunzhong/.nvm/versions/node/v24.13.0/bin/node"

B=""; G=""; Y=""; R=""; N=""
if [ -t 1 ]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; N=$'\033[0m'; fi
step() { printf '\n%s==>%s %s\n' "$G$B" "$N" "$*"; }
info() { printf '    %s\n' "$*"; }
die()  { printf '%sERROR:%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "must run as root: sudo bash $0"
[ -f "$SRC" ] || die "missing $SRC"
command -v systemctl >/dev/null 2>&1 || die "systemctl not found"

# ------------------------------------------------------------------ node
NODE_BIN="${NODE_BIN:-$DEFAULT_NODE}"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "node executable not found (set NODE_BIN)"
# root must be able to traverse to and execute the node binary (nvm lives under /home/panjunzhong):
# every ancestor directory must grant execute to others (root) or to the owner root/group root.
NODE_DIR="$(dirname "$NODE_BIN")"
while [ "$NODE_DIR" != "/" ]; do
  bits="$(stat -c '%A' "$NODE_DIR")"
  # root needs the owner-execute bit (root owns everything) or other-execute
  if [ "${bits:3:1}" != "x" ] && [ "${bits:9:1}" != "x" ]; then
    die "root cannot traverse $NODE_DIR to execute node $NODE_BIN ($(stat -c '%A %U %G' "$NODE_DIR"))"
  fi
  NODE_DIR="$(dirname "$NODE_DIR")"
done
NODE_VERSION="$("$NODE_BIN" --version)"
info "node: $NODE_BIN ($NODE_VERSION)"

# ------------------------------------------------------------------ files
step "Install files into $PROXY_DIR"
install -d -m 0755 -o root -g root "$PROXY_DIR"
install -m 0755 -o root -g root "$SRC" "$PROXY_DIR/jira-proxy.mjs"
# verify syntax with the same node the service will run
"$NODE_BIN" --check "$PROXY_DIR/jira-proxy.mjs" || die "node --check failed on $PROXY_DIR/jira-proxy.mjs"
info "installed $PROXY_DIR/jira-proxy.mjs"

# ------------------------------------------------------------------ systemd unit
step "Write systemd unit $SERVICE_NAME"
UNIT_PATH="/etc/systemd/system/$SERVICE_NAME"
UNIT_CONTENT="[Unit]
Description=Veqsio Jira compatibility reverse proxy (port ${PROXY_PORT} -> ${UPSTREAM})
Documentation=file://${PROXY_DIR}/README.md
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=root
Group=root
WorkingDirectory=${PROXY_DIR}
Environment=PROXY_HOST=${PROXY_HOST}
Environment=PROXY_PORT=${PROXY_PORT}
Environment=UPSTREAM=${UPSTREAM}
ExecStart=${NODE_BIN} ${PROXY_DIR}/jira-proxy.mjs
Restart=always
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
"
TMP_UNIT="$(mktemp)"
printf '%s' "$UNIT_CONTENT" > "$TMP_UNIT"
if [ -f "$UNIT_PATH" ] && cmp -s "$TMP_UNIT" "$UNIT_PATH"; then
  info "unit unchanged"
else
  install -m 0644 -o root -g root "$TMP_UNIT" "$UNIT_PATH"
  info "unit written"
fi
rm -f "$TMP_UNIT"

systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
systemctl restart "$SERVICE_NAME"

# ------------------------------------------------------------------ wait for listen
step "Wait for the proxy on port $PROXY_PORT"
deadline=$(( $(date +%s) + 20 ))
code=""
while [ "$(date +%s)" -lt "$deadline" ]; do
  code="$(curl -sS -m 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PROXY_PORT}/rest/api/2/serverInfo" 2>/dev/null || true)"
  if [ "$code" = "200" ]; then break; fi
  sleep 0.5
done
if [ "$code" != "200" ]; then
  printf '%sProxy did not answer on port %s (last HTTP %s). Journal:%s\n' "$R" "$PROXY_PORT" "${code:-none}" "$N" >&2
  journalctl -u "$SERVICE_NAME" -n 30 --no-pager >&2 || true
  die "install failed"
fi
info "GET http://127.0.0.1:${PROXY_PORT}/rest/api/2/serverInfo -> 200"
info "systemctl status:"
systemctl --no-pager --lines=5 status "$SERVICE_NAME" 2>/dev/null | sed 's/^/    /' || true

# ------------------------------------------------------------------ firewall
step "Firewall"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  if ufw status 2>/dev/null | grep -qE "^${PROXY_PORT}(/tcp)?\s+ALLOW"; then
    info "ufw already allows ${PROXY_PORT}/tcp"
  else
    ufw allow "${PROXY_PORT}/tcp" >/dev/null 2>&1 && info "ufw: allowed ${PROXY_PORT}/tcp" || info "ufw: could not add rule (add manually: ufw allow ${PROXY_PORT}/tcp)"
  fi
else
  info "ufw not active (or not installed); nothing to do"
fi

step "Done"
cat <<EOF
    Proxy:    http://${PROXY_HOST}:${PROXY_PORT}  ->  ${UPSTREAM}
    Unit:     $UNIT_PATH  (logs: journalctl -u $SERVICE_NAME -f)
    Verify:   sudo bash $SCRIPT_DIR/verify-jira-proxy.sh
    Orca:     set the Jira site URL to http://LT-PanJunzhong-U-R.dc.com:${PROXY_PORT} (same PAT)
EOF
