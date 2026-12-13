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

resource "aws_cloudwatch_log_group" "backend" {
  name              = "/aws/ecs/${local.project}-${local.env}-backend"
  retention_in_days = var.backend_log_retention_days
  log_group_class   = "INFREQUENT_ACCESS"
  tags              = local.tags
}

resource "aws_ecs_cluster" "backend" {
  name = "${local.project}-${local.env}-backend"

  # Container Insights is intentionally disabled in dev to avoid the per-container
  # custom-metric charges (~$3-5/mo for a 1-task service). Service-level CPU/Memory
  # are still available via the free AWS/ECS namespace and the dashboard in
  # monitoring.tf. Re-enable for prod or when investigating a regression.
  setting {
    name  = "containerInsights"
    value = "disabled"
  }

  tags = local.tags
}

resource "aws_ecs_cluster_capacity_providers" "backend" {
  cluster_name = aws_ecs_cluster.backend.name

  capacity_providers = ["FARGATE", "FARGATE_SPOT"]

  default_capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 1
    base              = 0
  }
}

resource "aws_lb" "backend" {
  count = local.active ? 1 : 0

  name               = "${local.project}-${local.env}-backend"
  internal           = false
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = [for subnet in aws_subnet.public : subnet.id]
  idle_timeout       = var.backend_alb_idle_timeout_seconds

  enable_deletion_protection = var.deletion_protection_enabled

  tags = merge(local.tags, {
    Name = "${local.project}-${local.env}-backend-alb"
  })
}

resource "aws_lb_target_group" "backend" {
  name        = "${local.project}-${local.env}-backend"
  port        = var.backend_container_port
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id

  deregistration_delay = 30

  health_check {
    enabled             = true
    path                = var.backend_health_check_path
    matcher             = "200-399"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = merge(local.tags, {
    Name = "${local.project}-${local.env}-backend-tg"
  })
}

resource "aws_lb_listener" "backend_http" {
  count = local.active && !var.backend_enable_https ? 1 : 0

  load_balancer_arn = aws_lb.backend[0].arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.backend.arn
  }
}

resource "aws_lb_listener" "backend_https" {
  count = local.active && var.backend_enable_https ? 1 : 0

  load_balancer_arn = aws_lb.backend[0].arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = local.backend_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.backend.arn
  }

  depends_on = [aws_acm_certificate_validation.backend]

  lifecycle {
    precondition {
      condition     = !var.backend_enable_https || var.backend_certificate_arn != "" || local.use_route53
      error_message = "Provide backend_certificate_arn or set route53_hosted_zone_id so Terraform can request and validate a backend ACM certificate."
    }
  }
}

resource "aws_ecs_task_definition" "backend" {
  count = local.active ? 1 : 0

  family                   = "${local.project}-${local.env}-backend"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.backend_task_cpu)
  memory                   = tostring(var.backend_task_memory)
  execution_role_arn       = aws_iam_role.ecs_task_execution.arn
  task_role_arn            = aws_iam_role.backend_app.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([
    {
      name      = "wavis-backend"
      image     = "${aws_ecr_repository.backend.repository_url}:${var.backend_image_tag}"
      essential = true
      command = [
        "/bin/sh",
        "-lc",
        "export DATABASE_URL=\"postgres://${var.rds_master_username}:$${RDS_MASTER_PASSWORD}@${aws_db_instance.postgres[0].address}:${aws_db_instance.postgres[0].port}/${var.rds_db_name}\" && exec /usr/local/bin/wavis-backend"
      ]
      portMappings = [
        {
          containerPort = var.backend_container_port
          hostPort      = var.backend_container_port
          protocol      = "tcp"
        }
      ]
      environment = concat(
        [
          for key, value in local.config : {
            name  = key
            value = value
          }
        ],
        [
          {
            name  = "LIVEKIT_EC2_INSTANCE_ID"
            value = local.livekit_instance_id
          },
          {
            name  = "LIVEKIT_EC2_REGION"
            value = var.region
          }
        ]
      )
      secrets = [
        for key, parameter in aws_ssm_parameter.secrets : {
          name      = key
          valueFrom = parameter.arn
        }
        if contains(local.backend_secret_keys, key)
      ]
      healthCheck = {
        command     = ["CMD-SHELL", "curl -sf http://localhost:${var.backend_container_port}${var.backend_health_check_path} || exit 1"]
        interval    = 30
        timeout     = 5
        retries     = 3
        startPeriod = 30
      }
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.backend.name
          awslogs-region        = var.region
          awslogs-stream-prefix = "ecs"
        }
      }
    }
  ])

  tags = local.tags
}

resource "aws_ecs_service" "backend" {
  count = local.active ? 1 : 0

  name                              = "${local.project}-${local.env}-backend"
  cluster                           = aws_ecs_cluster.backend.id
  task_definition                   = aws_ecs_task_definition.backend[0].arn
  desired_count                     = var.backend_desired_count
  health_check_grace_period_seconds = var.backend_health_check_grace_period_seconds
  enable_execute_command            = true
  wait_for_steady_state             = false

  # Without this, the service's own tags don't propagate to the Fargate tasks
  # it runs -- task-hour cost then shows up untagged in Cost Explorer even
  # though the service/cluster/task-def are all tagged. See doc/aws_costs/.
  propagate_tags = "SERVICE"

  capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 1
    base              = 0
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  # Dev runs Fargate tasks in public subnets with a public IP so the task ENI
  # can reach the internet (ECR, SSM, CloudWatch, LiveKit) directly via the
  # IGW, eliminating the NAT Gateway (~$33/mo). The task is still firewalled
  # by aws_security_group.backend, which only permits ingress from the ALB SG.
  # DO NOT add 0.0.0.0/0 ingress to that SG -- the ENI is publicly addressable.
  # See doc/aws_costs/runbook.md (Tier 3) for context.
  network_configuration {
    subnets          = [for subnet in aws_subnet.public : subnet.id]
    security_groups  = [aws_security_group.backend.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.backend.arn
    container_name   = "wavis-backend"
    container_port   = var.backend_container_port
  }

  depends_on = [
    aws_lb_listener.backend_http,
    aws_lb_listener.backend_https,
  ]

  lifecycle {
    # CI owns mutable backend image/task rollouts in dev. Terraform should not
    # rewind the service to an older task revision during unrelated infra applies.
    ignore_changes = [task_definition]
  }

  tags = local.tags
}

resource "aws_appautoscaling_target" "backend" {
  count = local.active && var.backend_autoscaling_enabled ? 1 : 0

  max_capacity       = var.backend_autoscaling_max_capacity
  min_capacity       = var.backend_autoscaling_min_capacity
  resource_id        = "service/${aws_ecs_cluster.backend.name}/${aws_ecs_service.backend[0].name}"
  scalable_dimension = "ecs:service:DesiredCount"
  service_namespace  = "ecs"
}

resource "aws_appautoscaling_policy" "backend_cpu" {
  count = local.active && var.backend_autoscaling_enabled ? 1 : 0

  name               = "${local.project}-${local.env}-backend-cpu"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.backend[0].resource_id
  scalable_dimension = aws_appautoscaling_target.backend[0].scalable_dimension
  service_namespace  = aws_appautoscaling_target.backend[0].service_namespace

  target_tracking_scaling_policy_configuration {
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }

    target_value       = var.backend_autoscaling_cpu_target
    scale_in_cooldown  = 120
    scale_out_cooldown = 60
  }
}

resource "aws_appautoscaling_policy" "backend_memory" {
  count = local.active && var.backend_autoscaling_enabled ? 1 : 0

  name               = "${local.project}-${local.env}-backend-memory"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.backend[0].resource_id
  scalable_dimension = aws_appautoscaling_target.backend[0].scalable_dimension
  service_namespace  = aws_appautoscaling_target.backend[0].service_namespace

  target_tracking_scaling_policy_configuration {
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageMemoryUtilization"
    }

    target_value       = var.backend_autoscaling_memory_target
    scale_in_cooldown  = 120
    scale_out_cooldown = 60
  }
}

resource "aws_cloudwatch_metric_alarm" "backend_cpu_high" {
  count = local.active ? 1 : 0

  alarm_name          = "${local.project}-${local.env}-backend-cpu-high"
  alarm_description   = "Backend ECS service CPU utilization is high"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 2
  metric_name         = "CPUUtilization"
  namespace           = "AWS/ECS"
  period              = 300
  statistic           = "Average"
  threshold           = var.backend_cpu_alarm_threshold
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dimensions = {
    ClusterName = aws_ecs_cluster.backend.name
    ServiceName = aws_ecs_service.backend[0].name
  }

  tags = local.tags
}

resource "aws_cloudwatch_metric_alarm" "backend_unhealthy_targets" {
  count = local.active ? 1 : 0

  alarm_name          = "${local.project}-${local.env}-backend-unhealthy-targets"
  alarm_description   = "Backend ALB target group has unhealthy targets"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 2
  metric_name         = "UnHealthyHostCount"
  namespace           = "AWS/ApplicationELB"
  period              = 60
  statistic           = "Maximum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dimensions = {
    LoadBalancer = aws_lb.backend[0].arn_suffix
    TargetGroup  = aws_lb_target_group.backend.arn_suffix
  }

  tags = local.tags
}
