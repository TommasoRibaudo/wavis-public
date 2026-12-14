# Wavis Infrastructure (Terraform)

There is one environment: `infrastructure/environments/dev-ecs`. Dev runs on a
single AWS Lightsail instance behind CloudFront. Its README explains the layout.

The earlier EC2, ECS Fargate and RDS setups were retired in December 2026 and
survive only in git history.

## Prerequisites

- [Terraform](https://developer.hashicorp.com/terraform/install) >= 1.5
- AWS CLI configured for us-east-2

## First-time setup (state backend)

```bash
cd infrastructure/bootstrap
terraform init
terraform apply
```

This creates the S3 bucket and DynamoDB table for Terraform state. Run it once.

## Dev environment

```bash
cd infrastructure/environments/dev-ecs
terraform init -backend-config=bucket=<state-bucket>
terraform plan
```

The state bucket name is not kept in the repo; get it from the owner.

## Notes

- Commit `terraform.tfvars.example`, never your local `terraform.tfvars`.
- The deploy workflow kept its old name, `.github/workflows/deploy-dev-ec2.yml`.
  It deploys to the Lightsail box.
