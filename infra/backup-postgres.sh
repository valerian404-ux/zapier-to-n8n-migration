#!/usr/bin/env bash
# =============================================================================
# Production PostgreSQL Backup Script for Self-Hosted n8n
# =============================================================================
# Features:
#   - Streams pg_dump directly from the running Postgres container into gzip -9
#   - Verifies archive integrity with `gzip -t`
#   - Enforces 14-day local retention pruning (configurable via BACKUP_RETENTION_DAYS)
#   - Optional offsite sync to AWS S3 or Cloudflare R2 (via AWS CLI)
#   - Optional Slack alert on backup failure
#
# Recommended Cron Schedule (daily at 02:30 UTC):
#   30 2 * * * /opt/n8n/infra/backup-postgres.sh >> /var/log/n8n-backup.log 2>&1
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-${SCRIPT_DIR}/.env}"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"

if [[ -f "${ENV_FILE}" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
  set +a
fi

: "${POSTGRES_USER:?POSTGRES_USER must be set in .env or environment}"
: "${POSTGRES_DB:?POSTGRES_DB must be set in .env or environment}"

BACKUP_DIR="${BACKUP_DIR:-/var/backups/n8n-postgres}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
BACKUP_S3_BUCKET="${BACKUP_S3_BUCKET:-}"
BACKUP_S3_ENDPOINT="${BACKUP_S3_ENDPOINT:-}"
SLACK_ALERT_WEBHOOK_URL="${SLACK_ALERT_WEBHOOK_URL:-}"

TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
BACKUP_FILENAME="n8n_postgres_${TIMESTAMP}.sql.gz"
BACKUP_PATH="${BACKUP_DIR}/${BACKUP_FILENAME}"

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

notify_failure() {
  local exit_code=$?
  log "ERROR: Backup failed with exit code ${exit_code}."
  rm -f "${BACKUP_PATH}" 2>/dev/null || true

  if [[ -n "${SLACK_ALERT_WEBHOOK_URL}" ]] && command -v curl >/dev/null 2>&1; then
    local hostname_val
    hostname_val="$(hostname 2>/dev/null || echo 'n8n-vps')"
    curl -sS -X POST -H 'Content-type: application/json' \
      --data "{\"text\":\":rotating_light: *n8n Postgres Backup Failed* on \`${hostname_val}\` (exit code ${exit_code}). Check \`/var/log/n8n-backup.log\`.\"}" \
      "${SLACK_ALERT_WEBHOOK_URL}" >/dev/null || true
  fi

  exit "${exit_code}"
}

trap notify_failure ERR

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

log "Starting PostgreSQL backup for database '${POSTGRES_DB}'..."

docker compose -f "${COMPOSE_FILE}" exec -T postgres \
  pg_dump -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" --clean --if-exists --no-owner \
  | gzip -9 > "${BACKUP_PATH}"

chmod 600 "${BACKUP_PATH}"

# Verify non-empty file and valid gzip archive
if [[ ! -s "${BACKUP_PATH}" ]]; then
  log "ERROR: Backup file is empty: ${BACKUP_PATH}"
  exit 1
fi

gzip -t "${BACKUP_PATH}"
BACKUP_SIZE="$(du -h "${BACKUP_PATH}" | awk '{print $1}')"
log "Backup verified: ${BACKUP_PATH} (${BACKUP_SIZE})"

# Optional offsite sync to AWS S3 or Cloudflare R2
if [[ -n "${BACKUP_S3_BUCKET}" ]]; then
  if ! command -v aws >/dev/null 2>&1; then
    log "ERROR: BACKUP_S3_BUCKET is set, but 'aws' CLI is not installed."
    exit 1
  fi

  S3_DEST="s3://${BACKUP_S3_BUCKET%/}/${BACKUP_FILENAME}"
  log "Syncing backup to offsite object storage: ${S3_DEST}"

  AWS_ARGS=(s3 cp "${BACKUP_PATH}" "${S3_DEST}" --only-show-errors)
  if [[ -n "${BACKUP_S3_ENDPOINT}" ]]; then
    AWS_ARGS+=(--endpoint-url "${BACKUP_S3_ENDPOINT}")
  fi

  aws "${AWS_ARGS[@]}"
  log "Offsite sync complete."
fi

# Prune local backups older than retention window
log "Pruning local backups older than ${BACKUP_RETENTION_DAYS} days..."
PRUNED_COUNT="$(find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'n8n_postgres_*.sql.gz' -mtime "+${BACKUP_RETENTION_DAYS}" -print -delete | wc -l | tr -d ' ')"
log "Pruned ${PRUNED_COUNT} expired backup(s). Backup job finished cleanly."
