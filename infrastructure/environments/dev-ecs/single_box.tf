# ---------- The box: config, image, backups, spend guard, CI deploy ----------
#
# Backend + LiveKit + Postgres + Redis run on one Lightsail instance
# (lightsail_box.tf, deploy/docker-compose.single-box.yml) behind CloudFront.
# Built for one small private group at minimum cost.

resource "aws_ecr_repository" "backend" {
  name                 = "${local.project}-${local.env}-backend"
  image_tag_mutability = "MUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }

  tags = merge(local.tags, {
    Name = "${local.project}-${local.env}-backend"
  })
}

# ---------- Backend config + image tag ----------

resource "aws_ssm_parameter" "single_box_env" {
  name = local.single_box_env_param
  type = "String"
  # BOX_* keys are for the on-box scripts; the backend ignores them.
  value = join("\n", [
    local.single_box_env,
    "BOX_BACKUP_BUCKET=${aws_s3_bucket.single_box_backups.bucket}",
    "BOX_ECR_REPOSITORY=${aws_ecr_repository.backend.repository_url}",
  ])
  tags = local.tags
}

# Written by CI on every deploy; Terraform only seeds it.
resource "aws_ssm_parameter" "single_box_image_tag" {
  name  = "/${local.project}/${local.env}-single-box/BACKEND_IMAGE_TAG"
  type  = "String"
  value = var.backend_image_tag
  tags  = local.tags

  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ecr_lifecycle_policy" "backend" {
  repository = aws_ecr_repository.backend.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 5 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 5
      }
      action = { type = "expire" }
    }]
  })
}

# ---------- Database backups ----------

resource "aws_s3_bucket" "single_box_backups" {
  bucket = "${local.project}-${local.env}-box-backups-${data.aws_caller_identity.current.account_id}"
  tags   = local.tags
}

resource "aws_s3_bucket_public_access_block" "single_box_backups" {
  bucket                  = aws_s3_bucket.single_box_backups.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "single_box_backups" {
  bucket = aws_s3_bucket.single_box_backups.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "single_box_backups" {
  bucket = aws_s3_bucket.single_box_backups.id
  rule {
    id     = "expire-old-dumps"
    status = "Enabled"
    filter {}
    expiration {
      days = 14
    }
    # Versioning keeps an overwritten or deleted dump for this long.
    noncurrent_version_expiration {
      noncurrent_days = 14
    }
  }

  depends_on = [aws_s3_bucket_versioning.single_box_backups]
}

# The box can PutObject but not DeleteObjectVersion, so a compromised box
# cannot destroy existing dumps by overwriting them.
resource "aws_s3_bucket_versioning" "single_box_backups" {
  bucket = aws_s3_bucket.single_box_backups.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_policy" "single_box_backups" {
  bucket = aws_s3_bucket.single_box_backups.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.single_box_backups.arn, "${aws_s3_bucket.single_box_backups.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

# What the stack on the box needs: its config, the backend image and the
# backup bucket. Attached to the box's SSM role in lightsail_box.tf.
locals {
  single_box_access_statements = [
    {
      Sid      = "ReadBoxConfig"
      Effect   = "Allow"
      Action   = ["ssm:GetParameter"]
      Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter/${local.project}/${local.env}-single-box/*"
    },
    {
      Sid      = "ECRAuth"
      Effect   = "Allow"
      Action   = "ecr:GetAuthorizationToken"
      Resource = "*"
    },
    {
      Sid      = "ECRPull"
      Effect   = "Allow"
      Action   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
      Resource = aws_ecr_repository.backend.arn
    },
    {
      Sid      = "Backups"
      Effect   = "Allow"
      Action   = ["s3:PutObject", "s3:GetObject", "s3:ListBucket"]
      Resource = [aws_s3_bucket.single_box_backups.arn, "${aws_s3_bucket.single_box_backups.arn}/*"]
    },
    {
      # AmazonSSMManagedInstanceCore (attached for the SSM agent) allows
      # ssm:GetParameter(s) on every parameter in the account. Root on the box
      # holds these credentials, so cap parameter access to /wavis/*.
      Sid         = "DenyParametersOutsideWavis"
      Effect      = "Deny"
      Action      = ["ssm:GetParameter*", "ssm:PutParameter", "ssm:DeleteParameter*", "ssm:LabelParameterVersion"]
      NotResource = "arn:aws:ssm:*:${data.aws_caller_identity.current.account_id}:parameter/${local.project}/*"
    },
  ]
}

# ---------- Spend guard ----------

resource "aws_budgets_budget" "wavis" {
  count = var.alert_email != "" ? 1 : 0

  name         = "${local.project}-${local.env}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_filter {
    name   = "TagKeyValue"
    values = [format("user:Project$%s", local.project)]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}

# ---------- CI deploy (.github/workflows/deploy-dev-ec2.yml) ----------

resource "aws_iam_role_policy" "github_backend_deploy_single_box" {
  name = "single-box-deploy"
  role = aws_iam_role.github_backend_deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ImageTag"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = aws_ssm_parameter.single_box_image_tag.arn
      },
      {
        # The box is an SSM hybrid node (mi-...), whose ID only exists after
        # it registers, so match the tag its activation gives it.
        Sid       = "RunDeployOnBox"
        Effect    = "Allow"
        Action    = "ssm:SendCommand"
        Resource  = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:managed-instance/*"
        Condition = { StringEquals = { "ssm:resourceTag/WavisBox" = local.env } }
      },
      {
        Sid      = "RunShellScript"
        Effect   = "Allow"
        Action   = "ssm:SendCommand"
        Resource = "arn:aws:ssm:${var.region}::document/AWS-RunShellScript"
      },
      {
        # Does not support resource-level permissions.
        Sid      = "ReadDeployStatus"
        Effect   = "Allow"
        Action   = "ssm:GetCommandInvocation"
        Resource = "*"
      }
    ]
  })
}
