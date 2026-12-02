#!/usr/bin/env bash
# =============================================================
# sync-env.sh — Sync env files between local deploy/envs/ and GCE /opt/itrade/
# =============================================================
#
# Usage:
#   bash deploy/sync-env.sh           # push: local  →  GCE (default)
#   bash deploy/sync-env.sh --push    # push: local  →  GCE
#   bash deploy/sync-env.sh --pull    # pull: GCE    →  local (backs up local first)
#
# Typical workflows:
#   1) Pull production config to local for inspection/dev:
#        bash deploy/sync-env.sh --pull
#      (existing local .env.* files are backed up to deploy/envs/backup-<timestamp>/)
#
#   2) Edit env files locally in deploy/envs/, then push to GCE:
#        bash deploy/sync-env.sh
#      (then restart services on GCE — see the tail of the script output)
#
# Besides .env.* files, this script ALSO syncs the Firebase service account
# (deploy/envs/firebase-service-account.json → /opt/itrade/), which the
# console bind-mounts as /secrets/firebase-service-account.json for FCM push.
# The remote copy is chowned to 1001:65533 (container user `appuser`) —
# any other owner+600 combination is unreadable by the container and every
# order push fails SILENTLY (incident 2026-12-02 on SHS: a missing file let
# Docker auto-create an empty DIRECTORY at the bind source → EISDIR).
#
# GCE connection is read from .env.gce in the project root:
#   # Option A — gcloud (recommended, no key management needed):
#   GCE_INSTANCE=<instance-name>
#   GCE_ZONE=<zone>
#   GCE_USER=<ssh-username>
#
#   # Option B — plain scp:
#   GCE_HOST=<external-ip-or-hostname>
#   GCE_USER=<ssh-username>
#   GCE_KEY=<path-to-private-key>   (optional, default: ~/.ssh/id_ed25519_gce_deploy)
# =============================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LOCAL_ENV_DIR="$SCRIPT_DIR/envs"
REMOTE_ENV_DIR="/opt/itrade"
ENV_GCE_FILE="$PROJECT_ROOT/.env.gce"

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
log()  { echo -e "${GREEN}[sync-env]${NC} $*"; }
warn() { echo -e "${YELLOW}[sync-env]${NC} $*"; }
fail() { echo -e "${RED}[sync-env]${NC} $*"; exit 1; }

# ── Parse mode (push | pull) ──────────────────────────────────
MODE="push"
case "${1:-}" in
  ""|--push)      MODE="push" ;;
  --pull)         MODE="pull" ;;
  -h|--help)
    sed -n '2,38p' "${BASH_SOURCE[0]}"
    exit 0
    ;;
  *) fail "Unknown argument: $1  (expected --push or --pull, see --help)" ;;
esac

# ── Load GCE connection info ──────────────────────────────────
if [[ ! -f "$ENV_GCE_FILE" ]]; then
  fail ".env.gce not found at $ENV_GCE_FILE

Create it with:
  cat > $ENV_GCE_FILE << 'EOF'
# Option A — gcloud (recommended, no key management needed):
GCE_INSTANCE=<instance-name>          # e.g. instance-20260316-094522
GCE_ZONE=<zone>                       # e.g. us-central1-a
GCE_USER=<your-gce-username>          # e.g. xiaoweihsueh

# Option B — plain scp (only if gcloud is unavailable):
# GCE_HOST=<external-ip>
# GCE_KEY=~/.ssh/your-private-key
EOF"
fi

# shellcheck source=/dev/null
source "$ENV_GCE_FILE"

GCE_INSTANCE="${GCE_INSTANCE:-}"
GCE_ZONE="${GCE_ZONE:-}"
GCE_HOST="${GCE_HOST:-}"
GCE_USER="${GCE_USER:-}"
GCE_KEY="${GCE_KEY:-}"

[[ -z "$GCE_USER" ]] && fail "GCE_USER is not set in $ENV_GCE_FILE"

# ── Choose transfer mode ──────────────────────────────────────
# Prefer gcloud when GCE_INSTANCE is set, but verify it actually works —
# a broken gcloud (e.g. Python incompatibility) should fall back to plain scp.
USE_GCLOUD=false
_gcloud_usable() {
  command -v gcloud &>/dev/null || return 1
  # Probe the exact subcommand we will call — `gcloud --version` and even
  # `gcloud compute zones list` can succeed while `gcloud compute ssh/scp`
  # crash on broken installs (e.g. Python incompatibility).
  gcloud compute ssh --help &>/dev/null || return 1
  return 0
}

if [[ -n "$GCE_INSTANCE" ]]; then
  # Try to locate gcloud if not in PATH
  if ! command -v gcloud &>/dev/null; then
    for candidate in \
      "$HOME/google-cloud-sdk/bin/gcloud" \
      "/usr/local/google-cloud-sdk/bin/gcloud" \
      "/opt/homebrew/bin/gcloud"; do
      if [[ -x "$candidate" ]]; then
        export PATH="$(dirname "$candidate"):$PATH"
        log "Found gcloud at $candidate"
        break
      fi
    done
  fi

  if _gcloud_usable; then
    USE_GCLOUD=true
  elif [[ -n "$GCE_HOST" ]]; then
    warn "gcloud is broken/unusable — falling back to scp via GCE_HOST=$GCE_HOST"
    USE_GCLOUD=false
  else
    fail "GCE_INSTANCE is set but 'gcloud' was not found or is broken.
  Install/repair gcloud: https://cloud.google.com/sdk/docs/install
  Or use scp mode: set GCE_HOST=<external-ip> (and optionally GCE_KEY) in $ENV_GCE_FILE."
  fi
elif [[ -n "$GCE_HOST" ]]; then
  USE_GCLOUD=false
else
  fail "Nothing is configured in $ENV_GCE_FILE.
  Set GCE_INSTANCE + GCE_ZONE + GCE_USER (gcloud mode, recommended)
  or GCE_HOST + GCE_USER (scp mode)."
fi

# ── Build scp options (plain mode only) ──────────────────────
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o BatchMode=yes)
if [[ -n "$GCE_KEY" ]]; then
  [[ -f "$GCE_KEY" ]] || fail "GCE_KEY file not found: $GCE_KEY"
  SSH_OPTS+=(-i "$GCE_KEY")
fi

# gcloud common flags (zone + optional IAP tunnel)
ZONE_FLAG=()
[[ -n "$GCE_ZONE" ]] && ZONE_FLAG=(--zone "$GCE_ZONE")

detect_iap_flag() {
  IAP_FLAG=()
  if ! timeout 5 bash -c "echo >/dev/tcp/${GCE_HOST:-127.0.0.1}/22" 2>/dev/null; then
    log "Direct SSH unreachable — using IAP tunnel"
    IAP_FLAG=(--tunnel-through-iap)
  fi
}

# ── Firebase service account (bind-mounted by console/web compose services) ──
FIREBASE_LOCAL="$LOCAL_ENV_DIR/firebase-service-account.json"
FIREBASE_REMOTE="$REMOTE_ENV_DIR/firebase-service-account.json"
FIREBASE_UID=1001   # appuser inside the console container
FIREBASE_GID=65533  # nogroup
FIREBASE_TMP="/tmp/firebase-service-account-$$.json"  # remote staging path

# Validate a service-account JSON (guards both the push source and the pull
# result — a truncated/garbage file must never replace a working credential).
_firebase_valid() {
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if (d.get("type")=="service_account" and d.get("private_key") and d.get("project_id")) else 1)' "$1" 2>/dev/null
}

# Run a remote command over whichever transport is active.
_remote_sh() {
  if [[ "$USE_GCLOUD" == true ]]; then
    detect_iap_flag
    local key_args=()
    [[ -n "$GCE_KEY" ]] && key_args=(--ssh-key-file="$GCE_KEY")
    gcloud compute ssh "$GCE_INSTANCE" "${ZONE_FLAG[@]}" "${IAP_FLAG[@]}" \
      "${key_args[@]}" --ssh-flag="-o ConnectTimeout=20" \
      --command="$1"
  else
    ssh "${SSH_OPTS[@]}" "$GCE_USER@$GCE_HOST" "$1"
  fi
}

# =====================================================================
# PULL MODE: GCE → local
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
  if [[ "$USE_GCLOUD" == true ]]; then
    detect_iap_flag
    REMOTE_LIST=$(gcloud compute ssh "$GCE_INSTANCE" "${ZONE_FLAG[@]}" "${IAP_FLAG[@]}" \
      --command="cd $REMOTE_ENV_DIR && ls -1 .env.* 2>/dev/null || true")
  else
    REMOTE_LIST=$(ssh "${SSH_OPTS[@]}" "$GCE_USER@$GCE_HOST" \
      "cd $REMOTE_ENV_DIR && ls -1 .env.* 2>/dev/null || true")
  fi

  [[ -z "${REMOTE_LIST// /}" ]] && fail "No .env.* files found on remote $REMOTE_ENV_DIR"

  log "Pulling env files from GCE → $LOCAL_ENV_DIR/"
  echo ""

  while IFS= read -r filename; do
    [[ -z "$filename" ]] && continue
    if [[ "$USE_GCLOUD" == true ]]; then
      gcloud compute scp \
        "${GCE_INSTANCE}:${REMOTE_ENV_DIR}/${filename}" \
        "$LOCAL_ENV_DIR/${filename}" \
        --ssh-key-expire-after=1d \
        "${ZONE_FLAG[@]}" "${IAP_FLAG[@]}"
    else
      scp "${SSH_OPTS[@]}" \
        "$GCE_USER@$GCE_HOST:${REMOTE_ENV_DIR}/${filename}" \
        "$LOCAL_ENV_DIR/${filename}"
    fi
    chmod 600 "$LOCAL_ENV_DIR/${filename}" 2>/dev/null || true
    log "  ⬇️   $filename"
  done <<< "$REMOTE_LIST"

  # Pull the Firebase service account too (if present on the remote).
  # Pulls to a TEMP file, validates, then moves — a truncated transfer must
  # never clobber a good local credential. A Docker auto-created empty
  # DIRECTORY at the remote path (incident 2026-12-02) is detected and
  # reported without failing the rest of the pull.
  # GCE-specific: the remote credential is 600 owned by uid 1001 — the ssh
  # user cannot read it directly, so copy it to a /tmp staging file owned
  # by the ssh user first, scp THAT, then remove the staging file.
  FIREBASE_PULL_TMP="$LOCAL_ENV_DIR/.firebase-service-account.pull.tmp"
  FIREBASE_PULL_STAGE="/tmp/firebase-sa-pull-$$.json"
  rm -f "$FIREBASE_PULL_TMP"
  touch "$FIREBASE_PULL_TMP" && chmod 600 "$FIREBASE_PULL_TMP"  # scp keeps existing perms — no world-readable window
  SA_EXISTS=false
  if _remote_sh "test -f $FIREBASE_REMOTE"; then SA_EXISTS=true; fi
  if [[ "$SA_EXISTS" == true ]]; then
    if _remote_sh "(sudo -n cp $FIREBASE_REMOTE $FIREBASE_PULL_STAGE 2>/dev/null || sudo cp $FIREBASE_REMOTE $FIREBASE_PULL_STAGE) && (sudo -n chown $GCE_USER $FIREBASE_PULL_STAGE 2>/dev/null || sudo chown $GCE_USER $FIREBASE_PULL_STAGE) && chmod 600 $FIREBASE_PULL_STAGE"; then
      PULL_OK=false
      if [[ "$USE_GCLOUD" == true ]]; then
        detect_iap_flag
        gcloud compute scp \
          "${GCE_INSTANCE}:${FIREBASE_PULL_STAGE}" \
          "$FIREBASE_PULL_TMP" \
          --ssh-key-expire-after=1d \
          "${ZONE_FLAG[@]}" "${IAP_FLAG[@]}" && PULL_OK=true
      else
        scp "${SSH_OPTS[@]}" "${GCE_USER}@${GCE_HOST}:${FIREBASE_PULL_STAGE}" "$FIREBASE_PULL_TMP" && PULL_OK=true
      fi
      _remote_sh "rm -f $FIREBASE_PULL_STAGE" || true
      if [[ "$PULL_OK" != true ]]; then
        rm -f "$FIREBASE_PULL_TMP"
        warn "scp of the Firebase credential failed (network flake?) — local credential LEFT UNCHANGED."
      elif _firebase_valid "$FIREBASE_PULL_TMP"; then
        mv "$FIREBASE_PULL_TMP" "$FIREBASE_LOCAL"
        chmod 600 "$FIREBASE_LOCAL" 2>/dev/null || true
        log "  ⬇️   firebase-service-account.json"
      else
        rm -f "$FIREBASE_PULL_TMP"
        warn "Remote $FIREBASE_REMOTE is not a valid service-account JSON —"
        warn "local credential LEFT UNCHANGED (a backup was made if it existed)."
      fi
    else
      warn "Could not stage $FIREBASE_REMOTE for pull (sudo cp failed) — credential NOT pulled."
      _remote_sh "(sudo -n rm -f $FIREBASE_PULL_STAGE 2>/dev/null || sudo rm -f $FIREBASE_PULL_STAGE)" || true
    fi
  elif _remote_sh "test -d $FIREBASE_REMOTE"; then
    warn "Remote $FIREBASE_REMOTE is a DIRECTORY (Docker auto-created bind source —"
    warn "incident 2026-12-02). It was NOT pulled; fix by pushing a real credential:"
    warn "  bash deploy/sync-env.sh --push"
  else
    warn "No $FIREBASE_REMOTE on remote — console push notifications would be"
    warn "silently dead there. Push one with: bash deploy/sync-env.sh --push"
  fi

  echo ""
  log "Pull complete. Local envs are in $LOCAL_ENV_DIR/"
  [[ -d "$BACKUP_DIR" ]] && echo "  Previous local files backed up to: $BACKUP_DIR"
  echo ""
  exit 0
fi

# =====================================================================
# PUSH MODE: local → GCE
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
TMP_DIR="/tmp/itrade-envs-$$"   # unique tmp dir on GCE

if [[ "$USE_GCLOUD" == true ]]; then
  log "Syncing ${#ENV_FILES[@]} env file(s) via gcloud → $GCE_INSTANCE:$REMOTE_ENV_DIR/"
else
  log "Syncing ${#ENV_FILES[@]} env file(s) via scp → $GCE_USER@$GCE_HOST:$REMOTE_ENV_DIR/"
fi
echo ""

# ── Step 1: Create tar archive and upload in single operation ──
TAR_FILE="/tmp/itrade-envs-$$.tar.gz"
log "Creating archive..."

# Create list of files to include (only existing files)
ENV_BASENAMES=()
for f in "${ENV_FILES[@]}"; do
  ENV_BASENAMES+=("$(basename "$f")")
done

# Create tar without macOS extended attributes to avoid warnings
tar --no-xattrs -czf "$TAR_FILE" -C "$LOCAL_ENV_DIR" "${ENV_BASENAMES[@]}" 2>/dev/null || \
tar -czf "$TAR_FILE" -C "$LOCAL_ENV_DIR" "${ENV_BASENAMES[@]}"

if [[ "$USE_GCLOUD" == true ]]; then
  detect_iap_flag

  # Single file upload - much faster than multiple files
  gcloud compute scp "$TAR_FILE" \
    "${GCE_INSTANCE}:${TMP_DIR}.tar.gz" \
    --ssh-key-expire-after=1d \
    "${ZONE_FLAG[@]}" "${IAP_FLAG[@]}"

  # Extract on remote
  gcloud compute ssh "$GCE_INSTANCE" "${ZONE_FLAG[@]}" "${IAP_FLAG[@]}" \
    --command="mkdir -p $TMP_DIR && tar -xzf ${TMP_DIR}.tar.gz -C $TMP_DIR && rm ${TMP_DIR}.tar.gz"
else
  ssh "${SSH_OPTS[@]}" "$GCE_USER@$GCE_HOST" "mkdir -p $TMP_DIR"
  scp "${SSH_OPTS[@]}" "$TAR_FILE" "$GCE_USER@$GCE_HOST:${TMP_DIR}.tar.gz"
  ssh "${SSH_OPTS[@]}" "$GCE_USER@$GCE_HOST" "tar -xzf ${TMP_DIR}.tar.gz -C $TMP_DIR && rm ${TMP_DIR}.tar.gz"
fi

# Clean up local tar file
rm -f "$TAR_FILE"

for local_file in "${ENV_FILES[@]}"; do
  filename="$(basename "$local_file")"
  log "  ⬆️   $filename → $TMP_DIR/"
done

# ── Step 3: Move files to final destination with correct ownership ──
MOVE_CMD=" (sudo -n mkdir -p $REMOTE_ENV_DIR 2>/dev/null || mkdir -p $REMOTE_ENV_DIR) && (sudo -n mv $TMP_DIR/.env.* $REMOTE_ENV_DIR/ 2>/dev/null || mv $TMP_DIR/.env.* $REMOTE_ENV_DIR/) && (sudo -n chown $GCE_USER:$GCE_USER $REMOTE_ENV_DIR/.env.* 2>/dev/null || true) && (sudo -n chmod 600 $REMOTE_ENV_DIR/.env.* 2>/dev/null || chmod 600 $REMOTE_ENV_DIR/.env.*) && rm -rf $TMP_DIR"

if [[ "$USE_GCLOUD" == true ]]; then
  gcloud compute ssh "$GCE_INSTANCE" "${ZONE_FLAG[@]}" "${IAP_FLAG[@]}" --command="$MOVE_CMD"
else
  ssh "${SSH_OPTS[@]}" "$GCE_USER@$GCE_HOST" "$MOVE_CMD"
fi

# ── Step 3: Sync the Firebase service account ──────────────────
# The console bind-mounts this file into the container as
# /secrets/firebase-service-account.json (read by `appuser`, uid 1001).
# Push handles the historical failure modes:
#   a) remote path missing → created by the upload
#   b) remote path is an empty DIRECTORY (Docker auto-created it on the very
#      first `up` when the file was absent — incident 2026-12-02) → rmdir
#      first, then upload. A NON-empty directory aborts loudly (never
#      rm -rf a non-empty path at the bind source).
# The write is STAGED (chown/chmod on the staging file first) then written
# into place, so the final path never holds a wrong-owner file even if a
# later step fails. GCE-specific: the ssh user is NOT root, so owner/mode
# fixes go through the same sudo-fallback chain the .env.* files use.
# NOTE on live containers: this deploy writes NEW content onto the target
# inode (cp/cat overwrite, not mv-rename), so a running container's bind
# mount keeps pointing at the fresh file; but firebase-admin reads the
# credential at process start — apply a content change with a container
# recreate (deploy workflow), not just a restart of this script.
if [[ -f "$FIREBASE_LOCAL" ]]; then
  # Refuse to clobber a good remote credential with an invalid local file
  command -v python3 >/dev/null 2>&1 || fail "python3 not found — required to validate the Firebase credential before pushing."
  if ! _firebase_valid "$FIREBASE_LOCAL"; then
    fail "Local $FIREBASE_LOCAL is not a valid service-account JSON (needs type=service_account, private_key, project_id) — aborting push of the credential."
  fi
  log "Syncing firebase-service-account.json → $GCE_USER@$GCE_HOST:$FIREBASE_REMOTE"

  # b) clear a stale Docker-created EMPTY directory at the bind source
  if _remote_sh "test -d $FIREBASE_REMOTE"; then
    if ! _remote_sh "test -f $FIREBASE_REMOTE"; then
      if _remote_sh "(sudo -n rmdir $FIREBASE_REMOTE 2>/dev/null || rmdir $FIREBASE_REMOTE)"; then
        warn "Removed stale empty directory at $FIREBASE_REMOTE (Docker auto-created bind source — incident 2026-12-02 shape)."
      else
        fail "$FIREBASE_REMOTE is a NON-empty directory — refusing to delete it. Inspect it manually before re-pushing."
      fi
    fi
  fi

  # Back up the existing remote credential before overwriting it
  if _remote_sh "test -f $FIREBASE_REMOTE"; then
    if _remote_sh "(sudo -n cp -p $FIREBASE_REMOTE ${FIREBASE_REMOTE}.bak 2>/dev/null || cp -p $FIREBASE_REMOTE ${FIREBASE_REMOTE}.bak)"; then
      log "  Remote backup: ${FIREBASE_REMOTE}.bak"
    else
      warn "Could not create ${FIREBASE_REMOTE}.bak (permission?) — overwriting WITHOUT a remote backup."
    fi
  fi

  # Upload to /tmp staging, then in ONE remote command: fix owner/mode on the
  # staging file, write its content onto the target inode, clean up, and
  # re-assert owner/mode on the target (a pre-existing file keeps its old
  # owner through the content write). ALL steps that read/delete the
  # 1001:600 staging file or read the 600 target MUST go through sudo —
  # the ssh user is neither root nor uid 1001.
  if [[ "$USE_GCLOUD" == true ]]; then
    detect_iap_flag
    gcloud compute scp "$FIREBASE_LOCAL" \
      "${GCE_INSTANCE}:${FIREBASE_TMP}" \
      --ssh-key-expire-after=1d \
      "${ZONE_FLAG[@]}" "${IAP_FLAG[@]}"
  else
    scp "${SSH_OPTS[@]}" "$FIREBASE_LOCAL" "$GCE_USER@$GCE_HOST:$FIREBASE_TMP"
  fi
  FIREBASE_APPLY_CMD="(sudo -n chown $FIREBASE_UID:$FIREBASE_GID $FIREBASE_TMP 2>/dev/null || sudo chown $FIREBASE_UID:$FIREBASE_GID $FIREBASE_TMP) && (sudo -n chmod 600 $FIREBASE_TMP 2>/dev/null || sudo chmod 600 $FIREBASE_TMP) && (sudo -n sh -c 'cat $FIREBASE_TMP > $FIREBASE_REMOTE' 2>/dev/null || sudo sh -c 'cat $FIREBASE_TMP > $FIREBASE_REMOTE') && (sudo -n rm -f $FIREBASE_TMP 2>/dev/null || sudo rm -f $FIREBASE_TMP) && (sudo -n chown $FIREBASE_UID:$FIREBASE_GID $FIREBASE_REMOTE 2>/dev/null || sudo chown $FIREBASE_UID:$FIREBASE_GID $FIREBASE_REMOTE) && (sudo -n chmod 600 $FIREBASE_REMOTE 2>/dev/null || sudo chmod 600 $FIREBASE_REMOTE)"
  if ! _remote_sh "$FIREBASE_APPLY_CMD"; then
    _remote_sh "(sudo -n rm -f $FIREBASE_TMP 2>/dev/null || sudo rm -f $FIREBASE_TMP)" || true
    fail "Applying the Firebase credential failed mid-chain — staging file removed; the remote target may be in a half-applied state (container recreate via deploy workflow may be needed)."
  fi

  # Verify by checksum AND ownership/mode readback, not by exit code.
  # `|| REMOTE_MD5=""` keeps an ssh flake from aborting under set -e so the
  # retry loop can do its job. Reads go through sudo: the target is 600 and
  # owned by uid 1001 — unreadable by the ssh user.
  LOCAL_MD5=$(md5 -q "$FIREBASE_LOCAL" 2>/dev/null || md5sum "$FIREBASE_LOCAL" | awk '{print $1}')
  REMOTE_MD5=""
  for _ in 1 2 3; do
    REMOTE_MD5=$(_remote_sh "(sudo -n md5sum $FIREBASE_REMOTE 2>/dev/null || sudo md5sum $FIREBASE_REMOTE)" | awk '{print $1}') || REMOTE_MD5=""
    [[ -n "$REMOTE_MD5" ]] && break
    sleep 3
  done
  REMOTE_STAT=""
  REMOTE_STAT=$(_remote_sh "(sudo -n stat -c '%u:%g %a' $FIREBASE_REMOTE 2>/dev/null || sudo stat -c '%u:%g %a' $FIREBASE_REMOTE)") || REMOTE_STAT=""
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
if [[ "$USE_GCLOUD" == true ]]; then
  echo "  Remote location : $GCE_INSTANCE:$REMOTE_ENV_DIR/"
else
  echo "  Remote location : $GCE_USER@$GCE_HOST:$REMOTE_ENV_DIR/"
fi
echo ""
echo "  To apply changes, restart affected services on GCE:"
echo "    ssh $GCE_USER@$GCE_HOST"
echo "    cd /opt/itrade/app"
echo "    docker compose -f docker-compose.prod.yml up -d --force-recreate console web"
echo ""
