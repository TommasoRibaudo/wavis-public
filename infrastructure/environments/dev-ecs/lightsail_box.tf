# ---------- Lightsail box ----------
#
# The box runs the stack in deploy/docker-compose.single-box.yml. The
# small_3_0 bundle is a flat $12/month including 3 TB of transfer: LiveKit
# media egress is the box's main traffic, and EC2 bills it per GB.
#
# Lightsail instances cannot carry an IAM role, so the box registers with SSM
# as a hybrid node (aws_ssm_activation below). That gives root on the box the
# role's credentials in /root/.aws/credentials, and gives CI an
# `ssm send-command` deploy path (the node ID is mi-...).
#
# The box is always on: Lightsail bills an instance the same whether it runs
# or not.

data "aws_ec2_managed_prefix_list" "cloudfront_origin" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_iam_role" "lightsail_box" {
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
  role       = aws_iam_role.lightsail_box.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "lightsail_box" {
  name = "single-box"
  role = aws_iam_role.lightsail_box.id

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
  name               = "${local.project}-${local.env}-lightsail-box"
  iam_role           = aws_iam_role.lightsail_box.name
  registration_limit = 1
  # Copied onto the managed node; CI's SendCommand permission matches it.
  tags = merge(local.tags, { WavisBox = local.env })

  depends_on = [aws_iam_role_policy_attachment.lightsail_box_ssm_core]
}

resource "aws_lightsail_instance" "box" {
  name              = "${local.project}-${local.env}-box"
  availability_zone = "${var.region}a"
  blueprint_id      = "amazon_linux_2023"
  bundle_id         = "small_3_0" # 2 vCPU, 2 GB, 60 GB SSD, 3 TB transfer, $12/month
  ip_address_type   = "ipv4"

  # Register with SSM, record what the box scripts can't get from EC2
  # instance metadata, then install Docker + pinned Compose, clone the repo
  # and hand over to deploy/single-box-bootstrap.sh.
  user_data = <<-EOF
    #!/usr/bin/env bash
    set -euxo pipefail
    dnf install -y amazon-ssm-agent
    systemctl stop amazon-ssm-agent
    amazon-ssm-agent -register -y -code '${aws_ssm_activation.lightsail_box.activation_code}' -id '${aws_ssm_activation.lightsail_box.id}' -region '${var.region}'
    systemctl enable --now amazon-ssm-agent
    install -d -m 0700 /etc/wavis
    cat > /etc/wavis/host.env <<'HOSTENV'
    BOX_HOST=lightsail
    AWS_REGION=${var.region}
    AWS_SHARED_CREDENTIALS_FILE=/root/.aws/credentials
    HOSTENV
    dnf install -y docker git
    systemctl enable --now docker
    mkdir -p /usr/local/lib/docker/cli-plugins
    curl -fsSL -o /tmp/docker-compose https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-linux-x86_64
    echo "cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359  /tmp/docker-compose" | sha256sum -c -
    install -m 0755 /tmp/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
    git clone --branch dev https://github.com/TommasoRibaudo/wavis-public.git /opt/wavis
    bash /opt/wavis/deploy/single-box-bootstrap.sh
    systemctl start --no-block wavis-box.service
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
  name = "${local.project}-${local.env}-box-ip"
}

resource "aws_lightsail_static_ip_attachment" "box" {
  static_ip_name = aws_lightsail_static_ip.box.name
  instance_name  = aws_lightsail_instance.box.name
}

# Authoritative: replaces Lightsail's default open ports (22 and 80 to all).
resource "aws_lightsail_instance_public_ports" "box" {
  instance_name = aws_lightsail_instance.box.name

  # SSH only from the Lightsail console's browser client.
  port_info {
    protocol          = "tcp"
    from_port         = 22
    to_port           = 22
    cidr_list_aliases = ["lightsail-connect"]
  }

  # Backend (3000) and LiveKit signaling (3001) from CloudFront only, and
  # nothing else. One rule over two adjacent ports rather than two rules,
  # because each CIDR counts against the firewall's 60 IPv4 sources and
  # CloudFront has ~52.
  port_info {
    protocol  = "tcp"
    from_port = var.backend_container_port
    to_port   = local.livekit_signaling_port
    cidrs     = sort([for entry in data.aws_ec2_managed_prefix_list.cloudfront_origin.entries : entry.cidr])
  }

  # LiveKit media (ICE/TCP) and TURN/UDP. No TCP 3478: LiveKit's embedded
  # TURN listens on UDP 3478 and, with tls_port 0, on nothing over TCP.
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
      condition     = local.livekit_signaling_port == var.backend_container_port + 1
      error_message = "The CloudFront-only rule spans backend_container_port..livekit_signaling_port; the two must be adjacent so it opens nothing else."
    }
  }
}
