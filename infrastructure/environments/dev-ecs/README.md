# Wavis Dev ECS Environment

This is the current dev backend stack.

It replaces the old single-EC2 dev backend path with:

- a dedicated VPC and subnets
- `ECR`
- `ECS Fargate` for `wavis-backend`
- `ALB`
- CloudFront as the public dev entrypoint
- managed PostgreSQL on `RDS`
- IAM, alarms, and SSM-backed configuration

It intentionally reuses the existing dev LiveKit EC2 instance instead of
creating a second LiveKit node.

Current public dev backend URL:

- `https://<dev-cloudfront-url>`

Current runtime split:

- backend/signaling: `ECS Fargate`
- media/LiveKit: existing dev EC2 instance

## Current Status

- `dev-ecs` is the active dev backend path.
- The legacy EC2 backend, old CloudFront distribution, and old dev RDS were
  retired after the ECS migration was validated.
- The backend deploy pipeline now builds the image, pushes to `ECR`, updates
  `ECS`, waits for service stability, and runs a post-deploy smoke test.
- CI owns mutable backend task-definition/image rollouts in dev. Terraform
  ignores `task_definition` drift on the ECS service so unrelated infra applies
  do not rewind the running backend revision.
- The smoke test validates:
  - backend health
  - SFU room creation
  - invite-based second-peer join
  - `media_token` issuance
  - `participant_joined` signaling
- Baseline observability is live through the shared CloudWatch dashboard:
  - `wavis-dev-ops`

## Deploy Verification

Current automated dev deploy verification lives in:

- `.github/workflows/deploy-dev-ec2.yml`
- `scripts/dev-smoke-test.sh`
- `scripts/ws-sfu-test`
- `tools/smoke/smoke.py`
- `doc/deploy/dev-ecs-runbook.md`

The smoke test runs against the current public dev entrypoint and fails the
workflow if signaling or room join regresses after deployment.

Closed-alpha registration adds one smoke prerequisite: the backend runtime must
have `ALPHA_INVITE_CODE_PEPPER` set in SSM, the dev database must contain a
matching alpha invite row, and GitHub Actions must expose the raw invite through
the `ALPHA_INVITE_CODE` secret. Seed the DB with:

```bash
ALPHA_INVITE_CODE='shared-dev-ci-code' \
ALPHA_INVITE_CODE_PEPPER='real-32-byte-minimum-pepper-value' \
DATABASE_URL='postgres://...' \
python3 scripts/seed-alpha-invite.py --execute
```

The seed helper defaults to `1000000` max redemptions so dev/CI smoke invites do
not silently exhaust.

The CloudWatch dashboard name is also exported from Terraform as:

- `ops_dashboard_name`

## Files

- `main.tf` — provider, locals, shared environment shape and backend env config
- `networking.tf` — VPC, public/private subnets, IGW, NAT, route tables
- `security_groups.tf` — ALB/backend/RDS/LiveKit security groups
- `iam.tf` — ECS execution role and backend app role
- `ecs_backend.tf` — ECR, ECS cluster/task/service, ALB, listener, autoscaling, backend alarms
- `dns.tf` — optional ACM certificate and DNS automation for later non-dev use
- `cloudfront.tf` — CloudFront distribution used as the dev HTTPS entrypoint
- `livekit.tf` — optional LiveKit EC2 host support; currently disabled in dev
- `monitoring.tf` — SNS topic, dev ops dashboard, and backend/RDS/LiveKit alarms
- `deploy-pipeline-iam.tf` — GitHub OIDC deploy role for LiveKit SSM deploys
- `rds.tf` — managed PostgreSQL
- `ssm.tf` — config and secret parameters
- `outputs.tf` — IDs, endpoints, and the CloudWatch dashboard name
- `pause.ps1` / `resume.ps1` — pause and resume the environment (see below)

## Usage

```bash
cd infrastructure/environments/dev-ecs
cp terraform.tfvars.example terraform.tfvars
terraform init
terraform plan
terraform apply
```

## Pausing the Environment

`paused = true` in `terraform.tfvars` removes the always-on cost (ALB, ECS
service + task definition, RDS, and the alarms/dashboard that reference them)
while keeping everything that is free or hard to recreate:

- the CloudFront distribution — its `*.cloudfront.net` domain is baked into
  shipped GUI builds via `VITE_DEFAULT_SERVER_URL`; while paused its default
  origin points at the stopped LiveKit host, so requests fail fast with a 5xx
- the LiveKit EIP (same public IP on resume) and the LiveKit instance, stopped
- VPC, security groups, IAM/OIDC roles, SSM parameters, ECR images, ECS cluster

Don't flip the variable by hand — use the scripts:

```powershell
.\pause.ps1    # backs up SSM to ~\wavis-backups, disables deletion protection,
               # destroys with a dated RDS final snapshot, stops LiveKit, and
               # records paused / backend_image_tag / rds_restore_snapshot_identifier
.\resume.ps1   # paused = false + apply: restores RDS from that snapshot and
               # recreates the ALB/ECS service on the image running at pause time
```

Both run interactive `terraform apply`, so review each plan. While paused, the
backend deploy workflow fails (no ECS service) and `rds_restore_snapshot_identifier`
is ignored on an existing database (`lifecycle.ignore_changes`). Delete old
`*-final-*` RDS snapshots once a resume is verified.

## Single Box (cheapest layout, one small group)

`single_box = true` replaces the ALB, ECS service and RDS with one EC2 instance
running backend + LiveKit + Postgres + Redis (`single_box.tf`,
`deploy/docker-compose.single-box.yml`). It costs about $7–11 a month and keeps
the same CloudFront URL, so shipped clients need no new build.

- **Instance**: the `aws_instance.livekit` resource (`create_livekit_instance =
  true`), a persistent Spot `t3a.small` (`single_box_spot`) that *stops* on
  interruption. It uses standard CPU credits, so it never bills burst.
- **Access**: TCP 3000 and 7880 accept traffic only from CloudFront's
  origin-facing prefix list. Media ports (7881, 3478, 30000–40000/udp,
  51000–51100/udp) are open, as LiveKit requires. Postgres and Redis listen on
  loopback only. There is no SSH; use SSM Session Manager.
- **Boot**: user_data installs Docker and a pinned, checksummed Compose, clones
  `dev`, and runs `deploy/single-box-bootstrap.sh`. Its systemd units run
  `deploy/single-box-up.sh` at every boot, which renders SSM into
  `/etc/wavis/*.env` (0600), pulls the image tag stored in
  `/wavis/dev-single-box/BACKEND_IMAGE_TAG` and starts the stack.
- **Config**: backend env comes from `local.config` through the Terraform-owned
  `/wavis/dev-single-box/backend.env`. Secrets still come from `/wavis/dev/*`.
- **Idle stop**: `deploy/single-box-idle-stop.sh` runs every 5 minutes. After
  `idle_stop_minutes` with no LiveKit signaling connection on :7880 (nobody in
  a call), it dumps Postgres to S3 and stops the instance.
- **Wake link**: `terraform output -raw single_box_wake_url` is a Lambda URL
  that starts the box. Give it to the group. Without the token it returns 404.
- **Backups**: a nightly `pg_dump` plus one on every idle stop go to the
  `single_box_backup_bucket` output, which keeps them for 14 days.
- **Deploys**: set the repo variable `WAVIS_DEV_TOPOLOGY=single_box` and
  `LIVEKIT_INSTANCE_ID` to the box. `deploy-dev-ec2.yml` then pushes the image,
  writes the tag to SSM and, if the box is running, re-runs
  `single-box-up.sh` on it over SSM (with rollback on smoke failure). A stopped
  box picks the new tag up at its next boot.
- **Budget**: setting `alert_email` adds an AWS Budget on `Project=wavis`
  (`monthly_budget_usd`).

`pause.ps1` / `resume.ps1` refuse to run in this mode.

## Notes

- Secret parameters are created with placeholders and `ignore_changes = [value]`.
  This matches the existing dev pattern: Terraform creates them once, operators rotate them out-of-band without Terraform trying to overwrite them later.
- `ALPHA_INVITE_CODE_PEPPER` is security-critical. A release backend exits at
  startup if it is missing or shorter than 32 bytes.
- Local `terraform.tfvars` is intentionally ignored and should not be committed.
- The ECS task builds `DATABASE_URL` at runtime from the RDS endpoint plus the
  `RDS_MASTER_PASSWORD` secret so the database password is not duplicated into a
  plain SSM config parameter.
- If `backend_enable_https = false`, the backend ALB exposes plain HTTP on port
  `80` and can be used without a domain or ACM certificate. This is suitable
  for dev-only use with the ALB DNS name.
- In the current dev deployment, users do not hit the ALB directly. They use
  the CloudFront URL above.
- Set `environment_name = "dev"` to make resource names and SSM prefixes use the
  dev namespace.
- Set `create_livekit_instance = false` and `existing_livekit_instance_id` to
  reuse the current dev LiveKit EC2 instance instead of creating a new one.
- The backend defaults to `desired_count = 1` and autoscaling disabled. That is
  intentional until the backend state model is made safe for multi-task
  horizontal scaling.
- `RDS` has `deletion_protection = true` and `skip_final_snapshot = false`.
- The current baseline uses a single NAT gateway for simplicity and cost control. If cross-AZ egress resilience becomes important, split to one NAT per AZ later.
- `livekit_public_hostname` is stored as config so the backend can reference the
  existing dev LiveKit endpoint while LiveKit remains on EC2.
- The `livekit_instance_type` default of `c7a.large` is the **prod** sizing, from the
  benchmark result that `t3.small` saturates CPU under the target 5-room profile. It does
  **not** describe dev: with `create_livekit_instance = false`, `livekit.tf` reads the host
  through a `data "aws_instance"` and never applies an instance type, so the variable is
  inert and the running dev host is a `t3.small` no matter what tfvars says. Do not read
  that value as the dev host size.
- RDS runs `db.t4g.micro` in dev, sized from 14 days of CloudWatch (3.5% avg / 6.0% max CPU,
  8 peak connections against an app pool hardcoded to 10 in `wavis-backend/src/main.rs`).
  Two consequences worth knowing before touching it: the burst baseline is 10% rather than
  the 20% a `db.t4g.small` gets — watched by the `rds-cpu-credits-low` alarm — and
  `FreeableMemory` settles near ~300 MB, which is why
  `rds_freeable_memory_alarm_threshold_bytes` is 128 MB in dev instead of the 256 MB default.
  Both alarm thresholds must be re-checked if the class changes again.
- The backend task is `256` CPU units / `1024` MiB. The CPU number has ~6x headroom against
  the observed peak. The memory number is deliberately **not** halved to match: Argon2id is
  configured at 64 MiB per hash (`wavis-backend/src/auth/phrase.rs`) and hashing is not
  wrapped in `spawn_blocking`, so concurrent register/recover requests each hold 64 MiB.
  512 MiB would OOM at roughly 7 concurrent hashes. Idle memory utilization cannot see that
  cliff, and the smoke test's two registrations are sequential — so neither is evidence that
  the memory is safe to trim.
- Changing `backend_task_cpu` or `backend_task_memory` registers a new task definition
  revision but does **not** roll it out — `aws_ecs_service.backend` has
  `ignore_changes = [task_definition]`. **Roll it out with the CI deploy workflow, not
  with `aws ecs update-service --task-definition`.** Terraform's task definition
  hardcodes `image = "<repo>:${var.backend_image_tag}"` (default `latest`), and CI
  pushes only SHA tags — nothing ever refreshes `latest`, so every Terraform-registered
  revision points at a stale image that still pulls and still passes health checks.
  Pointing the service at one silently downgrades the backend. The CI workflow resolves
  the family to its latest ACTIVE revision (picking up the new cpu/memory) and overrides
  the image with a fresh build, which is the only path that gets both right.
- Dev runs with `enable_waf = false`. `waf.tf` recreates a Terraform-managed WebACL when it
  is flipped back on, and the `precondition` in `cloudfront.tf` refuses to plan a
  prod/production environment with WAF disabled.
- `ops_dashboard_name` exposes the shared CloudWatch dashboard for day-to-day
  ECS, edge, RDS, and LiveKit checks.
- `aws_ecs_service.backend` ignores `task_definition` drift so CI can own
  backend revision rollouts without Terraform rewinding the service on later
  infra applies.
- The public dev entrypoint is HTTPS via CloudFront, but the backend currently
  runs with `REQUIRE_TLS=false` because the CloudFront/WebSocket path does not
  present a trusted proto signal the backend can enforce reliably yet.
- The unresolved transport hardening gap above is currently tracked as a dev
  quality item. Deploy confidence comes from the smoke test rather than strict
  backend TLS enforcement on websocket upgrades.
