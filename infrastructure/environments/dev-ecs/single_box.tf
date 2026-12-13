# ---------- Single box ----------
#
# var.single_box = true runs backend + LiveKit + Postgres + Redis on the LiveKit
# instance (deploy/docker-compose.single-box.yml) instead of ALB + ECS + RDS.
# Built for one small private group at minimum cost:
#   - persistent Spot, stops itself when nobody is in a room (idle_stop_minutes)
#   - a wake link (Lambda function URL) starts it again
#   - nightly + on-stop pg_dump to S3
# CloudFront, its URL and the SSM secrets are unchanged.

data "aws_ec2_managed_prefix_list" "cloudfront_origin" {
  count = var.single_box ? 1 : 0
  name  = "com.amazonaws.global.cloudfront.origin-facing"
}

# One SG per port: a rule referencing the CloudFront prefix list counts as
# ~55 rules against the 60-rule-per-SG quota, so two of them can't share an SG.
resource "aws_security_group" "single_box_origin" {
  for_each = var.single_box ? { backend = var.backend_container_port, livekit = 7880 } : {}

  name_prefix = "${local.project}-${local.env}-box-${each.key}-"
  description = "Port ${each.value} from CloudFront origin-facing only"
  vpc_id      = aws_vpc.main.id

  tags = merge(local.tags, {
    Name = "${local.project}-${local.env}-box-${each.key}-sg"
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "single_box_origin" {
  for_each = aws_security_group.single_box_origin

  security_group_id = each.value.id
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront_origin[0].id
  from_port         = each.key == "backend" ? var.backend_container_port : 7880
  to_port           = each.key == "backend" ? var.backend_container_port : 7880
  ip_protocol       = "tcp"
  description       = "CloudFront origin-facing"
}

# ---------- Backend config + image tag ----------

resource "aws_ssm_parameter" "single_box_env" {
  count = var.single_box ? 1 : 0

  name = local.single_box_env_param
  type = "String"
  # BOX_* keys are for the on-box scripts; the backend ignores them.
  value = join("\n", [
    local.single_box_env,
    "BOX_BACKUP_BUCKET=${aws_s3_bucket.single_box_backups[0].bucket}",
    "BOX_IDLE_STOP_MINUTES=${var.idle_stop_minutes}",
    "BOX_ECR_REPOSITORY=${aws_ecr_repository.backend.repository_url}",
  ])
  tags = local.tags
}

# Written by CI on every deploy; Terraform only seeds it.
resource "aws_ssm_parameter" "single_box_image_tag" {
  count = var.single_box ? 1 : 0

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
  count = var.single_box ? 1 : 0

  bucket = "${local.project}-${local.env}-box-backups-${data.aws_caller_identity.current.account_id}"
  tags   = local.tags
}

resource "aws_s3_bucket_public_access_block" "single_box_backups" {
  count = var.single_box ? 1 : 0

  bucket                  = aws_s3_bucket.single_box_backups[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "single_box_backups" {
  count = var.single_box ? 1 : 0

  bucket = aws_s3_bucket.single_box_backups[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "single_box_backups" {
  count = var.single_box ? 1 : 0

  bucket = aws_s3_bucket.single_box_backups[0].id
  rule {
    id     = "expire-old-dumps"
    status = "Enabled"
    filter {}
    expiration {
      days = 14
    }
  }
}

resource "aws_s3_bucket_policy" "single_box_backups" {
  count = var.single_box ? 1 : 0

  bucket = aws_s3_bucket.single_box_backups[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.single_box_backups[0].arn, "${aws_s3_bucket.single_box_backups[0].arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

# ---------- Instance permissions ----------

locals {
  # What the stack on any single box needs: its config, the backend image and
  # the backup bucket. Shared by the EC2 box (below) and the Lightsail box
  # (lightsail_box.tf).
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
      Resource = [one(aws_s3_bucket.single_box_backups[*].arn), "${one(aws_s3_bucket.single_box_backups[*].arn)}/*"]
    },
  ]
}

resource "aws_iam_role_policy" "single_box" {
  count = var.single_box ? 1 : 0

  name = "single-box"
  role = aws_iam_role.livekit[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.single_box_access_statements, [
      {
        # Idle stop. Scoped by tag rather than ARN so this policy exists
        # before the instance does (aws_instance.livekit depends on it).
        Sid       = "StopSelf"
        Effect    = "Allow"
        Action    = "ec2:StopInstances"
        Resource  = "arn:aws:ec2:${var.region}:${data.aws_caller_identity.current.account_id}:instance/*"
        Condition = { StringEquals = { "aws:ResourceTag/Name" = "${local.project}-livekit-${local.env}" } }
      }
    ])
  })
}

# ---------- Wake link ----------

resource "random_password" "wake_token" {
  count = var.single_box ? 1 : 0

  length  = 40
  special = false
}

data "archive_file" "wake" {
  count = var.single_box ? 1 : 0

  type        = "zip"
  source_file = "${path.module}/lambda/wake.py"
  output_path = "${path.module}/.terraform/wake.zip"
}

resource "aws_iam_role" "wake" {
  count = var.single_box ? 1 : 0

  name = "${local.project}-${local.env}-box-wake"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy" "wake" {
  count = var.single_box ? 1 : 0

  name = "start-box"
  role = aws_iam_role.wake[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "StartBox"
        Effect   = "Allow"
        Action   = "ec2:StartInstances"
        Resource = "arn:aws:ec2:${var.region}:${data.aws_caller_identity.current.account_id}:instance/${local.livekit_instance_id}"
      },
      {
        # DescribeInstances does not support resource-level permissions.
        Sid      = "DescribeBox"
        Effect   = "Allow"
        Action   = "ec2:DescribeInstances"
        Resource = "*"
      },
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.wake[0].arn}:*"
      }
    ]
  })
}

resource "aws_cloudwatch_log_group" "wake" {
  count = var.single_box ? 1 : 0

  name              = "/aws/lambda/${local.project}-${local.env}-box-wake"
  retention_in_days = 7
  tags              = local.tags
}

resource "aws_lambda_function" "wake" {
  count = var.single_box ? 1 : 0

  function_name    = "${local.project}-${local.env}-box-wake"
  role             = aws_iam_role.wake[0].arn
  runtime          = "python3.12"
  handler          = "wake.handler"
  filename         = data.archive_file.wake[0].output_path
  source_code_hash = data.archive_file.wake[0].output_base64sha256
  timeout          = 10
  memory_size      = 128
  # Caps how hard the public URL can be hammered.
  reserved_concurrent_executions = 1

  environment {
    variables = {
      INSTANCE_ID  = local.livekit_instance_id
      TOKEN_SHA256 = sha256(random_password.wake_token[0].result)
    }
  }

  depends_on = [aws_cloudwatch_log_group.wake]
  tags       = local.tags
}

resource "aws_lambda_function_url" "wake" {
  count = var.single_box ? 1 : 0

  function_name      = aws_lambda_function.wake[0].function_name
  authorization_type = "NONE"
}

# A public function URL needs two resource-policy statements: InvokeFunctionUrl
# and InvokeFunction limited to calls made through the URL. AWS provider 5.x adds
# only the first when it creates the URL (6.x adds both), so without this every
# wake link answered 403 before the function ever ran. aws_lambda_permission in
# 5.x cannot express the InvokedViaFunctionUrl condition, hence the CLI call.
# Drop this once the provider is on 6.x.
resource "terraform_data" "wake_url_invoke_permission" {
  count = var.single_box ? 1 : 0

  triggers_replace = [aws_lambda_function_url.wake[0].url_id]

  provisioner "local-exec" {
    command = "aws lambda add-permission --region ${var.region} --function-name ${aws_lambda_function.wake[0].function_name} --statement-id FunctionURLAllowInvokeAction --action lambda:InvokeFunction --principal=* --invoked-via-function-url"
  }
}

# ---------- Spend guard ----------

resource "aws_budgets_budget" "wavis" {
  count = var.single_box && var.alert_email != "" ? 1 : 0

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
  count = var.single_box ? 1 : 0

  name = "single-box-deploy"
  role = aws_iam_role.github_backend_deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.lightsail ? [
      {
        # The Lightsail box is an SSM hybrid node (mi-...), whose ID only
        # exists after it registers, so match the tag its activation gives it.
        Sid       = "RunDeployOnLightsailBox"
        Effect    = "Allow"
        Action    = "ssm:SendCommand"
        Resource  = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:managed-instance/*"
        Condition = { StringEquals = { "ssm:resourceTag/WavisBox" = local.env } }
      }
      ] : [], [
      {
        Sid      = "ImageTag"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = aws_ssm_parameter.single_box_image_tag[0].arn
      },
      {
        Sid    = "RunDeployOnBox"
        Effect = "Allow"
        Action = "ssm:SendCommand"
        Resource = [
          "arn:aws:ec2:${var.region}:${data.aws_caller_identity.current.account_id}:instance/${local.livekit_instance_id}",
          "arn:aws:ssm:${var.region}::document/AWS-RunShellScript"
        ]
      },
      {
        # Neither action supports resource-level permissions.
        Sid      = "ReadDeployStatus"
        Effect   = "Allow"
        Action   = ["ssm:GetCommandInvocation", "ec2:DescribeInstances"]
        Resource = "*"
      }
    ])
  })
}
