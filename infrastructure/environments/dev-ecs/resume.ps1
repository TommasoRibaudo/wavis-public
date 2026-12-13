# resume.ps1
#
# Resumes the dev-ecs environment after .\pause.ps1: restores RDS from the final
# snapshot, recreates the ALB and ECS service (on the image that was running at
# pause time) and points CloudFront back at the ALB. The LiveKit host is started
# on demand by the backend, as before.
#
# Usage:
#   cd infrastructure\environments\dev-ecs
#   .\resume.ps1

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$tfvars = Join-Path $PSScriptRoot "terraform.tfvars"

$lines = @(Get-Content $tfvars)
if ($lines -match '^single_box\s*=\s*true') {
    throw "single_box = true: resume.ps1 is for the ECS layout. Start the box with its wake link (terraform output -raw single_box_wake_url)."
}
if (-not ($lines -match '^paused\s*=\s*true')) {
    throw "terraform.tfvars does not have paused = true; nothing to resume."
}

$snapLine = $lines | Where-Object { $_ -match '^rds_restore_snapshot_identifier\s*=' } | Select-Object -Last 1
$snap = if ($snapLine) { ($snapLine -replace '^rds_restore_snapshot_identifier\s*=\s*', '').Trim().Trim('"') } else { "" }
if (-not $snap) {
    throw "rds_restore_snapshot_identifier is not set in terraform.tfvars; resuming would create an EMPTY database. Set it and re-run."
}
Write-Host "Restoring RDS from snapshot: $snap"

$lines = $lines | ForEach-Object { if ($_ -match '^paused\s*=') { "paused = false" } else { $_ } }
[IO.File]::WriteAllLines($tfvars, [string[]]$lines)

# RDS restore takes ~10-20 minutes.
terraform apply
if ($LASTEXITCODE -ne 0) {
    Write-Host ""
    Write-Host "Apply failed. terraform.tfvars now has paused = false; fix the error and run 'terraform apply'." -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host ("Resumed. Public URL: " + (terraform output -raw backend_cloudfront_url)) -ForegroundColor Green
Write-Host "Verify with scripts/dev-smoke-test.sh. Once happy, the RDS snapshot $snap can be"
Write-Host "deleted (it keeps costing storage until you do)."
