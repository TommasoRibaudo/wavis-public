# Wavis Dev Environment

The directory keeps its old `dev-ecs` name because the Terraform state key
does. ECS, RDS, the VPC and the EC2 box were all retired in December 2026; they
remain in git history.

Dev is one AWS Lightsail instance running backend + LiveKit + Postgres + Redis
(`deploy/docker-compose.single-box.yml`), behind the CloudFront distribution
whose `*.cloudfront.net` URL is baked into shipped clients. It is sized for one
small private group: `small_3_0` (2 vCPU, 2 GB, 60 GB disk) at a flat $12/month
including 3 TB of transfer. Inbound and outbound both count toward the 3 TB;
beyond it Lightsail bills about $0.09/GB.

## Files

- `main.tf`: provider, locals, the backend env config
- `lightsail_box.tf`: the box, its static IP and firewall, and its SSM
  hybrid-node role and activation
- `single_box.tf`: ECR, the box's config/image-tag SSM params, the backup
  bucket, the AWS Budget and the CI deploy permissions
- `cloudfront.tf`: the public entrypoint; both origins are the box
- `waf.tf`: optional WebACL (`enable_waf`, off in dev)
- `ssm.tf`: config and secret parameters under `/wavis/dev/`
- `deploy-pipeline-iam.tf`: the GitHub OIDC deploy role (ECR push)
- `moved.tf`: address moves from removing the old mode switches

## Usage

```bash
cd infrastructure/environments/dev-ecs
cp terraform.tfvars.example terraform.tfvars   # then fill it in
terraform init -backend-config=bucket=<state-bucket>
terraform plan
```

The state bucket name and `box_origin_hostname` are kept out of the repo: get
them from the owner. `box_origin_hostname` must have a DNS-only A record
pointing at the `box_static_ip` output.

## How the box works

- **Access**: Lightsail instances cannot carry an IAM role, so user_data
  registers the box with SSM as a hybrid node (`mi-...`). Root on the box gets
  the `wavis-dev-lightsail-box` role's credentials in `/root/.aws/credentials`.
  Use SSM Session Manager or Run Command. SSH is open only to Lightsail's
  browser console (`lightsail-connect`).
- **Firewall**: TCP 3000 (backend) and 3001 (LiveKit signaling) accept only
  CloudFront's origin-facing ranges. The media ports (7881/tcp, 3478/udp,
  30000–40000/udp, 51000–51100/udp) are open, as LiveKit requires. Postgres and Redis listen on
  loopback only.
- **Boot**: user_data installs Docker and a pinned, checksummed Compose, clones
  `dev` and runs `deploy/single-box-bootstrap.sh`. Its systemd unit runs
  `deploy/single-box-up.sh` at every boot. That script renders SSM into
  `/etc/wavis/*.env` (mode 0600), pulls the image tag stored in
  `/wavis/dev-single-box/BACKEND_IMAGE_TAG` and starts the stack.
- **Always on**: Lightsail bills a stopped instance in full, so there is no
  idle stop.
- **Config**: the backend env comes from `local.config` through
  `/wavis/dev-single-box/backend.env`. Secrets come from `/wavis/dev/*`.
- **Backups**: a nightly `pg_dump` goes to the `single_box_backup_bucket`
  output, which keeps dumps for 14 days.
- **Deploys**: `.github/workflows/deploy-dev-ec2.yml` pushes the image to ECR,
  writes the tag to SSM and re-runs `single-box-up.sh` on the box over SSM.
  The repo variable `LIVEKIT_INSTANCE_ID` holds the box's `mi-...` ID. If the
  smoke tests fail, the workflow rolls back to the previous image.
- **Budget**: setting `alert_email` adds an AWS Budget on `Project=wavis`
  (`monthly_budget_usd`).

The box resource has `prevent_destroy` and ignores `user_data` changes,
because it holds the database. To replace it on purpose: take a dump, lift
`prevent_destroy`, apply, then restore the dump.

## Deploy verification

- `.github/workflows/deploy-dev-ec2.yml`
- `tools/smoke/smoke.py`
- `scripts/dev-smoke-test.sh`

The smoke tests run against the public CloudFront URL. They check health, SFU
room creation, an invite-based second-peer join, `media_token` issuance and
`participant_joined` signaling.

Closed-alpha registration adds one smoke prerequisite. The backend needs
`ALPHA_INVITE_CODE_PEPPER` in SSM, the database needs a matching alpha invite
row, and GitHub Actions needs the raw invite in the `ALPHA_INVITE_CODE` secret.
Seed it with `scripts/seed-alpha-invite.py --execute`, with `ALPHA_INVITE_CODE`,
`ALPHA_INVITE_CODE_PEPPER` and `DATABASE_URL` set.

## Notes

- Secret parameters are created with placeholders and `ignore_changes = [value]`.
  Operators rotate them out of band.
- `ALPHA_INVITE_CODE_PEPPER` is security-critical. A release backend exits at
  startup if it is missing or shorter than 32 bytes.
- Local `terraform.tfvars` is gitignored. Never commit it.
- Dev runs with `enable_waf = false`. The precondition in `cloudfront.tf` refuses
  to plan a prod/production environment with the WAF disabled.
- The backend runs with `REQUIRE_TLS=false`: the CloudFront/WebSocket path does
  not yet give it a proto signal it can enforce reliably.
