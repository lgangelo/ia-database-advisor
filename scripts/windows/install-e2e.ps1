# Instala, confere e remove o agente de verdade num Windows DESCARTAVEL (runner do CI), com o mesmo
# comando que o app gera, contra a plataforma falsa (mock-platform.mjs). Cria e apaga o servico
# AdvisorAgent, "%ProgramFiles%\AdvisorAgent" e "%ProgramData%\AdvisorAgent": por isso so roda com
# ADVISOR_E2E_DESCARTAVEL=1 e recusa uma maquina que ja tenha o agente.
#   powershell -File scripts\windows\install-e2e.ps1 -Base http://localhost:3999 -Layout <saida do layout>
param([Parameter(Mandatory = $true)][string]$Base, [Parameter(Mandatory = $true)][string]$Layout)
$ErrorActionPreference = 'Stop'
if ($env:ADVISOR_E2E_DESCARTAVEL -ne '1') { throw 'so roda numa maquina descartavel (ADVISOR_E2E_DESCARTAVEL=1)' }
if (Get-Service AdvisorAgent -ErrorAction SilentlyContinue) { throw 'esta maquina ja tem o agente instalado' }

$token = 'aet_' + ('a' * 43)
$exe = Join-Path $env:ProgramFiles 'AdvisorAgent\advisor-agent.exe'
$data = Join-Path $env:ProgramData 'AdvisorAgent'
function Confirm-That([bool]$Ok, [string]$What) { if (-not $Ok) { throw "FALHOU: $What" }; Write-Host "ok: $What" }
function Get-Installer { [scriptblock]::Create((irm "$Base/agent/install.ps1")) }

Write-Host '--- 1. arquivo trocado no servidor de download, com o SHA256SUMS trocado junto: recusa'
$files = Get-ChildItem (Join-Path $Layout 'releases\download') -Directory | Select-Object -First 1
$servedExe = Join-Path $files.FullName 'advisor-agent_windows_amd64.exe'
$servedSums = Join-Path $files.FullName 'SHA256SUMS'
$exeBytes = [IO.File]::ReadAllBytes($servedExe); $sumsText = [IO.File]::ReadAllText($servedSums)
$old = (Get-FileHash $servedExe -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllBytes($servedExe, $exeBytes + [byte[]](0))
$new = (Get-FileHash $servedExe -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText($servedSums, $sumsText.Replace($old, $new))
$message = ''
try { & (Get-Installer) -Token $token -Url $Base -DownloadUrl "$Base/releases" } catch { $message = $_.Exception.Message }
[IO.File]::WriteAllBytes($servedExe, $exeBytes); [IO.File]::WriteAllText($servedSums, $sumsText)
Confirm-That ($message -like '*nao e o arquivo desta versao*') "arquivo trocado recusado ($message)"
Confirm-That (-not (Test-Path $exe)) 'nada foi instalado'

Write-Host '--- 2. instalacao'
& (Get-Installer) -Token $token -Url $Base -DownloadUrl "$Base/releases"
$svc = Get-CimInstance Win32_Service -Filter "Name='AdvisorAgent'"
Confirm-That ($svc.State -eq 'Running') 'servico em execucao'
Confirm-That ($svc.StartName -eq 'NT SERVICE\AdvisorAgent') "conta virtual ($($svc.StartName))"
$allowed = 'S-1-5-18', 'S-1-5-32-544', (New-Object Security.Principal.NTAccount 'NT SERVICE\AdvisorAgent').Translate([Security.Principal.SecurityIdentifier]).Value
$identity = Join-Path $data 'data\identity.json'
Confirm-That (Test-Path $identity) 'credencial gravada'
$extra = @((Get-Acl $identity).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Where-Object { $allowed -notcontains $_ })
Confirm-That ($extra.Count -eq 0) "credencial so para SYSTEM, Administradores e o servico ($($extra -join ', '))"

Write-Host '--- 3. o servico conversa com a plataforma'
$state = $null
foreach ($i in 1..40) {
  $state = irm "$Base/estado"
  if ($state.heartbeats -gt 0) { break }
  Start-Sleep -Seconds 1
}
if ($state.heartbeats -eq 0) { Get-Content (Join-Path $data 'logs\advisor-agent.log') -ErrorAction SilentlyContinue }
Confirm-That ($state.enroll.os -eq 'windows') "registro como windows ($($state.enroll.osVersion))"
Confirm-That ($state.heartbeats -gt 0) 'heartbeat recebido'

Write-Host '--- 4. reinicio e reinstalacao por cima, sem token'
Restart-Service AdvisorAgent
Confirm-That ((Get-Service AdvisorAgent).Status -eq 'Running') 'servico volta depois de reiniciar'
& (Get-Installer) -Url $Base -DownloadUrl "$Base/releases"
Confirm-That ((Get-Service AdvisorAgent).Status -eq 'Running') 'reinstalacao mantem o registro'

Write-Host '--- 5. remocao'
& (Get-Installer) -Uninstall -Purge
Confirm-That (-not (Get-Service AdvisorAgent -ErrorAction SilentlyContinue)) 'servico removido'
Confirm-That (-not (Test-Path $exe)) 'programa removido'
Confirm-That (-not (Test-Path $data)) 'configuracao e credencial removidas'
Write-Host 'instalador Windows: tudo certo'
