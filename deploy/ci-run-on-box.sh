#!/usr/bin/env bash
# ci-run-on-box.sh — From GitHub Actions: check out a commit on the single box
# and run single-box-up.sh there via SSM, waiting for the result.
#
# Usage: deploy/ci-run-on-box.sh <instance-id> <git-sha>
# Used by the deploy and rollback jobs of .github/workflows/deploy-dev-ec2.yml.

set -euo pipefail

INSTANCE_ID="$1"
SHA="$2"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::not a commit SHA: $SHA"; exit 1; }

CMD="cd /opt/wavis && git fetch --quiet origin && git checkout --quiet --force ${SHA} && bash deploy/single-box-bootstrap.sh && bash deploy/single-box-up.sh"
CMD_ID=$(aws ssm send-command \
  --document-name AWS-RunShellScript \
  --instance-ids "$INSTANCE_ID" \
  --comment "Wavis single box @ ${SHA::8}" \
  --parameters "commands=[\"${CMD}\"]" \
  --query Command.CommandId --output text)

# Up to 10 minutes: an image pull plus a cold Postgres start takes ~1-2.
for attempt in $(seq 1 60); do
  STATUS=$(aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" --query Status --output text 2>/dev/null || echo Pending)
  case "$STATUS" in
    Success|Cancelled|TimedOut|Failed) break ;;
    *) echo "Status: $STATUS ($attempt/60)"; sleep 10 ;;
  esac
done

echo "--- box stdout ---"
aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" --query StandardOutputContent --output text || true
echo "--- box stderr ---"
aws ssm get-command-invocation --command-id "$CMD_ID" --instance-id "$INSTANCE_ID" --query StandardErrorContent --output text || true

if [[ "$STATUS" != "Success" ]]; then
  echo "::error::single box deploy ended with status: $STATUS"
  exit 1
fi
