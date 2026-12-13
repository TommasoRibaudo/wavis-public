output "ssm_prefix" {
  value = local.ssm_prefix
}

output "backend_ecr_repository_url" {
  value = aws_ecr_repository.backend.repository_url
}

output "backend_cloudfront_domain" {
  value = aws_cloudfront_distribution.backend.domain_name
}

output "backend_cloudfront_url" {
  value = "https://${aws_cloudfront_distribution.backend.domain_name}"
}

output "github_backend_deploy_role_arn" {
  value = aws_iam_role.github_backend_deploy.arn
}

output "single_box_backup_bucket" {
  value = aws_s3_bucket.single_box_backups.bucket
}

output "box_static_ip" {
  description = "Point the box_origin_hostname A record here (DNS only, not proxied)."
  value       = aws_lightsail_static_ip.box.ip_address
}
