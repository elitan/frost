#!/bin/bash
set -e

export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_MODE=a
export NEEDRESTART_SUSPEND=1

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

START_TIME=$(date +%s)
timer() {
  local now=$(date +%s)
  local elapsed=$((now - START_TIME))
  echo -e "${YELLOW}[${elapsed}s]${NC} $1"
}

FROST_DIR="/opt/frost"
FROST_BIND_HOST="${FROST_BIND_HOST:-127.0.0.1}"
FROST_REPO="https://github.com/elitan/frost"
# Pinned bun version (keep in sync with update.sh)
FROST_BUN_VERSION="1.4.4"
FROST_VERSION=""
FROST_BRANCH=""
USE_TARBALL=true
CREATE_API_KEY=false

ensure_cleanup_api_key() {
  if [ -f "$FROST_DIR/scripts/ensure-cleanup-api-key.ts" ]; then
    FROST_JWT_SECRET="$FROST_JWT_SECRET" FROST_DATA_DIR="$FROST_DIR/data" \
      bun scripts/ensure-cleanup-api-key.ts
    return
  fi

  if [ -f "$FROST_DIR/apps/app/scripts/ensure-cleanup-api-key.ts" ]; then
    FROST_JWT_SECRET="$FROST_JWT_SECRET" FROST_DATA_DIR="$FROST_DIR/data" \
      bun --cwd apps/app scripts/ensure-cleanup-api-key.ts
    return
  fi

  timer "Cleanup API key provisioner not found; skipping for older install"
}

# Check for --create-api-key before getopts (getopts doesn't handle long options)
for arg in "$@"; do
  case $arg in
    --create-api-key) CREATE_API_KEY=true ;;
  esac
done

# Filter out --create-api-key for getopts
ARGS=()
for arg in "$@"; do
  if [ "$arg" != "--create-api-key" ]; then
    ARGS+=("$arg")
  fi
done
set -- "${ARGS[@]}"

while getopts "v:b:" opt; do
  case $opt in
    v) FROST_VERSION="$OPTARG" ;;
    b) FROST_BRANCH="$OPTARG"; USE_TARBALL=false ;;
    *) echo "Usage: $0 [-v version] [-b branch] [--create-api-key]"; exit 1 ;;
  esac
done

echo -e "${GREEN}Frost Installation Script${NC}"
if [ -n "$FROST_VERSION" ]; then
  echo -e "Version: ${YELLOW}$FROST_VERSION${NC}"
fi
echo ""

# Check if running as root
if [ "$EUID" -ne 0 ]; then
  echo -e "${RED}Please run as root (sudo)${NC}"
  exit 1
fi

# Check if Linux
if [ "$(uname)" != "Linux" ]; then
  echo -e "${RED}This script only supports Linux${NC}"
  exit 1
fi

# Generate JWT secret
FROST_JWT_SECRET=$(openssl rand -base64 32)

# One-time token required to complete initial setup (POST /api/setup), so a
# scanner can't claim a fresh install before the owner does.
FROST_SETUP_TOKEN=$(openssl rand -hex 16)

echo ""
timer "Installing dependencies..."

# Install build tools if not present
if ! command -v git &> /dev/null || ! command -v unzip &> /dev/null || ! command -v jq &> /dev/null; then
  timer "apt-get update..."
  apt-get -o DPkg::Lock::Timeout=600 update -qq
  timer "apt-get install build tools..."
  apt-get -o DPkg::Lock::Timeout=600 install -y -qq git unzip build-essential jq > /dev/null
else
  timer "Build tools already installed"
fi

if [ "${FROST_SKIP_ZFS:-}" != "1" ] && { ! command -v zfs &> /dev/null || ! command -v zpool &> /dev/null; }; then
  timer "Installing zfsutils-linux..."
  apt-get -o DPkg::Lock::Timeout=600 update -qq
  apt-get -o DPkg::Lock::Timeout=600 install -y -qq --no-install-recommends zfsutils-linux > /dev/null || true
fi

# Install Docker if not present
if ! command -v docker &> /dev/null; then
  timer "Installing Docker..."
  curl -fsSL https://get.docker.com | sh
  systemctl enable docker
  systemctl start docker
else
  timer "Docker already installed"
fi

# Configure Docker network pools for more networks (~70k instead of ~31)
DOCKER_POOLS='[{"base":"10.0.0.0/8","size":24},{"base":"172.17.0.0/12","size":24},{"base":"192.168.0.0/16","size":24}]'
DAEMON_JSON="/etc/docker/daemon.json"

if [ -f "$DAEMON_JSON" ] && grep -q "default-address-pools" "$DAEMON_JSON"; then
  timer "Docker network pools already configured"
else
  if [ -f "$DAEMON_JSON" ]; then
    timer "Updating Docker daemon config..."
    jq --argjson pools "$DOCKER_POOLS" '. + {"default-address-pools": $pools}' "$DAEMON_JSON" > "$DAEMON_JSON.tmp"
    mv "$DAEMON_JSON.tmp" "$DAEMON_JSON"
  else
    timer "Creating Docker daemon config..."
    echo "{\"default-address-pools\": $DOCKER_POOLS}" | jq '.' > "$DAEMON_JSON"
  fi
  timer "Restarting Docker to apply network config..."
  systemctl restart docker
fi

# Install/upgrade Caddy with pinned Cloudflare DNS module (update when upgrading Caddy)
CADDY_VERSION="v2.10.2"
CADDY_CLOUDFLARE_MIN_VERSION="v0.2.4"

caddy_cloudflare_version_ok() {
  local caddy_bin="${1:-caddy}"
  local installed
  installed=$("$caddy_bin" list-modules --versions 2>/dev/null | awk '$1 == "dns.providers.cloudflare" { print $2; exit }')
  [ -n "$installed" ] || return 1
  awk -v a="${installed#v}" -v b="${CADDY_CLOUDFLARE_MIN_VERSION#v}" 'BEGIN {
    is_pre = (a ~ /-/);
    sub(/-.*/, "", a); sub(/-.*/, "", b);
    na = split(a, av, "."); nb = split(b, bv, ".");
    if (na < 2 || nb < 2) exit 1;
    for (i = 1; i <= 3; i++) {
      if (i <= na && av[i] !~ /^[0-9]+$/) exit 1;
      ai = (i <= na) ? av[i] + 0 : 0;
      bi = (i <= nb) ? bv[i] + 0 : 0;
      if (ai > bi) exit 0;
      if (ai < bi) exit 1;
    }
    exit is_pre ? 1 : 0;
  }'
}

if ! caddy_cloudflare_version_ok; then
  timer "Downloading Caddy ${CADDY_VERSION} with Cloudflare DNS ${CADDY_CLOUDFLARE_MIN_VERSION}..."

  ARCH=$(uname -m)
  case $ARCH in
    x86_64) CADDY_ARCH="amd64" ;;
    aarch64|arm64) CADDY_ARCH="arm64" ;;
    *) echo "Unsupported architecture: $ARCH"; exit 1 ;;
  esac

  CADDY_TMP=$(mktemp /tmp/caddy.XXXXXX)
  if ! curl -fsSL "https://caddyserver.com/api/download?os=linux&arch=${CADDY_ARCH}&p=github.com/caddy-dns/cloudflare@${CADDY_CLOUDFLARE_MIN_VERSION}&version=${CADDY_VERSION}" -o "$CADDY_TMP"; then
    rm -f "$CADDY_TMP"
    echo "Failed to download Caddy ${CADDY_VERSION}"
    exit 1
  fi
  chmod 755 "$CADDY_TMP"
  if ! caddy_cloudflare_version_ok "$CADDY_TMP"; then
    rm -f "$CADDY_TMP"
    echo "Downloaded Caddy binary does not include dns.providers.cloudflare >= ${CADDY_CLOUDFLARE_MIN_VERSION}"
    exit 1
  fi

  systemctl stop caddy 2>/dev/null || true
  mv -f "$CADDY_TMP" /usr/bin/caddy
else
  timer "Caddy DNS modules present"
fi

CADDY_UNIT=/etc/systemd/system/caddy.service
if [ ! -f "$CADDY_UNIT" ]; then
  timer "Configuring Caddy service..."
  # Frost owns Caddy's config via the admin API (POST /load), which Caddy
  # autosaves. `--resume` restarts from that autosave and only falls back to
  # the Caddyfile on first boot. No ExecReload: `caddy reload` needs a config
  # file, and reloading the Caddyfile would wipe Frost's routes.
  groupadd --system caddy 2>/dev/null || true
  # Use --no-create-home to avoid copying /etc/skel (can be multi-GB on CI runners)
  useradd --system --no-log-init --gid caddy --no-create-home --home-dir /var/lib/caddy --shell /usr/sbin/nologin caddy 2>/dev/null || true
  mkdir -p /var/lib/caddy
  chown caddy:caddy /var/lib/caddy

  cat > "$CADDY_UNIT" << 'CADDY_SERVICE'
[Unit]
Description=Caddy
After=network.target network-online.target
Requires=network-online.target

[Service]
Type=notify
User=caddy
Group=caddy
ExecStart=/usr/bin/caddy run --environ --resume --config /etc/caddy/Caddyfile
TimeoutStopSec=5s
LimitNOFILE=1048576
LimitNPROC=512
PrivateTmp=true
ProtectSystem=full
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
CADDY_SERVICE

  mkdir -p /etc/caddy
  systemctl daemon-reload
  systemctl enable caddy
elif grep -q '^ExecStart=/usr/bin/caddy run --environ --config /etc/caddy/Caddyfile$' "$CADDY_UNIT"; then
  # Migrate units written by older installers (see comment above)
  sed -i 's|^ExecStart=/usr/bin/caddy run --environ --config /etc/caddy/Caddyfile$|ExecStart=/usr/bin/caddy run --environ --resume --config /etc/caddy/Caddyfile|' "$CADDY_UNIT"
  sed -i '\|^ExecReload=/usr/bin/caddy reload --config /etc/caddy/Caddyfile|d' "$CADDY_UNIT"
  systemctl daemon-reload
fi

is_valid_ipv4() {
  local ip="$1"
  if [[ ! "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    return 1
  fi
  IFS='.' read -r o1 o2 o3 o4 <<< "$ip"
  for octet in "$o1" "$o2" "$o3" "$o4"; do
    if [ "$octet" -lt 0 ] || [ "$octet" -gt 255 ]; then
      return 1
    fi
  done
  return 0
}

get_public_ipv4() {
  if [ -n "${FROST_PUBLIC_IP:-}" ] && is_valid_ipv4 "$FROST_PUBLIC_IP"; then
    echo "$FROST_PUBLIC_IP"
    return 0
  fi
  local candidate=""
  for url in \
    "https://api.ipify.org" \
    "https://checkip.amazonaws.com" \
    "https://ipv4.icanhazip.com" \
    "https://ifconfig.me/ip"
  do
    candidate=$(curl -4 -fsSL --connect-timeout 3 --max-time 5 "$url" 2>/dev/null | tr -d '\r' | tr -d '\n' || true)
    if is_valid_ipv4 "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

# Wake proxy for scale to zero (internal wake, Postgres). Release tarballs
# ship static binaries (activator/<arch>/); source checkouts build it from
# apps/activator. Either way the image is built locally, nothing is pulled.
# Not fatal: without it Frost runs without wake proxies (services wake through
# their domains, Postgres branches sleep without a proxy). Keep in sync with
# update.sh.
ensure_activator_image() {
  local env_file="$FROST_DIR/.env"
  local arch
  case "$(uname -m)" in
    x86_64) arch="amd64" ;;
    aarch64 | arm64) arch="arm64" ;;
    *) arch="" ;;
  esac
  sed -i '/^FROST_ACTIVATOR_IMAGE=frost-activator:source$/d' "$env_file" 2>/dev/null || true
  if [ "${FROST_ACTIVATOR_PREBUILT:-}" = "1" ] && docker image inspect frost-activator:source > /dev/null 2>&1; then
    echo "FROST_ACTIVATOR_IMAGE=frost-activator:source" >> "$env_file"
    return 0
  fi
  if [ -f "$FROST_DIR/apps/activator/Dockerfile" ]; then
    if docker build -q -t frost-activator:source "$FROST_DIR/apps/activator" > /dev/null; then
      echo "FROST_ACTIVATOR_IMAGE=frost-activator:source" >> "$env_file"
      return 0
    fi
  elif [ -n "$arch" ] && [ -x "$FROST_DIR/activator/$arch/frost-activator" ]; then
    local version
    version=$(grep '"version"' "$FROST_DIR/package.json" 2>/dev/null | head -1 | sed 's/.*"version": *"\([^"]*\)".*/\1/')
    # Frost uses frost-activator:<its version> by default.
    if docker build -q -f "$FROST_DIR/activator/Dockerfile" -t "frost-activator:$version" "$FROST_DIR/activator/$arch" > /dev/null; then
      return 0
    fi
  fi
  echo -e "${YELLOW}Warning: no wake proxy image; scale to zero runs without internal wake${NC}"
}

detect_single_zfs_pool() {
  if ! command -v zpool &> /dev/null; then
    return 0
  fi

  local pools
  local count
  pools=$(zpool list -H -o name 2>/dev/null | awk 'NF {print}')
  count=$(echo "$pools" | awk 'NF {c++} END {print c+0}')

  if [ "$count" -eq 1 ]; then
    echo "$pools"
  fi
}

SERVER_IP=$(get_public_ipv4 || true)
if ! is_valid_ipv4 "$SERVER_IP"; then
  SERVER_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '/src/ {print $7; exit}')
fi
if ! is_valid_ipv4 "$SERVER_IP"; then
  echo -e "${RED}Failed to detect public IPv4 address${NC}"
  exit 1
fi

# Configure Caddy with self-signed HTTPS. This IP-only Caddyfile is the
# first-boot config; Frost's first config sync replaces it (and the IP route)
# and Caddy then resumes Frost's autosaved config on restart.
timer "Configuring Caddy..."
cat > /etc/caddy/Caddyfile << EOF
:80 {
  redir https://$SERVER_IP{uri} permanent
}

$SERVER_IP {
  tls internal
  reverse_proxy localhost:3000
}
EOF
systemctl restart caddy

# Install pinned Bun if missing or a different version (needed for setup script)
export BUN_INSTALL="$HOME/.bun"
export PATH="$BUN_INSTALL/bin:$PATH"
CURRENT_BUN_VERSION=""
if [ -x "$BUN_INSTALL/bin/bun" ]; then
  CURRENT_BUN_VERSION=$("$BUN_INSTALL/bin/bun" --version 2>/dev/null || true)
fi
if [ "$CURRENT_BUN_VERSION" != "$FROST_BUN_VERSION" ]; then
  timer "Installing Bun $FROST_BUN_VERSION..."
  curl -fsSL https://bun.sh/install 2>/dev/null | bash -s "bun-v$FROST_BUN_VERSION" > /dev/null 2>&1
else
  timer "Bun $FROST_BUN_VERSION already installed"
fi
ln -sf "$BUN_INSTALL/bin/bun" /usr/local/bin/bun

echo ""
timer "Setting up Frost..."

# Remove existing installation
if [ -d "$FROST_DIR" ]; then
  timer "Removing existing installation..."
  rm -rf "$FROST_DIR"
fi

if [ "$USE_TARBALL" = true ]; then
  # Download release tarball
  if [ -n "$FROST_VERSION" ]; then
    TARBALL_URL="$FROST_REPO/releases/download/$FROST_VERSION/frost-${FROST_VERSION}.tar.gz"
  else
    timer "Fetching latest release..."
    FROST_VERSION=$(curl -sL "$FROST_REPO/releases/latest" -o /dev/null -w '%{url_effective}' | sed 's|.*/||')
    if [ -z "$FROST_VERSION" ] || [ "$FROST_VERSION" = "releases" ]; then
      echo -e "${RED}Failed to get latest release${NC}"
      exit 1
    fi
    TARBALL_URL="$FROST_REPO/releases/download/$FROST_VERSION/frost-${FROST_VERSION}.tar.gz"
  fi

  timer "Downloading Frost $FROST_VERSION..."
  DOWNLOAD_DIR=$(mktemp -d)
  TARBALL_NAME="frost-${FROST_VERSION}.tar.gz"
  curl -fsSL "$TARBALL_URL" -o "$DOWNLOAD_DIR/$TARBALL_NAME"
  if curl -fsSL "$FROST_REPO/releases/download/$FROST_VERSION/SHA256SUMS" -o "$DOWNLOAD_DIR/SHA256SUMS"; then
    EXPECTED_SHA=$(awk -v n="$TARBALL_NAME" '$2 == n || $2 == "*" n { print $1; exit }' "$DOWNLOAD_DIR/SHA256SUMS")
    ACTUAL_SHA=$(sha256sum "$DOWNLOAD_DIR/$TARBALL_NAME" | awk '{print $1}')
    if [ -z "$EXPECTED_SHA" ] || [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
      echo -e "${RED}Checksum verification failed for $TARBALL_NAME${NC}"
      rm -rf "$DOWNLOAD_DIR"
      exit 1
    fi
    timer "Verified $TARBALL_NAME (sha256 $ACTUAL_SHA)"
  else
    echo -e "${YELLOW}Warning: release $FROST_VERSION has no SHA256SUMS; skipping checksum verification${NC}"
  fi
  mkdir -p "$FROST_DIR"
  tar -xzf "$DOWNLOAD_DIR/$TARBALL_NAME" -C "$FROST_DIR"
  rm -rf "$DOWNLOAD_DIR"

  cd "$FROST_DIR"

  # Install production deps for scripts (migrate, setup, etc.)
  timer "Installing dependencies (bun)..."
  bun install --production --frozen-lockfile
else
  # Branch mode: clone and build from source (like main branch behavior)
  timer "Cloning Frost (branch: $FROST_BRANCH)..."
  git clone --depth 1 -b "$FROST_BRANCH" "${FROST_REPO}.git" "$FROST_DIR"
  git config --global --add safe.directory "$FROST_DIR"
  cd "$FROST_DIR"

  timer "Installing dependencies (bun)..."
  bun install --frozen-lockfile

  timer "Clearing Next.js cache..."
  rm -rf .next node_modules/.cache

  timer "Building (bun run build)..."
  BUILD_OK=false
  for attempt in 1 2 3; do
    if NEXT_TELEMETRY_DISABLED=1 bun run build; then
      BUILD_OK=true
      break
    fi
    timer "Build failed (attempt $attempt/3), retrying..."
    rm -rf apps/app/.next
    sleep 2
  done
  if [ "$BUILD_OK" = false ]; then
    echo -e "${RED}Build failed after 3 attempts${NC}"
    exit 1
  fi
fi

# Create data directory
mkdir -p "$FROST_DIR/data"
ZFS_POOL=$(detect_single_zfs_pool || true)
ZFS_DATASET_BASE="frost/databases"
ZFS_MOUNT_BASE="/opt/frost/data/postgres/zfs"

mkdir -p "$ZFS_MOUNT_BASE"
if [ -n "$ZFS_POOL" ] && command -v zfs &> /dev/null && command -v zpool &> /dev/null; then
  if zpool list -H -o name "$ZFS_POOL" > /dev/null 2>&1; then
    zfs list -H "$ZFS_POOL/$ZFS_DATASET_BASE" > /dev/null 2>&1 || zfs create -p "$ZFS_POOL/$ZFS_DATASET_BASE" > /dev/null 2>&1 || true
  fi
fi

# Create .env file
(
  umask 077
  cat > "$FROST_DIR/.env" << EOF
FROST_JWT_SECRET=$FROST_JWT_SECRET
FROST_SETUP_TOKEN=$FROST_SETUP_TOKEN
FROST_DATA_DIR=$FROST_DIR/data
FROST_POSTGRES_ZFS_POOL=$ZFS_POOL
FROST_POSTGRES_ZFS_DATASET_BASE=$ZFS_DATASET_BASE
FROST_POSTGRES_ZFS_MOUNT_BASE=$ZFS_MOUNT_BASE
NODE_ENV=production
# Bind loopback only; Caddy proxies public traffic to localhost:3000
HOSTNAME=$FROST_BIND_HOST
EOF
  for opt_var in \
    FROST_SCALE_TO_ZERO_MINUTE_MS \
    FROST_SCALE_TO_ZERO_INTERVAL_MS \
    FROST_DATABASE_POLICY_INTERVAL_MS \
    FROST_RECONCILE_INTERVAL_MS \
    FROST_SKIP_TYPECHECK \
    FROST_SKIP_ZFS \
    FROST_ACTIVATOR_PREBUILT
  do
    if [ -n "${!opt_var:-}" ]; then
      echo "${opt_var}=${!opt_var}" >> "$FROST_DIR/.env"
    fi
  done
)
chmod 600 "$FROST_DIR/.env"

# For branch mode, symlink .env to apps/app so it's accessible when running from there
if [ "$USE_TARBALL" = false ] && [ -d "$FROST_DIR/apps/app" ]; then
  ln -sf "$FROST_DIR/.env" "$FROST_DIR/apps/app/.env"
fi

timer "Preparing the wake proxy image..."
ensure_activator_image

timer "Running migrations..."
bun run migrate

timer "Ensuring cleanup API key..."
ensure_cleanup_api_key

# Create systemd service
echo ""
timer "Creating systemd service..."

# Tarball mode uses standalone server.js, branch mode uses bun run start
if [ "$USE_TARBALL" = true ]; then
  EXEC_START="/usr/local/bin/bun $FROST_DIR/server.js"
else
  EXEC_START="/usr/local/bin/bun run start --hostname $FROST_BIND_HOST"
fi

cat > /etc/systemd/system/frost.service << EOF
[Unit]
Description=Frost
After=network.target docker.service caddy.service

[Service]
Type=simple
WorkingDirectory=$FROST_DIR
TimeoutStartSec=900
# Enqueue-only hook: if an update was requested, frost-update.service applies,
# health checks and (on failure) rolls back. Must match FROST_UPDATE_HOOK in update.sh.
ExecStartPre=-/bin/sh -c 'test ! -f $FROST_DIR/data/.update-requested || systemctl start --no-block frost-update.service'
ExecStart=$EXEC_START
Restart=on-failure
EnvironmentFile=$FROST_DIR/.env

[Install]
WantedBy=multi-user.target
EOF

# Self-update runs in its own unit so it can stop/start frost, health check
# the new version and roll back. Must match render_update_unit in update.sh.
cat > /etc/systemd/system/frost-update.service << EOF
[Unit]
Description=Frost self-update
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$FROST_DIR
Environment=HOME=/root
ExecStart=/bin/bash $FROST_DIR/update.sh --apply
TimeoutStartSec=3600
EOF

cat > /etc/systemd/system/frost-cleanup.service << EOF
[Unit]
Description=Frost Docker Cleanup
After=frost.service

[Service]
Type=oneshot
ExecStart=$FROST_DIR/cleanup.sh
EOF

cat > /etc/systemd/system/frost-cleanup.timer << EOF
[Unit]
Description=Frost Docker Cleanup Timer

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true

[Install]
WantedBy=timers.target
EOF

chmod +x "$FROST_DIR/cleanup.sh"

# Reload systemd and start services
systemctl daemon-reload
systemctl enable frost
systemctl enable frost-cleanup.timer
systemctl start frost-cleanup.timer
systemctl restart frost

# Wait for Frost to start
timer "Waiting for Frost to start..."
FROST_STARTED=false
for _ in $(seq 1 20); do
  if curl -fsS -o /dev/null http://localhost:3000/api/health 2>/dev/null; then
    FROST_STARTED=true
    break
  fi
  sleep 0.5
done

# Health check
if [ "$FROST_STARTED" = true ]; then
  timer "Frost is running"
else
  echo -e "${YELLOW}Warning: Could not reach Frost. Check: journalctl -u frost -f${NC}"
fi

TOTAL_TIME=$(($(date +%s) - START_TIME))
echo ""
echo -e "${GREEN}Installation complete! (${TOTAL_TIME}s total)${NC}"
echo ""
echo -e "Frost is running at: ${GREEN}https://$SERVER_IP${NC}"
echo -e "${YELLOW}Note: Browser will show certificate warning (self-signed). Click through to proceed.${NC}"

if [ "$CREATE_API_KEY" = true ]; then
  echo ""
  timer "Creating API key..."
  # Frost may still hold the SQLite write lock while it starts up; older
  # releases' key script has no busy timeout, so retry a few times.
  FROST_API_KEY=""
  for attempt in 1 2 3 4 5; do
    if [ "$USE_TARBALL" = true ]; then
      FROST_API_KEY=$(FROST_JWT_SECRET="$FROST_JWT_SECRET" FROST_DATA_DIR="$FROST_DIR/data" bun scripts/create-api-key.ts install) && break
    else
      FROST_API_KEY=$(FROST_JWT_SECRET="$FROST_JWT_SECRET" FROST_DATA_DIR="$FROST_DIR/data" bun --cwd apps/app scripts/create-api-key.ts install) && break
    fi
    FROST_API_KEY=""
    sleep "$attempt"
  done
  if [ -z "$FROST_API_KEY" ]; then
    echo -e "${RED}Failed to create API key${NC}"
    exit 1
  fi
  echo -e "API Key: ${YELLOW}$FROST_API_KEY${NC}"
  echo "(use with X-Frost-Token header)"
fi

echo ""
echo -e "Setup URL: ${YELLOW}https://$SERVER_IP/setup?token=$FROST_SETUP_TOKEN${NC}"
echo "(one-time setup token; also stored as FROST_SETUP_TOKEN in $FROST_DIR/.env)"

echo ""
echo "Next steps:"
echo "  1. Open the setup URL above to set your admin password"
echo "  2. Point your domain to $SERVER_IP"
echo "  3. Go to Settings in Frost to configure SSL"
echo ""
echo "Useful commands:"
echo "  systemctl status frost    - check status"
echo "  systemctl restart frost   - restart"
echo "  journalctl -u frost -f    - view logs"
echo "  /opt/frost/update.sh      - update to latest version"
