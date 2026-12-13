#!/usr/bin/env bash
# single-box-idle-stop.sh — Stop the single box when nobody is in a call.
#
# Run every 5 minutes by wavis-idle-stop.timer. "In a call" means at least one
# established LiveKit signaling connection on :7880: every participant (and
# every screen-share viewer) keeps one open through CloudFront for the whole
# session. Idle apps sitting in the tray only hold the backend socket on :3000,
# which deliberately does not count.
#
# After BOX_IDLE_STOP_MINUTES without one (0 disables), it backs up Postgres
# to S3 and stops the instance. The wake link starts it again.

set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONF_DIR="/etc/wavis"
STATE="/run/wavis-last-busy" # tmpfs: resets at boot, so a fresh boot gets a full window

env_value() { grep -m1 "^$1=" "${CONF_DIR}/box.env" | cut -d= -f2-; }

IDLE_MINUTES=$(env_value BOX_IDLE_STOP_MINUTES)
if [[ -z "$IDLE_MINUTES" || "$IDLE_MINUTES" == "0" ]]; then
  exit 0
fi

[[ -f "$STATE" ]] || touch "$STATE"

# Clients reach LiveKit through CloudFront, so a call shows up as a remote
# peer on :7880. The backend's own LiveKit API link is loopback and always
# open: ignore it, or the box never counts as idle.
CALL_CONNECTIONS=$(ss -Htn state established '( sport = :7880 )' | awk '$4 !~ /^(127\.|\[::ffff:127\.|\[::1\])/' | wc -l)
if (( CALL_CONNECTIONS > 0 )); then
  touch "$STATE"
  exit 0
fi

IDLE_SECONDS=$(( $(date +%s) - $(stat -c %Y "$STATE") ))
if (( IDLE_SECONDS < IDLE_MINUTES * 60 )); then
  exit 0
fi

echo "No call for ${IDLE_MINUTES} min: backing up and stopping."
# A failed backup must not keep the box running: the data stays on the volume.
S3_BACKUP_BUCKET=$(env_value BOX_BACKUP_BUCKET) bash "${REPO_DIR}/deploy/pg-backup-s3.sh" || echo "WARN: backup failed; stopping anyway." >&2

TOKEN=$(curl -fsS -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 60")
meta() { curl -fsS -H "X-aws-ec2-metadata-token: ${TOKEN}" "http://169.254.169.254/latest/meta-data/$1"; }
aws ec2 stop-instances --region "$(meta placement/region)" --instance-ids "$(meta instance-id)" >/dev/null
