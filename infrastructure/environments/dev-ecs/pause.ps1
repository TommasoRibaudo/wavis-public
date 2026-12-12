# pause.ps1
#
# Pauses the dev-ecs environment: removes the ALB, ECS service and RDS (after a
# final snapshot) and stops the LiveKit host. CloudFront (and its URL baked into
# shipped clients), VPC, IAM, SSM, ECR and the LiveKit EIP are kept.
# Undo with .\resume.ps1.
#
# Safe to re-run after a partial failure: once terraform.tfvars has
# `paused = true`, only the teardown apply is (re)run.
#
# Usage:
#   cd infrastructure\environments\dev-ecs
#   .\pause.ps1
#   .\pause.ps1 -BackupDir D:\somewhere

param(
    [string]$BackupDir = (Join-Path $HOME "wavis-backups")
)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$tfvars = Join-Path $PSScriptRoot "terraform.tfvars"

function Get-TfVar([string]$key) {
    $line = Get-Content $tfvars | Where-Object { $_ -match "^$key\s*=" } | Select-Object -Last 1
    if ($line) { return ($line -replace "^$key\s*=\s*", "").Trim().Trim('"') }
    return ""
}

function Set-TfVar([string]$key, [string]$hclValue) {
    $lines = @(Get-Content $tfvars)
    if ($lines -match "^$key\s*=") {
        $lines = $lines | ForEach-Object { if ($_ -match "^$key\s*=") { "$key = $hclValue" } else { $_ } }
    } else {
        $lines += "$key = $hclValue"
    }
    [IO.File]::WriteAllLines($tfvars, [string[]]$lines)
}

function Invoke-Checked([string]$what) {
    if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" }
}

$region = Get-TfVar "region"

if ((Get-TfVar "single_box") -eq "true") {
    throw "single_box = true: there is no ALB/ECS/RDS to remove. The box stops itself when idle; to stop it now run: aws ec2 stop-instances --instance-ids (terraform output -raw livekit_instance_id)"
}

if ((Get-TfVar "paused") -eq "true") {
    $snap = Get-TfVar "rds_restore_snapshot_identifier"
    Write-Host "terraform.tfvars already has paused = true; re-running teardown (snapshot: $snap)." -ForegroundColor Yellow
} else {
    # 1. Remember the image CI last deployed. CI pushes only SHA tags, so the
    #    Terraform default (latest) is not safe to resume with.
    $cluster = terraform output -raw backend_ecs_cluster_name; Invoke-Checked "terraform output"
    $service = terraform output -raw backend_ecs_service_name; Invoke-Checked "terraform output"
    $taskDef = aws ecs describe-services --region $region --cluster $cluster --services $service --query "services[0].taskDefinition" --output text
    Invoke-Checked "describe-services"
    $image = aws ecs describe-task-definition --region $region --task-definition $taskDef.Trim() --query "taskDefinition.containerDefinitions[?name=='wavis-backend'].image | [0]" --output text
    Invoke-Checked "describe-task-definition"
    $imageTag = $image.Trim().Split(":")[-1]
    Write-Host "Running backend image tag: $imageTag"

    # 2. Back up SSM. Terraform keeps the parameters; this is belt and braces.
    $ssmPrefix = terraform output -raw ssm_prefix; Invoke-Checked "terraform output"
    New-Item -ItemType Directory -Force $BackupDir | Out-Null
    $backup = Join-Path $BackupDir ("wavis" + ($ssmPrefix -replace "/", "-") + "-ssm-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".json")
    $json = aws ssm get-parameters-by-path --region $region --path $ssmPrefix --recursive --with-decryption --query "Parameters[].{Name:Name,Type:Type,Value:Value}" --output json
    Invoke-Checked "get-parameters-by-path"
    [IO.File]::WriteAllLines($backup, [string[]]$json)
    Write-Host "SSM backup written to $backup (plaintext secrets - keep it private)." -ForegroundColor Yellow

    # 3. Drop deletion protection and set a dated final-snapshot name.
    $rdsEndpoint = terraform output -raw rds_endpoint; Invoke-Checked "terraform output"
    $snap = $rdsEndpoint.Split(".")[0] + "-final-" + (Get-Date -Format "yyyyMMdd-HHmm")
    Write-Host ""
    Write-Host "== Step 1/2: disable deletion protection (no resources removed) ==" -ForegroundColor Cyan
    terraform apply -var "paused=false" -var "deletion_protection_enabled=false" -var "rds_final_snapshot_identifier=$snap"
    Invoke-Checked "terraform apply (step 1)"

    # Record pause state before tearing down, so a failed step 2 re-runs only step 2.
    Copy-Item $tfvars "$tfvars.prepause" -Force
    Set-TfVar "paused" "true"
    Set-TfVar "backend_image_tag" "`"$imageTag`""
    Set-TfVar "rds_restore_snapshot_identifier" "`"$snap`""
}

# 4. Tear down. RDS takes its final snapshot on delete.
Write-Host ""
Write-Host "== Step 2/2: remove ALB, ECS service, RDS ==" -ForegroundColor Cyan
terraform apply -var "deletion_protection_enabled=false" -var "rds_final_snapshot_identifier=$snap"
Invoke-Checked "terraform apply (step 2)"

# 5. Nothing auto-starts LiveKit while the backend is gone; make sure it is stopped.
$livekitId = terraform output -raw livekit_instance_id; Invoke-Checked "terraform output"
$state = aws ec2 describe-instances --region $region --instance-ids $livekitId --query "Reservations[0].Instances[0].State.Name" --output text
Invoke-Checked "describe-instances"
if ($state.Trim() -notin @("stopped", "stopping")) {
    aws ec2 stop-instances --region $region --instance-ids $livekitId | Out-Null
    Invoke-Checked "stop-instances"
    Write-Host "Stopping LiveKit instance $livekitId."
}

Write-Host ""
Write-Host "Paused. RDS final snapshot: $snap" -ForegroundColor Green
Write-Host "Resume with .\resume.ps1"
