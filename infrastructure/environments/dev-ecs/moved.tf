# Address changes from retiring the EC2/ECS modes (2026-12): these resources
# used to be count-gated. Safe to delete once every state has been applied past them.

moved {
  from = aws_iam_role.lightsail_box[0]
  to   = aws_iam_role.lightsail_box
}

moved {
  from = aws_iam_role_policy_attachment.lightsail_box_ssm_core[0]
  to   = aws_iam_role_policy_attachment.lightsail_box_ssm_core
}

moved {
  from = aws_iam_role_policy.lightsail_box[0]
  to   = aws_iam_role_policy.lightsail_box
}

moved {
  from = aws_ssm_activation.lightsail_box[0]
  to   = aws_ssm_activation.lightsail_box
}

moved {
  from = aws_lightsail_instance.box[0]
  to   = aws_lightsail_instance.box
}

moved {
  from = aws_lightsail_static_ip.box[0]
  to   = aws_lightsail_static_ip.box
}

moved {
  from = aws_lightsail_static_ip_attachment.box[0]
  to   = aws_lightsail_static_ip_attachment.box
}

moved {
  from = aws_lightsail_instance_public_ports.box[0]
  to   = aws_lightsail_instance_public_ports.box
}

moved {
  from = aws_ssm_parameter.single_box_env[0]
  to   = aws_ssm_parameter.single_box_env
}

moved {
  from = aws_ssm_parameter.single_box_image_tag[0]
  to   = aws_ssm_parameter.single_box_image_tag
}

moved {
  from = aws_s3_bucket.single_box_backups[0]
  to   = aws_s3_bucket.single_box_backups
}

moved {
  from = aws_s3_bucket_public_access_block.single_box_backups[0]
  to   = aws_s3_bucket_public_access_block.single_box_backups
}

moved {
  from = aws_s3_bucket_server_side_encryption_configuration.single_box_backups[0]
  to   = aws_s3_bucket_server_side_encryption_configuration.single_box_backups
}

moved {
  from = aws_s3_bucket_lifecycle_configuration.single_box_backups[0]
  to   = aws_s3_bucket_lifecycle_configuration.single_box_backups
}

moved {
  from = aws_s3_bucket_policy.single_box_backups[0]
  to   = aws_s3_bucket_policy.single_box_backups
}

moved {
  from = aws_iam_role_policy.github_backend_deploy_single_box[0]
  to   = aws_iam_role_policy.github_backend_deploy_single_box
}
