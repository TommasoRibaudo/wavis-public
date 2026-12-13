#!/usr/bin/env bash
# single-box-up.sh — Render config from SSM and (re)start the single-box stack.
#
# Runs as root on the single box (infrastructure/environments/dev-ecs/single_box.tf):
#   - at every boot, via wavis-box.service (installed by single-box-bootstrap.sh)
#   - on every deploy, via SSM send-command from deploy-dev-ec2.yml
# Idempotent. Pulls the backend image tag CI last published to SSM.

set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONF_DIR="/etc/wavis"
COMPOSE=(docker compose -p wavis -f "${REPO_DIR}/deploy/docker-compose.single-box.yml" --env-file "${CONF_DIR}/compose.env")

# A Lightsail box has no EC2 instance metadata; its user_data writes the
# region and where SSM put its credentials (lightsail_box.tf).
if [[ -f "${CONF_DIR}/host.env" ]]; then
  set -a
  # shellcheck source=/dev/null
  . "${CONF_DIR}/host.env"
  set +a
fi
if [[ -z "${AWS_REGION:-}" ]]; then
  TOKEN=$(curl -fsS -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 60")
  export AWS_REGION=$(curl -fsS -H "X-aws-ec2-metadata-token: ${TOKEN}" http://169.254.169.254/latest/meta-data/placement/region)
fi
BOX_PREFIX="/wavis/dev-single-box"

install -d -m 0700 "$CONF_DIR"

# 1. Secrets (every /wavis/dev param; fails on CHANGE-ME placeholders).
bash "${REPO_DIR}/deploy/fetch-ssm-env.sh" "${CONF_DIR}/secrets.env"

# 2. Terraform-owned backend config + image tag. Listed after secrets.env in
#    the compose file, so these win over stale per-key SSM copies.
install -m 600 /dev/null "${CONF_DIR}/box.env"
aws ssm get-parameter --name "${BOX_PREFIX}/backend.env" --query Parameter.Value --output text > "${CONF_DIR}/box.env"
BACKEND_IMAGE_TAG=$(aws ssm get-parameter --name "${BOX_PREFIX}/BACKEND_IMAGE_TAG" --query Parameter.Value --output text)

# Compose interpolates '$' in env files; refuse values that would be mangled.
if grep -q '\$' "${CONF_DIR}/secrets.env" "${CONF_DIR}/box.env"; then
  echo "ERROR: an SSM value contains '\$', which docker compose would mangle." >&2
  exit 1
fi

install -m 600 /dev/null "${CONF_DIR}/compose.env"
{ cat "${CONF_DIR}/secrets.env"; echo; cat "${CONF_DIR}/box.env"; echo; echo "BACKEND_IMAGE_TAG=${BACKEND_IMAGE_TAG}"; } > "${CONF_DIR}/compose.env"

env_value() { grep -m1 "^$1=" "${CONF_DIR}/compose.env" | cut -d= -f2-; }

# 3. LiveKit config: same template and substitution as ssm-deploy-livekit.sh.
LIVEKIT_API_KEY=$(env_value LIVEKIT_API_KEY)
LIVEKIT_API_SECRET=$(env_value LIVEKIT_API_SECRET)
RENDER_TMP=$(mktemp)
trap 'rm -f "$RENDER_TMP"' EXIT
sed -e "s|LIVEKIT_API_KEY_PLACEHOLDER|${LIVEKIT_API_KEY}|g" \
    -e "s|LIVEKIT_API_SECRET_PLACEHOLDER|${LIVEKIT_API_SECRET}|g" \
    "${REPO_DIR}/deploy/livekit.prod.yaml" > "$RENDER_TMP"
if grep -q "_PLACEHOLDER" "$RENDER_TMP"; then
  echo "ERROR: LiveKit template substitution left placeholders behind." >&2
  exit 1
fi
install -o root -g root -m 0640 "$RENDER_TMP" "${CONF_DIR}/livekit.rendered.yaml"

# 4. Pull and start.
ECR_REPOSITORY=$(env_value BOX_ECR_REPOSITORY)
aws ecr get-login-password | docker login --username AWS --password-stdin "${ECR_REPOSITORY%%/*}"
"${COMPOSE[@]}" pull --quiet
"${COMPOSE[@]}" up -d --remove-orphans

# 5. Health check (backend waits for Postgres, so allow a cold start).
for _ in $(seq 1 60); do
  if curl -fsS --max-time 3 http://127.0.0.1:3000/health >/dev/null && curl -fsS --max-time 3 http://127.0.0.1:7880/ >/dev/null; then
    echo "Wavis is up (backend ${BACKEND_IMAGE_TAG})."
    docker image prune -f >/dev/null
    exit 0
  fi
  sleep 3
done
echo "ERROR: health check failed after 3 minutes." >&2
"${COMPOSE[@]}" ps >&2
"${COMPOSE[@]}" logs --tail 50 wavis-backend >&2
exit 1
