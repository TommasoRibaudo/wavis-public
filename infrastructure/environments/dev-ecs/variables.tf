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

variable "alert_email" {
  description = "Email for the monthly budget alerts. Empty = no budget."
  type        = string
  default     = ""
}

variable "monthly_budget_usd" {
  description = "AWS Budget on Project=wavis spend. Emails alert_email at 80% actual and 100% forecast. Skipped when alert_email is empty."
  type        = number
  default     = 15
}

variable "backend_container_port" {
  description = "Port wavis-backend listens on, on the box"
  type        = number
  default     = 3000
}

variable "backend_image_tag" {
  description = "Initial backend image tag for the box. CI owns the value after the first apply."
  type        = string
  default     = "latest"
}

variable "box_origin_hostname" {
  description = "DNS name with an A record to the box's static IP (output box_static_ip), DNS only, not proxied. Both CloudFront origins point at it."
  type        = string
}

variable "enable_waf" {
  description = "Whether Terraform creates and attaches an AWS WAFv2 WebACL to the CloudFront distribution. Default true so prod is protected by default; set false in dev to save the per-WebACL/per-rule charges."
  type        = bool
  default     = true
}
