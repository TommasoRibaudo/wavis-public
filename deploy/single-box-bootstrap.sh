#!/usr/bin/env bash
# single-box-bootstrap.sh — Install the systemd units that run the single box.
#
# Runs as root. Called once from the instance user_data at first launch and
# again on every deploy, so unit changes roll out with the code. Idempotent;
# starts nothing itself (user_data starts wavis-box.service, deploys run
# single-box-up.sh directly).

set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
UNIT_DIR="/etc/systemd/system"
# Region and SSM credentials path, written by user_data (lightsail_box.tf).
HOST_ENV="/etc/wavis/host.env"

# Bring the whole stack up at every boot, retrying until SSM/ECR answer.
cat > "${UNIT_DIR}/wavis-box.service" <<EOF
[Unit]
Description=Wavis single box (backend + LiveKit + Postgres + Redis)
After=docker.service network-online.target
Wants=network-online.target
Requires=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=-${HOST_ENV}
ExecStart=/bin/bash ${REPO_DIR}/deploy/single-box-up.sh
Restart=on-failure
RestartSec=30
TimeoutStartSec=600

[Install]
WantedBy=multi-user.target
EOF

# Nightly database dump.
cat > "${UNIT_DIR}/wavis-backup.service" <<EOF
[Unit]
Description=Back up the Wavis Postgres database to S3

[Service]
Type=oneshot
EnvironmentFile=-${HOST_ENV}
ExecStart=/bin/bash -c 'S3_BACKUP_BUCKET=\$(grep -m1 "^BOX_BACKUP_BUCKET=" /etc/wavis/box.env | cut -d= -f2-) exec /bin/bash ${REPO_DIR}/deploy/pg-backup-s3.sh'
EOF

cat > "${UNIT_DIR}/wavis-backup.timer" <<EOF
[Unit]
Description=Nightly Wavis Postgres backup

[Timer]
OnCalendar=*-*-* 04:00:00
Persistent=true

[Install]
WantedBy=timers.target
EOF

# Retired with the EC2 box: Lightsail bills a stopped instance in full, so
# the box never idle-stops. Remove units an older bootstrap installed.
systemctl disable --now wavis-idle-stop.timer 2>/dev/null || true
rm -f "${UNIT_DIR}/wavis-idle-stop.service" "${UNIT_DIR}/wavis-idle-stop.timer"

systemctl daemon-reload
systemctl enable wavis-box.service
systemctl enable --now wavis-backup.timer

# Automatic security updates (dnf-automatic on Amazon Linux 2023).
bash "${REPO_DIR}/deploy/setup-unattended-upgrades.sh"
