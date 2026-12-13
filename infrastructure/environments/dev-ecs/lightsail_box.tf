# ---------- Lightsail box ----------
#
# var.lightsail_box = true runs the single-box stack (deploy/docker-compose.
# single-box.yml) on a Lightsail instance instead of the EC2 one. The bundle
# is a flat $12/month including 3 TB of transfer: LiveKit media egress is the
# box's main traffic, and on EC2 it is billed per GB past the free 100 GB.
#
# Lightsail instances cannot carry an IAM role, so the box registers with SSM
# as a hybrid node (aws_ssm_activation below). That gives root on the box the
# role's credentials in /root/.aws/credentials, and gives CI the same
# `ssm send-command` deploy path the EC2 box uses (the node ID is mi-...).
#
# The box is always on: Lightsail bills an instance the same whether it runs
# or not, so it does not install the idle stop and has no wake link.
#
# Cutover: apply with lightsail_box = true, point an A record at the
# lightsail_box_static_ip output, restore the database, then set
# lightsail_origin_hostname so CloudFront sends traffic to the new box.
# Clearing it again rolls back to the EC2 box.

locals {
  lightsail = var.single_box && var.lightsail_box
}

resource "aws_iam_role" "lightsail_box" {
  count = local.lightsail ? 1 : 0

  name = "${local.project}-${local.env}-lightsail-box"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ssm.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy_attachment" "lightsail_box_ssm_core" {
  count = local.lightsail ? 1 : 0

  role       = aws_iam_role.lightsail_box[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "lightsail_box" {
  count = local.lightsail ? 1 : 0

  name = "single-box"
  role = aws_iam_role.lightsail_box[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.single_box_access_statements, [
      {
        # deploy/fetch-ssm-env.sh reads every /wavis/dev secret.
        Sid      = "ReadSecrets"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
        Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter${local.ssm_prefix}/*"
      },
      {
        Sid       = "DecryptSecrets"
        Effect    = "Allow"
        Action    = "kms:Decrypt"
        Resource  = "*"
        Condition = { StringEquals = { "kms:ViaService" = "ssm.${var.region}.amazonaws.com" } }
      }
    ])
  })
}

# One registration, valid for 24 hours: enough for the first boot. The code
# only appears in the instance's user_data.
resource "aws_ssm_activation" "lightsail_box" {
  count = local.lightsail ? 1 : 0

  name               = "${local.project}-${local.env}-lightsail-box"
  iam_role           = aws_iam_role.lightsail_box[0].name
  registration_limit = 1
  # Copied onto the managed node; CI's SendCommand permission matches it.
  tags = merge(local.tags, { WavisBox = local.env })

  depends_on = [aws_iam_role_policy_attachment.lightsail_box_ssm_core]
}

resource "aws_lightsail_instance" "box" {
  count = local.lightsail ? 1 : 0

  name              = "${local.project}-${local.env}-box"
  availability_zone = "${var.region}a"
  blueprint_id      = "amazon_linux_2023"
  bundle_id         = "small_3_0" # 2 vCPU, 2 GB, 60 GB SSD, 3 TB transfer, $12/month
  ip_address_type   = "ipv4"

  # Register with SSM and record what the box scripts can't get from EC2
  # instance metadata, then run the same install as the EC2 box.
  user_data = <<-EOF
    #!/usr/bin/env bash
    set -euxo pipefail
    dnf install -y amazon-ssm-agent
    systemctl stop amazon-ssm-agent
    amazon-ssm-agent -register -y -code '${aws_ssm_activation.lightsail_box[0].activation_code}' -id '${aws_ssm_activation.lightsail_box[0].id}' -region '${var.region}'
    systemctl enable --now amazon-ssm-agent
    install -d -m 0700 /etc/wavis
    cat > /etc/wavis/host.env <<'HOSTENV'
    BOX_HOST=lightsail
    AWS_REGION=${var.region}
    AWS_SHARED_CREDENTIALS_FILE=/root/.aws/credentials
    HOSTENV
    ${replace(local.single_box_user_data, "--branch dev ", "--branch ${var.lightsail_box_git_ref} ")}
  EOF

  tags = local.tags

  lifecycle {
    # The box holds the database: never replace it because user_data (or the
    # one-time activation code in it) changed.
    prevent_destroy = true
    ignore_changes  = [user_data]
  }
}

resource "aws_lightsail_static_ip" "box" {
  count = local.lightsail ? 1 : 0

  name = "${local.project}-${local.env}-box-ip"
}

resource "aws_lightsail_static_ip_attachment" "box" {
  count = local.lightsail ? 1 : 0

  static_ip_name = aws_lightsail_static_ip.box[0].name
  instance_name  = aws_lightsail_instance.box[0].name
}

# Authoritative: replaces Lightsail's default open ports (22 and 80 to all).
resource "aws_lightsail_instance_public_ports" "box" {
  count = local.lightsail ? 1 : 0

  instance_name = aws_lightsail_instance.box[0].name

  # SSH only from the Lightsail console's browser client.
  port_info {
    protocol          = "tcp"
    from_port         = 22
    to_port           = 22
    cidr_list_aliases = ["lightsail-connect"]
  }

  # Backend (3000) and LiveKit signaling (7880) from CloudFront only. One
  # range rather than two rules because each CIDR counts against the
  # firewall's 60 IPv4 sources and CloudFront has ~52. Postgres (5432) and
  # Redis (6379) fall inside the range but listen on loopback only.
  port_info {
    protocol  = "tcp"
    from_port = var.backend_container_port
    to_port   = 7880
    cidrs     = sort([for entry in data.aws_ec2_managed_prefix_list.cloudfront_origin[0].entries : entry.cidr])
  }

  # LiveKit media and TURN, open as on the EC2 box (security_groups.tf).
  port_info {
    protocol  = "tcp"
    from_port = 7881
    to_port   = 7881
    cidrs     = ["0.0.0.0/0"]
  }

  port_info {
    protocol  = "udp"
    from_port = 3478
    to_port   = 3478
    cidrs     = ["0.0.0.0/0"]
  }

  port_info {
    protocol  = "tcp"
    from_port = 3478
    to_port   = 3478
    cidrs     = ["0.0.0.0/0"]
  }

  port_info {
    protocol  = "udp"
    from_port = 30000
    to_port   = 40000
    cidrs     = ["0.0.0.0/0"]
  }

  port_info {
    protocol  = "udp"
    from_port = 51000
    to_port   = 51100
    cidrs     = ["0.0.0.0/0"]
  }

  lifecycle {
    precondition {
      condition     = var.backend_container_port < 7880
      error_message = "The CloudFront-only rule spans backend_container_port..7880; it must be below 7880."
    }
  }
}
