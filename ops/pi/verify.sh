#!/usr/bin/env bash
# Read-only Pi verification. Only an explicit --live invocation runs a
# bounded provider/upsert smoke; the default never starts a collector.
set -euo pipefail

readonly APP_ROOT=/opt/edicius-hq
readonly RELEASES_ROOT="$APP_ROOT/releases"
readonly CURRENT_LINK="$APP_ROOT/current"
readonly STATE_ROOT=/var/lib/edicius-hq
readonly BROWSER_ROOT=/var/cache/edicius-hq/playwright
readonly ENV_FILE=/etc/edicius-hq/collectors.env
readonly SERVICE_USER=edicius-collector
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly RELEASE_DIR="$(cd -- "$SCRIPT_DIR/../.." && pwd -P)"
readonly PYTHON="$CURRENT_LINK/services/api/.venv/bin/python"
readonly LIVE="${1:-}"
readonly LIVE_COLLECTOR="${2:-sentiment}"
readonly REQUIRED_ENV_NAMES=(EDICIUS_OWNER_ID AIRFARE_DATA_BACKEND AIRFARE_SYNC_ENABLED COLLECTOR_DATA_BACKEND AIRFARE_SYNC_BACKEND)

fail() {
  printf '%s\n' "edicius Pi verify: $1" >&2
  exit 1
}

sanitize() {
  sed -E 's/(sb_secret|eyJ)[[:alnum:]_.-]+/[redacted]/g; s#https://[^[:space:]]+#https://[redacted]#g'
}

run_as_service() {
  systemd-run --quiet --wait --pipe --collect \
    --uid="$SERVICE_USER" --gid="$SERVICE_USER" \
    --property="EnvironmentFile=$ENV_FILE" \
    --property="Environment=HOME=$STATE_ROOT" \
    --property="Environment=LOCAL_DATA_DIR=$STATE_ROOT" \
    --property="Environment=X_SCRAPER_PROFILE=$STATE_ROOT/x-profile" \
    --property="Environment=PLAYWRIGHT_BROWSERS_PATH=$BROWSER_ROOT" \
    --property="WorkingDirectory=$CURRENT_LINK" \
    -- "$@"
}

validate_active_release() {
  [[ -L "$CURRENT_LINK" ]] || fail "active release symlink is required"
  local active commit expected
  active="$(readlink -f -- "$CURRENT_LINK")" || fail "cannot resolve active release"
  [[ -d "$active/.git" || -f "$active/.git" ]] || fail "active release is not a Git checkout"
  commit="$(git -C "$active" rev-parse HEAD)" || fail "cannot resolve active commit"
  [[ -z "$(git -C "$active" status --porcelain --untracked-files=all)" ]] || fail "release checkout is not clean"
  expected="$RELEASES_ROOT/$commit"
  [[ "$active" == "$expected" ]] || fail "active release directory does not match its exact commit"
  [[ "$RELEASE_DIR" == "$active" ]] || fail "verify script is not running from the active release"
  [[ -x "$PYTHON" ]] || fail "active release Python virtualenv is missing"
  printf '%s\n' "active commit: ${commit:0:12}"
}

validate_env() {
  [[ -f "$ENV_FILE" && ! -L "$ENV_FILE" ]] || fail "collector environment file must be a regular file"
  [[ "$(stat -c '%u' -- "$ENV_FILE")" == 0 ]] || fail "collector environment file must be owned by root"
  [[ "$(stat -c '%a' -- "$ENV_FILE")" == 600 ]] || fail "collector environment file must have mode 0600"
  local -A required=([SUPABASE_URL]=1 [SUPABASE_SECRET_KEY]=1 [EDICIUS_OWNER_ID]=1 [COLLECTOR_SUPABASE_TIMEOUT_SECONDS]=1 [AIRFARE_DATA_BACKEND]=1 [AIRFARE_SYNC_ENABLED]=1 [COLLECTOR_DATA_BACKEND]=1 [AIRFARE_SYNC_BACKEND]=1)
  local line name value backend= airfare_sync_backend= sync_enabled=false database_url_present=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ "$line" == *=* ]] || fail "collector environment file has an invalid variable declaration"
    name="${line%%=*}"
    value="${line#*=}"
    [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ && ( "${required[$name]-}" == 1 || "$name" == DATABASE_URL || "$name" == COLLECTOR_DATA_BACKEND || "$name" == AIRFARE_SYNC_BACKEND ) ]] || fail "collector environment file has an unexpected variable name"
    [[ "${required[$name]-}" != 0 ]] || fail "collector environment file repeats a variable"
    [[ -n "$value" ]] || fail "collector environment file has an empty required value"
    required["$name"]=0
    [[ "$name" != DATABASE_URL ]] || database_url_present=1
    [[ "$name" != COLLECTOR_DATA_BACKEND ]] || backend="$value"
    [[ "$name" != AIRFARE_SYNC_BACKEND ]] || airfare_sync_backend="$value"
    [[ "$name" != AIRFARE_SYNC_ENABLED ]] || sync_enabled="$value"
  done < "$ENV_FILE"
  for name in "${REQUIRED_ENV_NAMES[@]}"; do
    [[ "${required[$name]}" == 0 ]] || fail "collector environment file is missing a required variable"
  done
  [[ "$backend" == supabase || "$backend" == neon ]] || fail "collector backend must be supabase or neon"
  [[ "$backend" != neon || "$database_url_present" == 1 ]] || fail "Neon collectors require DATABASE_URL"
  [[ "$airfare_sync_backend" == supabase || "$airfare_sync_backend" == neon ]] || fail "Airfare sync backend must be supabase or neon"
  [[ "$airfare_sync_backend" != neon || "$database_url_present" == 1 ]] || fail "Neon Airfare sync requires DATABASE_URL"
  if [[ "$backend" == supabase || ( "$airfare_sync_backend" == supabase && "$sync_enabled" =~ ^(1|true|yes|on)$ ) ]]; then
    [[ "${required[SUPABASE_URL]}" == 0 && "${required[SUPABASE_SECRET_KEY]}" == 0 && "${required[COLLECTOR_SUPABASE_TIMEOUT_SECONDS]}" == 0 ]] \
      || fail "Supabase backend requires SUPABASE_URL, SUPABASE_SECRET_KEY, and COLLECTOR_SUPABASE_TIMEOUT_SECONDS"
  fi
}

load_env() {
  local line name value
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    name="${line%%=*}"
    value="${line#*=}"
    export "$name=$value"
  done < "$ENV_FILE"
}

validate_local_safety() {
  [[ -d "$STATE_ROOT/x-profile" ]] || fail "X profile directory is missing"
  local cookie_file
  cookie_file="$(find "$STATE_ROOT/x-profile" -type f -name Cookies -size +0c -print -quit)"
  [[ -n "$cookie_file" ]] || fail "X profile has no Chromium cookie database"
  systemd-analyze verify "$SCRIPT_DIR/systemd/edicius-airfare.service" "$SCRIPT_DIR/systemd/edicius-airfare.timer" "$SCRIPT_DIR/systemd/edicius-airfare-requests.service" "$SCRIPT_DIR/systemd/edicius-airfare-sync.service" "$SCRIPT_DIR/systemd/edicius-airfare-sync.timer" "$SCRIPT_DIR/systemd/edicius-airfare-retention.service" "$SCRIPT_DIR/systemd/edicius-airfare-retention.timer" "$SCRIPT_DIR/systemd/edicius-retention.service" "$SCRIPT_DIR/systemd/edicius-retention.timer" "$SCRIPT_DIR/systemd/edicius-sentiment.service" "$SCRIPT_DIR/systemd/edicius-sentiment.timer" "$SCRIPT_DIR/systemd/edicius-tweets.service" "$SCRIPT_DIR/systemd/edicius-market.service" "$SCRIPT_DIR/systemd/edicius-fx.service" "$SCRIPT_DIR/systemd/edicius-fx.timer" "$SCRIPT_DIR/systemd/edicius-seace-scheduled.service" "$SCRIPT_DIR/systemd/edicius-seace-scheduled.timer" "$SCRIPT_DIR/systemd/edicius-seace-notices.service" "$SCRIPT_DIR/systemd/edicius-seace-notices.timer" "$SCRIPT_DIR/systemd/edicius-seace-requests.service" "$SCRIPT_DIR/systemd/edicius-seace-requests.timer"
}

run_airfare_dry_run() {
  run_as_service "$PYTHON" "$CURRENT_LINK/ops/pi/airfare_pilot.py" --check-state
  # The local rollback cache makes this a true dry run: no provider or remote
  # data-plane request is made by a command whose purpose is only inspection.
  run_as_service "$PYTHON" "$CURRENT_LINK/scripts/fares-collect.py" --watch-source local --dry-run 2>&1 | sanitize
}

run_sentiment_test() {
  set +e
  run_as_service "$PYTHON" "$CURRENT_LINK/scripts/sentiment-collect.py" 2>&1 | sanitize
  local status=${PIPESTATUS[0]}
  set -e
  [[ "$status" -eq 0 ]] || fail "sentiment live test failed"
}

run_fx_test() {
  set +e
  run_as_service "$PYTHON" "$CURRENT_LINK/scripts/fx-collect.py" 2>&1 | sanitize
  local status=${PIPESTATUS[0]}
  set -e
  [[ "$status" -eq 0 ]] || fail "fx live test failed"
}

validate_target_unit_disabled() {
  local unit
  case "$LIVE_COLLECTOR" in
    sentiment) unit=edicius-sentiment.timer ;;
    x-posts) unit=edicius-tweets.service ;;
    market) unit=edicius-market.service ;;
    fx) unit=edicius-fx.timer ;;
    *) fail "unknown live collector" ;;
  esac
  [[ "$(systemctl is-enabled "$unit" 2>/dev/null || true)" == disabled ]] || fail "$unit must remain disabled during one-shot verification"
  ! systemctl is-active --quiet "$unit" || fail "$unit must remain inactive during one-shot verification"
}

run_collector_smoke() {
  local cutoff
  cutoff="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  set +e
  run_as_service "$PYTHON" "$CURRENT_LINK/ops/pi/smoke-collector.py" "$LIVE_COLLECTOR" --cutoff "$cutoff" 2>&1 | sanitize
  local status=${PIPESTATUS[0]}
  set -e
  [[ "$status" -eq 0 ]] || fail "$LIVE_COLLECTOR live smoke failed"
}

run_market_document_discovery() {
  set +e
  run_as_service "$PYTHON" -c 'import sys; sys.path.insert(0, "services/api"); from app.services.collector_cloud import configured_collector_cloud; from app.services.market_worker import desired_symbols; cloud = configured_collector_cloud(); docs = cloud.documents(("watchlist", "portfolio", "alert-rules")); cloud.close(); print(f"market documents: {len(docs)}; symbols: {len(desired_symbols(docs))}")' 2>&1 | sanitize
  local status=${PIPESTATUS[0]}
  set -e
  [[ "$status" -eq 0 ]] || fail "market document discovery failed"
}

[[ $# -le 2 && ( -z "$LIVE" || "$LIVE" == --live ) ]] || fail "usage: verify.sh [--live [sentiment|x-posts|market|fx]]"
[[ "$LIVE_COLLECTOR" == sentiment || "$LIVE_COLLECTOR" == x-posts || "$LIVE_COLLECTOR" == market || "$LIVE_COLLECTOR" == fx ]] || fail "unknown live collector"
validate_active_release
validate_env
load_env
export LOCAL_DATA_DIR="$STATE_ROOT"
cd -- "$CURRENT_LINK"
validate_local_safety
run_airfare_dry_run
run_market_document_discovery
run_as_service "$PYTHON" "$CURRENT_LINK/scripts/prune-operational-history.py" 2>&1 | sanitize
if [[ "$LIVE" == --live ]]; then
  validate_target_unit_disabled
  if [[ "$LIVE_COLLECTOR" == sentiment ]]; then
    run_sentiment_test
  elif [[ "$LIVE_COLLECTOR" == fx ]]; then
    run_fx_test
  else
    run_collector_smoke
  fi
else
  printf '%s\n' 'live collector test skipped (rerun with --live to run one)'
fi
printf '%s\n' 'verification completed without enabling or starting systemd units.'
