#!/usr/bin/env bash
# =============================================================
# sync-env-shs.sh — Sync env files between local deploy/envs/
#                   and self-hosted server /opt/itrade/
# =============================================================
#
# Usage:
#   bash deploy/sync-env-shs.sh           # push: local  →  SHS (default)
#   bash deploy/sync-env-shs.sh --push    # push: local  →  SHS
#   bash deploy/sync-env-shs.sh --pull    # pull: SHS    →  local (backs up local first)
#
# Typical workflows:
#   1) Pull production config to local for inspection/dev:
#        bash deploy/sync-env-shs.sh --pull
#      (existing local .env.* files are backed up to deploy/envs/backup-<timestamp>/)
#
#   2) Edit env files locally in deploy/envs/, then push to self-hosted server:
#        bash deploy/sync-env-shs.sh
#      (then restart services on the server — see the tail of the script output)
#
# Connection is read from .env.shs in the project root:
#   SHS_HOST=<ip-or-hostname>
#   SHS_USER=<ssh-username>
#   SHS_PORT=<ssh-port>                    (optional, default: 22)
#   SHS_KEY=<path-to-private-key>          (optional; relative to project root OK)
# =============================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LOCAL_ENV_DIR="$SCRIPT_DIR/envs"
REMOTE_ENV_DIR="/opt/itrade"
ENV_SHS_FILE="$PROJECT_ROOT/.env.shs"

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
log()  { echo -e "${GREEN}[sync-env-shs]${NC} $*"; }
warn() { echo -e "${YELLOW}[sync-env-shs]${NC} $*"; }
fail() { echo -e "${RED}[sync-env-shs]${NC} $*"; exit 1; }

# ── Parse mode (push | pull) ──────────────────────────────────
MODE="push"
case "${1:-}" in
  ""|--push)      MODE="push" ;;
  --pull)         MODE="pull" ;;
  -h|--help)
    sed -n '2,28p' "${BASH_SOURCE[0]}"
    exit 0
    ;;
  *) fail "Unknown argument: $1  (expected --push or --pull, see --help)" ;;
esac

# ── Load SHS connection info ──────────────────────────────────
if [[ ! -f "$ENV_SHS_FILE" ]]; then
  fail ".env.shs not found at $ENV_SHS_FILE

Create it with:
  cat > $ENV_SHS_FILE << 'EOF'
SHS_HOST=<ip-or-hostname>
SHS_USER=<ssh-username>
SHS_PORT=22
SHS_KEY=deploy/envs/self_hosted_server_deploy_key
EOF"
fi

# shellcheck source=/dev/null
source "$ENV_SHS_FILE"

SHS_HOST="${SHS_HOST:-}"
SHS_USER="${SHS_USER:-}"
SHS_PORT="${SHS_PORT:-22}"
SHS_KEY="${SHS_KEY:-}"

[[ -z "$SHS_HOST" ]] && fail "SHS_HOST is not set in $ENV_SHS_FILE"
[[ -z "$SHS_USER" ]] && fail "SHS_USER is not set in $ENV_SHS_FILE"

# Resolve relative key path against project root
if [[ -n "$SHS_KEY" && "$SHS_KEY" != /* ]]; then
  SHS_KEY="$PROJECT_ROOT/$SHS_KEY"
fi

# ── Build SSH / SCP options ───────────────────────────────────
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o BatchMode=yes -p "$SHS_PORT")
SCP_OPTS=(-o StrictHostKeyChecking=accept-new -o BatchMode=yes -P "$SHS_PORT")

if [[ -n "$SHS_KEY" ]]; then
  [[ -f "$SHS_KEY" ]] || fail "SHS_KEY file not found: $SHS_KEY"
  chmod 600 "$SHS_KEY" 2>/dev/null || true
  SSH_OPTS+=(-i "$SHS_KEY")
  SCP_OPTS+=(-i "$SHS_KEY")
fi

REMOTE="$SHS_USER@$SHS_HOST"

# =====================================================================
# PULL MODE: SHS → local
# =====================================================================
if [[ "$MODE" == "pull" ]]; then
  mkdir -p "$LOCAL_ENV_DIR"

  # Backup existing local .env.* before overwriting
  BACKUP_DIR="$LOCAL_ENV_DIR/backup-$(date +%Y%m%d-%H%M%S)"
  shopt -s nullglob
  LOCAL_ENV_FILES=("$LOCAL_ENV_DIR"/.env.*)
  shopt -u nullglob
  if [[ ${#LOCAL_ENV_FILES[@]} -gt 0 ]]; then
    mkdir -p "$BACKUP_DIR"
    for f in "${LOCAL_ENV_FILES[@]}"; do
      cp "$f" "$BACKUP_DIR/"
    done
    log "Backed up ${#LOCAL_ENV_FILES[@]} existing local file(s) → $BACKUP_DIR"
  fi

  # Discover remote .env.* files
  REMOTE_LIST=$(ssh "${SSH_OPTS[@]}" "$REMOTE" \
    "cd $REMOTE_ENV_DIR && ls -1 .env.* 2>/dev/null || true")

  [[ -z "${REMOTE_LIST// /}" ]] && fail "No .env.* files found on remote $REMOTE_ENV_DIR"

  log "Pulling env files from $REMOTE → $LOCAL_ENV_DIR/"
  echo ""

  while IFS= read -r filename; do
    [[ -z "$filename" ]] && continue
    scp "${SCP_OPTS[@]}" \
      "${REMOTE}:${REMOTE_ENV_DIR}/${filename}" \
      "$LOCAL_ENV_DIR/${filename}"
    chmod 600 "$LOCAL_ENV_DIR/${filename}" 2>/dev/null || true
    log "  ⬇️   $filename"
  done <<< "$REMOTE_LIST"

  echo ""
  log "Pull complete. Local envs are in $LOCAL_ENV_DIR/"
  [[ -d "$BACKUP_DIR" ]] && echo "  Previous local files backed up to: $BACKUP_DIR"
  echo ""
  exit 0
fi

# =====================================================================
# PUSH MODE: local → SHS
# =====================================================================

# ── Check local envs directory ────────────────────────────────
if [[ ! -d "$LOCAL_ENV_DIR" ]]; then
  fail "Local env directory not found: $LOCAL_ENV_DIR

Create it and copy the templates:
  mkdir -p $LOCAL_ENV_DIR
  cp $SCRIPT_DIR/env.db.template      $LOCAL_ENV_DIR/.env.db
  cp $SCRIPT_DIR/env.console.template $LOCAL_ENV_DIR/.env.console
  cp $SCRIPT_DIR/env.web.template     $LOCAL_ENV_DIR/.env.web
Then fill in the real values and re-run this script."
fi

# ── Find env files to sync ────────────────────────────────────
ENV_FILES=()
for f in "$LOCAL_ENV_DIR"/.env.*; do
  [[ -f "$f" ]] && ENV_FILES+=("$f")
done

if [[ ${#ENV_FILES[@]} -eq 0 ]]; then
  fail "No .env.* files found in $LOCAL_ENV_DIR"
fi

# ── Sync each file ────────────────────────────────────────────
TMP_DIR="/tmp/itrade-envs-$$"

log "Syncing ${#ENV_FILES[@]} env file(s) via scp → $REMOTE:$REMOTE_ENV_DIR/"
echo ""

# ── Step 1: Create tar archive and upload in single operation ──
TAR_FILE="/tmp/itrade-envs-$$.tar.gz"
log "Creating archive..."

ENV_BASENAMES=()
for f in "${ENV_FILES[@]}"; do
  ENV_BASENAMES+=("$(basename "$f")")
done

# Create tar without macOS extended attributes to avoid warnings
tar --no-xattrs -czf "$TAR_FILE" -C "$LOCAL_ENV_DIR" "${ENV_BASENAMES[@]}" 2>/dev/null || \
tar -czf "$TAR_FILE" -C "$LOCAL_ENV_DIR" "${ENV_BASENAMES[@]}"

ssh "${SSH_OPTS[@]}" "$REMOTE" "mkdir -p $TMP_DIR"
scp "${SCP_OPTS[@]}" "$TAR_FILE" "${REMOTE}:${TMP_DIR}.tar.gz"
ssh "${SSH_OPTS[@]}" "$REMOTE" "tar -xzf ${TMP_DIR}.tar.gz -C $TMP_DIR && rm ${TMP_DIR}.tar.gz"

rm -f "$TAR_FILE"

for local_file in "${ENV_FILES[@]}"; do
  filename="$(basename "$local_file")"
  log "  ⬆️   $filename → $TMP_DIR/"
done

# ── Step 2: Move files to final destination with correct ownership ──
MOVE_CMD=" (sudo -n mkdir -p $REMOTE_ENV_DIR 2>/dev/null || mkdir -p $REMOTE_ENV_DIR) && (sudo -n mv $TMP_DIR/.env.* $REMOTE_ENV_DIR/ 2>/dev/null || mv $TMP_DIR/.env.* $REMOTE_ENV_DIR/) && (sudo -n chown $SHS_USER:$SHS_USER $REMOTE_ENV_DIR/.env.* 2>/dev/null || true) && (sudo -n chmod 600 $REMOTE_ENV_DIR/.env.* 2>/dev/null || chmod 600 $REMOTE_ENV_DIR/.env.*) && rm -rf $TMP_DIR"

ssh "${SSH_OPTS[@]}" "$REMOTE" "$MOVE_CMD"

echo ""
log "All env files synced successfully."
echo ""
echo "  Remote location : $REMOTE:$REMOTE_ENV_DIR/"
echo "  SSH port        : $SHS_PORT"
echo ""
echo "  To apply changes, restart affected services on the self-hosted server:"
echo "    ssh -p $SHS_PORT $REMOTE"
echo "    cd /opt/itrade/app"
echo "    docker compose -f docker-compose.prod.yml up -d --force-recreate console web"
echo ""
