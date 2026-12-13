variable "region" {
  description = "AWS region"
  type        = string
  default     = "us-east-2"
}

variable "environment_name" {
  description = "Environment name used in resource names and SSM prefixes"
  type        = string
  default     = "dev"
}

variable "vpc_cidr" {
  description = "CIDR block for the production VPC"
  type        = string
  default     = "10.40.0.0/16"
}

variable "public_subnet_cidrs" {
  description = "Two public subnet CIDRs, one per AZ"
  type        = list(string)
  default     = ["10.40.0.0/24", "10.40.1.0/24"]
}

variable "private_app_subnet_cidrs" {
  description = "Two private application subnet CIDRs, one per AZ"
  type        = list(string)
  default     = ["10.40.10.0/24", "10.40.11.0/24"]
}

variable "private_data_subnet_cidrs" {
  description = "Two private data subnet CIDRs, one per AZ"
  type        = list(string)
  default     = ["10.40.20.0/24", "10.40.21.0/24"]
}

variable "rds_instance_class" {
  description = "RDS instance class for PostgreSQL"
  type        = string
  default     = "db.t4g.small"
}

variable "rds_allocated_storage" {
  description = "Initial RDS storage allocation in GB"
  type        = number
  default     = 20
}

variable "rds_max_allocated_storage" {
  description = "Maximum RDS storage autoscaling limit in GB"
  type        = number
  default     = 100
}

variable "rds_backup_retention" {
  description = "Automated backup retention in days"
  type        = number
  default     = 14
}

variable "rds_master_username" {
  description = "Master username for RDS PostgreSQL"
  type        = string
  default     = "wavis"
}

variable "rds_db_name" {
  description = "Application database name"
  type        = string
  default     = "wavis"
}

variable "rds_identifier_suffix" {
  description = "Suffix used to keep the dev-ecs RDS resources distinct from the legacy dev database"
  type        = string
  default     = "ecs"
}

variable "rds_multi_az" {
  description = "Enable Multi-AZ for the production database"
  type        = bool
  default     = false
}

variable "alert_email" {
  description = "Optional email address for alarm notifications"
  type        = string
  default     = ""
}

variable "backend_public_hostname" {
  description = "Public DNS hostname for the production backend ALB"
  type        = string
  default     = ""
}

variable "backend_certificate_arn" {
  description = "Optional ACM certificate ARN for the production backend ALB HTTPS listener. Leave empty to let Terraform request one."
  type        = string
  default     = ""
}

variable "route53_hosted_zone_id" {
  description = "Optional Route53 hosted zone ID used to create backend and LiveKit DNS records and validate ACM certificates"
  type        = string
  default     = ""
}

variable "backend_enable_https" {
  description = "Enable HTTPS on the backend ALB. Disable for dev-style environments that use the ALB DNS name over HTTP."
  type        = bool
  default     = true
}

variable "backend_container_port" {
  description = "Container port exposed by wavis-backend"
  type        = number
  default     = 3000
}

variable "backend_health_check_path" {
  description = "Health check path for the backend target group"
  type        = string
  default     = "/health"
}

variable "backend_alb_idle_timeout_seconds" {
  description = "ALB idle timeout in seconds to support longer-lived WebSocket connections"
  type        = number
  default     = 3600
}

variable "backend_task_cpu" {
  description = "Fargate CPU units for the backend task"
  type        = number
  default     = 512
}

variable "backend_task_memory" {
  description = "Fargate memory in MiB for the backend task"
  type        = number
  default     = 1024
}

variable "backend_desired_count" {
  description = "Desired number of backend tasks"
  type        = number
  default     = 1
}

variable "backend_health_check_grace_period_seconds" {
  description = "Grace period before ECS enforces target group health checks"
  type        = number
  default     = 60
}

variable "backend_log_retention_days" {
  description = "CloudWatch log retention for backend ECS task logs"
  type        = number
  default     = 30
}

variable "backend_image_tag" {
  description = "Container image tag deployed to the backend ECS service"
  type        = string
  default     = "latest"
}

variable "backend_autoscaling_enabled" {
  description = "Enable ECS service autoscaling for the backend"
  type        = bool
  default     = false
}

variable "backend_autoscaling_min_capacity" {
  description = "Minimum backend task count when autoscaling is enabled"
  type        = number
  default     = 1
}

variable "backend_autoscaling_max_capacity" {
  description = "Maximum backend task count when autoscaling is enabled"
  type        = number
  default     = 2
}

variable "backend_autoscaling_cpu_target" {
  description = "Target ECS service CPU utilization percentage"
  type        = number
  default     = 60
}

variable "backend_autoscaling_memory_target" {
  description = "Target ECS service memory utilization percentage"
  type        = number
  default     = 70
}

variable "backend_cpu_alarm_threshold" {
  description = "CPU utilization threshold for backend ECS alarm"
  type        = number
  default     = 80
}

variable "backend_memory_alarm_threshold" {
  description = "Memory utilization threshold for backend ECS alarm"
  type        = number
  default     = 85
}

variable "backend_target_5xx_alarm_threshold" {
  description = "Threshold for backend ALB target 5XX responses over 5 minutes"
  type        = number
  default     = 5
}

variable "livekit_public_hostname" {
  description = "Public DNS hostname reserved for the LiveKit service"
  type        = string
}

variable "create_livekit_instance" {
  description = "Whether Terraform should create and manage a dedicated LiveKit instance"
  type        = bool
  default     = true
}

variable "existing_livekit_instance_id" {
  description = "Existing LiveKit EC2 instance ID to reuse when create_livekit_instance is false"
  type        = string
  default     = ""
}

variable "livekit_ami_id" {
  description = "AMI ID for the dedicated LiveKit EC2 instance"
  type        = string
}

variable "livekit_instance_type" {
  description = "EC2 instance type for the dedicated LiveKit host"
  type        = string
  default     = "c7a.large"
}

variable "livekit_root_volume_size" {
  description = "Root volume size in GB for the LiveKit instance"
  type        = number
  default     = 20
}

variable "livekit_cpu_alarm_threshold" {
  description = "CPU utilization threshold for the LiveKit EC2 alarm"
  type        = number
  default     = 80
}

variable "livekit_network_out_alarm_threshold_bytes" {
  description = "NetworkOut threshold in bytes over 5 minutes for the LiveKit host alarm"
  type        = number
  default     = 2000000000
}

variable "livekit_extra_alarms_enabled" {
  description = "Enable the optional LiveKit-host alarms (CPU credits, NetworkOut, status checks). The primary CPU alarm is always on. Disable in dev to save ~$0.30/mo."
  type        = bool
  default     = true
}

variable "cloudfront_5xx_error_rate_alarm_threshold" {
  description = "CloudFront 5XX error rate threshold percentage"
  type        = number
  default     = 1
}

variable "rds_connections_alarm_threshold" {
  description = "Database connections threshold for the dev RDS instance"
  type        = number
  default     = 40
}

variable "rds_freeable_memory_alarm_threshold_bytes" {
  description = "FreeableMemory threshold in bytes for the RDS memory alarm. Scale this with the instance class: 256 MB is 12.5% of a 2 GB db.t4g.small but 25% of a 1 GB db.t4g.micro, where steady-state freeable sits near 300 MB and the alarm would fire permanently."
  type        = number
  default     = 268435456
}

variable "rds_cpu_credit_alarm_enabled" {
  description = "Enable the RDS CPUCreditBalance alarm. Matters on burstable classes: dropping db.t4g.small to db.t4g.micro halves the baseline CPU allowance, and credit depletion is otherwise invisible until latency degrades."
  type        = bool
  default     = true
}

variable "rds_cpu_credit_balance_alarm_threshold" {
  description = "CPUCreditBalance threshold for the RDS burstable-credit alarm"
  type        = number
  default     = 30
}

variable "cloudfront_web_acl_id" {
  description = "WAF WebACL ARN attached to the CloudFront distribution (required by CF Security Bundle pricing plan)"
  type        = string
  default     = ""
}

variable "enable_waf" {
  description = "Whether Terraform creates and attaches an AWS WAFv2 WebACL to the CloudFront distribution. Default true so prod is protected by default; set false in dev to save the per-WebACL/per-rule charges."
  type        = bool
  default     = true
}

# ── Pause / resume ──────────────────────────────────────────────────
# See pause.sh / resume.sh and README "Pausing the environment".

variable "paused" {
  description = "When true, the always-on compute and data tier (ALB, ECS service and task definition, RDS) is removed. CloudFront, VPC, IAM, SSM, ECR, the LiveKit EIP and the LiveKit instance (stopped) are kept so the public URL and secrets survive."
  type        = bool
  default     = false
}

variable "deletion_protection_enabled" {
  description = "Deletion protection on the ALB and RDS. pause.sh flips this off for one apply before removing them; leave true otherwise."
  type        = bool
  default     = true
}

variable "rds_final_snapshot_identifier" {
  description = "Override for the RDS final snapshot name taken on delete. Empty uses <identifier>-final. pause.sh passes a dated name so repeated pauses don't collide."
  type        = string
  default     = ""
}

variable "rds_restore_snapshot_identifier" {
  description = "When set, a newly created RDS instance is restored from this snapshot. Written by pause.sh; ignored on an existing instance."
  type        = string
  default     = ""
}

# ── Single box ──────────────────────────────────────────────────────
# One EC2 instance runs backend + LiveKit + Postgres + Redis (see
# single_box.tf and deploy/docker-compose.single-box.yml). Replaces the ALB,
# ECS service and RDS for a single small group. CloudFront is unchanged.

variable "single_box" {
  description = "Run everything on the LiveKit instance instead of ALB + ECS + RDS. Requires create_livekit_instance = true."
  type        = bool
  default     = false
}

variable "single_box_spot" {
  description = "Run the single box as a persistent Spot instance that stops (not terminates) on interruption. About 70% cheaper; an interruption drops the call until the box is started again."
  type        = bool
  default     = true
}

variable "idle_stop_minutes" {
  description = "The single box stops itself after this many minutes with nobody in a LiveKit room. 0 disables idle stop."
  type        = number
  default     = 30
}

variable "monthly_budget_usd" {
  description = "AWS Budget on Project=wavis spend. Emails alert_email at 80% actual and 100% forecast. Skipped when alert_email is empty."
  type        = number
  default     = 15
}

# ── Lightsail box ───────────────────────────────────────────────────
# The same single-box stack on a flat-rate Lightsail instance, whose bundle
# includes 3 TB/month of transfer (EC2 bills internet egress per GB past the
# 100 GB free tier). See lightsail_box.tf.

variable "lightsail_box" {
  description = "Create the Lightsail single box. Requires single_box = true. CloudFront keeps using the EC2 box until lightsail_origin_hostname is set."
  type        = bool
  default     = false
}

variable "lightsail_origin_hostname" {
  description = "DNS name with an A record to the Lightsail box's static IP (DNS only, not proxied). When set with lightsail_box, both CloudFront origins point at it. Empty = the EC2 box."
  type        = string
  default     = ""
}

variable "lightsail_box_git_ref" {
  description = "Branch the Lightsail box clones at first boot (later deploys check out the commit CI deploys). Only read when the box is created."
  type        = string
  default     = "dev"
}
