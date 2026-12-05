# ParikshaHub Phase 1 Verification Script (Windows PowerShell)
$ErrorActionPreference = 'Stop'

Write-Host "1. Checking backend service and worker health endpoints..."
$targets = @(
  'http://localhost:3001/health',
  'http://localhost:3002/health',
  'http://localhost:3003/health',
  'http://localhost:3011/health',
  'http://localhost:3012/health'
)

foreach ($url in $targets) {
  $res = Invoke-RestMethod -Uri $url -Method Get
  Write-Host "  [OK] $($res.service): $($res.status)"
}

Write-Host "`n2. Publishing demo ApplicationSubmitted.v1 event from Application Service..."
$correlationId = [guid]::NewGuid().ToString()
$body = @{
  applicationId = "ps-demo-app-001"
  candidateId   = "ps-demo-cand-001"
  examId        = "ps-demo-exam-2026"
  correlationId = $correlationId
} | ConvertTo-Json

$pub = Invoke-RestMethod -Uri 'http://localhost:3001/events/application-submitted' -Method Post -ContentType 'application/json' -Body $body
Write-Host "  Published eventId=$($pub.eventId) correlationId=$($pub.correlationId)"

Start-Sleep -Seconds 2
Write-Host "`n3. Checking Examination Service logs for consumed event..."
docker compose logs --tail=20 examination-service
