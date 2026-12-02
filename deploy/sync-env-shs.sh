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
# Besides .env.* files, this script ALSO syncs the Firebase service account
# (deploy/envs/firebase-service-account.json → /opt/itrade/), which the
# console bind-mounts as /secrets/firebase-service-account.json for FCM push.
# The remote copy is chowned to 1001:65533 (container user `appuser`) —
# if owned by the ssh user (root:600) the container cannot read it and every
# order push fails SILENTLY (incident 2026-12-02: a missing file let Docker
# auto-create an empty DIRECTORY at the bind source → EISDIR per event).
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
    sed -n '2,36p' "${BASH_SOURCE[0]}"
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

# ── Firebase service account (bind-mounted by console/web compose services) ──
FIREBASE_LOCAL="$LOCAL_ENV_DIR/firebase-service-account.json"
FIREBASE_REMOTE="$REMOTE_ENV_DIR/firebase-service-account.json"
FIREBASE_STAGE="/tmp/firebase-service-account-$$.json"  # remote staging path
FIREBASE_UID=1001   # appuser inside the console container
FIREBASE_GID=65533  # nogroup

# Validate a service-account JSON (guards both the push source and the pull
# result — a truncated/garbage file must never replace a working credential).
_firebase_valid() {
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if (d.get("type")=="service_account" and d.get("private_key") and d.get("project_id")) else 1)' "$1" 2>/dev/null
}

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

  # Back up the local Firebase credential too — the pull below overwrites it
  # when a copy exists on the remote. cp -p preserves mode 600.
  if [[ -f "$FIREBASE_LOCAL" ]]; then
    mkdir -p "$BACKUP_DIR"
    cp -p "$FIREBASE_LOCAL" "$BACKUP_DIR/"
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

  # Pull the Firebase service account too (if present on the remote).
  # Pulls to a TEMP file, validates, then moves — a truncated transfer must
  # never clobber a good local credential. A Docker auto-created empty
  # DIRECTORY at the remote path (incident 2026-12-02) is detected and
  # reported without failing the rest of the pull.
  FIREBASE_PULL_TMP="$LOCAL_ENV_DIR/.firebase-service-account.pull.tmp"
  rm -f "$FIREBASE_PULL_TMP"
  touch "$FIREBASE_PULL_TMP" && chmod 600 "$FIREBASE_PULL_TMP"  # scp keeps existing perms — no world-readable window
  SA_EXISTS=false
  if ssh "${SSH_OPTS[@]}" "$REMOTE" "test -f $FIREBASE_REMOTE"; then SA_EXISTS=true; fi
  if [[ "$SA_EXISTS" == true ]]; then
    if scp "${SCP_OPTS[@]}" "${REMOTE}:${FIREBASE_REMOTE}" "$FIREBASE_PULL_TMP"; then
      if _firebase_valid "$FIREBASE_PULL_TMP"; then
        mv "$FIREBASE_PULL_TMP" "$FIREBASE_LOCAL"
        chmod 600 "$FIREBASE_LOCAL" 2>/dev/null || true
        log "  ⬇️   firebase-service-account.json"
      else
        rm -f "$FIREBASE_PULL_TMP"
        warn "Remote $FIREBASE_REMOTE is not a valid service-account JSON —"
        warn "local credential LEFT UNCHANGED (a backup was made if it existed)."
      fi
    else
      rm -f "$FIREBASE_PULL_TMP"
      warn "scp of the Firebase credential failed (network flake?) — local credential LEFT UNCHANGED."
    fi
  elif ssh "${SSH_OPTS[@]}" "$REMOTE" "test -d $FIREBASE_REMOTE"; then
    warn "Remote $FIREBASE_REMOTE is a DIRECTORY (Docker auto-created bind source —"
    warn "incident 2026-12-02). It was NOT pulled; fix by pushing a real credential:"
    warn "  bash deploy/sync-env-shs.sh --push"
  else
    warn "No $FIREBASE_REMOTE on remote — console push notifications would be"
    warn "silently dead there. Push one with: bash deploy/sync-env-shs.sh --push"
  fi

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

# ── Step 3: Sync the Firebase service account ──────────────────
# The console bind-mounts this file into the container as
# /secrets/firebase-service-account.json (read by `appuser`, uid 1001).
# Push handles the historical failure modes:
#   a) remote path missing            → created by the upload
#   b) remote path is an empty DIRECTORY (Docker auto-created it on the very
#      first `up` when the file was absent — incident 2026-12-02) → rmdir
#      first, then upload the real file. A NON-empty directory aborts
#      loudly (never rm -rf a non-empty path at the bind source).
# The write is staged then `cat >`-ed onto the SAME inode: file bind mounts
# follow the inode, so an mv/rename (new inode) would leave the running
# container reading the OLD file until recreated. chown/chmod on the same
# inode apply live — no container restart needed for content/perm changes.
# Ownership is FORCED to 1001:65533 + 600: any other owner+600 combination
# is unreadable by the container (EACCES → push silently dead again).
if [[ -f "$FIREBASE_LOCAL" ]]; then
  # Refuse to clobber a good remote credential with an invalid local file
  command -v python3 >/dev/null 2>&1 || fail "python3 not found — required to validate the Firebase credential before pushing."
  if ! _firebase_valid "$FIREBASE_LOCAL"; then
    fail "Local $FIREBASE_LOCAL is not a valid service-account JSON (needs type=service_account, private_key, project_id) — aborting push of the credential."
  fi
  log "Syncing firebase-service-account.json → $REMOTE:$FIREBASE_REMOTE"

  # b) clear a stale Docker-created EMPTY directory at the bind source
  if ssh "${SSH_OPTS[@]}" "$REMOTE" "test -d $FIREBASE_REMOTE" && \
     ! ssh "${SSH_OPTS[@]}" "$REMOTE" "test -f $FIREBASE_REMOTE"; then
    if ssh "${SSH_OPTS[@]}" "$REMOTE" "rmdir $FIREBASE_REMOTE"; then
      warn "Removed stale empty directory at $FIREBASE_REMOTE (Docker auto-created bind source — incident 2026-12-02 shape)."
    else
      fail "$FIREBASE_REMOTE is a NON-empty directory — refusing to delete it. Inspect it manually before re-pushing."
    fi
  fi

  # Back up the existing remote credential before overwriting it
  if ssh "${SSH_OPTS[@]}" "$REMOTE" "test -f $FIREBASE_REMOTE"; then
    ssh "${SSH_OPTS[@]}" "$REMOTE" "cp -p $FIREBASE_REMOTE ${FIREBASE_REMOTE}.bak" \
      && log "  Remote backup: ${FIREBASE_REMOTE}.bak"
  fi

  # Stage → fix owner/mode on the STAGING file → same-inode write into place.
  # chown before the write means the final path NEVER holds a wrong-owner
  # file, even if a later step fails.
  scp "${SCP_OPTS[@]}" "$FIREBASE_LOCAL" "${REMOTE}:${FIREBASE_STAGE}"
  if ! ssh "${SSH_OPTS[@]}" "$REMOTE" \
    "chown $FIREBASE_UID:$FIREBASE_GID $FIREBASE_STAGE && chmod 600 $FIREBASE_STAGE && cat $FIREBASE_STAGE > $FIREBASE_REMOTE && rm -f $FIREBASE_STAGE"; then
    ssh "${SSH_OPTS[@]}" "$REMOTE" "rm -f $FIREBASE_STAGE" || true
    fail "Applying the Firebase credential failed mid-chain — staging file removed; the remote target may be in a half-applied state (container recreate via deploy workflow may be needed)."
  fi
  # re-assert owner/mode on the target inode (pre-existing file keeps its old
  # owner through the cat > write)
  ssh "${SSH_OPTS[@]}" "$REMOTE" \
    "chown $FIREBASE_UID:$FIREBASE_GID $FIREBASE_REMOTE && chmod 600 $FIREBASE_REMOTE"

  # Verify by checksum AND ownership/mode readback, not by exit code.
  # `|| REMOTE_MD5=""` keeps an ssh flake from aborting under set -e so the
  # retry loop can do its job.
  LOCAL_MD5=$(md5 -q "$FIREBASE_LOCAL" 2>/dev/null || md5sum "$FIREBASE_LOCAL" | awk '{print $1}')
  REMOTE_MD5=""
  for _ in 1 2 3; do
    REMOTE_MD5=$(ssh "${SSH_OPTS[@]}" "$REMOTE" "md5sum $FIREBASE_REMOTE" | awk '{print $1}') || REMOTE_MD5=""
    [[ -n "$REMOTE_MD5" ]] && break
    sleep 3
  done
  REMOTE_STAT=""
  REMOTE_STAT=$(ssh "${SSH_OPTS[@]}" "$REMOTE" "stat -c '%u:%g %a' $FIREBASE_REMOTE") || REMOTE_STAT=""
  if [[ "$LOCAL_MD5" == "$REMOTE_MD5" && "$REMOTE_STAT" == "$FIREBASE_UID:$FIREBASE_GID 600" ]]; then
    log "  ✅ firebase-service-account.json synced (md5 ${LOCAL_MD5:0:8}…, owner $FIREBASE_UID:$FIREBASE_GID, mode 600)"
  else
    fail "firebase-service-account.json verification FAILED: local=$LOCAL_MD5 remote=${REMOTE_MD5:-<empty>} stat='${REMOTE_STAT:-<empty>}' (expected md5 match + '$FIREBASE_UID:$FIREBASE_GID 600'). The remote credential may be in a half-applied state — a container recreate (deploy workflow) may be needed if the bind source was missing before."
  fi
else
  warn "No $FIREBASE_LOCAL locally — Firebase credential was NOT pushed."
  warn "Without it the console's push notifications fail silently (EISDIR/EACCES)."
fi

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
