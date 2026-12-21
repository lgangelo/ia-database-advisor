<#
.SYNOPSIS
  Instalador do agente do AI Database Advisor para Windows (E09-20).

.DESCRIPTION
  Uso (comando gerado no app, em "Servidores e agentes", num PowerShell como Administrador):
    & ([scriptblock]::Create((irm <base>/install.ps1))) -Token aet_... -Url https://app.exemplo.com.br

  O que faz, nesta ordem:
    1. baixa advisor-agent_windows_amd64.exe e o SHA256SUMS;
    2. confere a assinatura Authenticode (valida, com carimbo de tempo, do editor FIXADO neste
       script) e o SHA-256 (P-25, ADR-0006). Falha fechado: o install.ps1 do repositorio nao tem o
       editor nem o codigo de verificacao (o build os embute com scripts/signing/sign-release.sh)
       e recusa instalar. Build de desenvolvimento (ADVISOR_SIGNING_MODE=dev) confere so o
       checksum e mostra a faixa "MODO DE DESENVOLVIMENTO";
    3. instala em "%ProgramFiles%\AdvisorAgent" e cria o servico AdvisorAgent com a conta
       virtual "NT SERVICE\AdvisorAgent" (sem senha, sem privilegio de administrador);
    4. restringe "%ProgramData%\AdvisorAgent" (configuracao, credencial, buffer e logs) a SYSTEM,
       Administradores e a conta do servico;
    5. faz o enroll com o token de uso unico (a credencial fica em
       "%ProgramData%\AdvisorAgent\data\identity.json");
    6. configura reinicio automatico em caso de falha e inicia o servico.

  O token tambem pode vir de $env:ADVISOR_AGENT_ENROLLMENT_TOKEN. Ele nunca e gravado em disco
  nem exibido; vai para o enroll por variavel de ambiente (fora da linha de comando).

  Este script roda dentro de um scriptblock na sessao do usuario: erros usam throw, nunca exit
  (exit fecharia a janela do PowerShell).

.PARAMETER Token
  Token de uso unico gerado no app (obrigatorio na primeira instalacao).
.PARAMETER Url
  Endereco da plataforma (https; http so para localhost/*.localhost).
.PARAMETER Version
  Versao do agente (padrao: latest).
.PARAMETER DownloadUrl
  Onde estao os binarios (padrao: gravado no build do pacote).
.PARAMETER NoStart
  Instala e registra, mas nao inicia o servico.
.PARAMETER Uninstall
  Para e remove o servico e o binario (mantem %ProgramData%\AdvisorAgent, salvo com -Purge).
.PARAMETER Purge
  Com -Uninstall: remove tambem configuracao, credencial, buffer e logs.
#>
[CmdletBinding()]
param(
  [string]$Token = $env:ADVISOR_AGENT_ENROLLMENT_TOKEN,
  [string]$Url = '',
  [string]$Version = 'latest',
  [string]$DownloadUrl = '',
  [switch]$NoStart,
  [switch]$Uninstall,
  [switch]$Purge
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Trocado pelo build do pacote (agent/installer/build-release.sh); vazio = exige -DownloadUrl.
$DefaultDownloadUrl = '__ADVISOR_DOWNLOAD_URL__'

# Verificacao de assinatura (ADR-0006 secao 4): o scripts/signing/sign-release.sh troca as duas
# linhas de constantes e poe o codigo de verificacao no lugar do marcador. Nao ha parametro para
# desligar: o modo vem do build, nunca do ambiente nem da linha de comando.
$AdvisorReleaseSigning = 'required'  # @advisor-signing-mode@
$AdvisorPublisher = ''               # @advisor-authenticode-publisher@
# @advisor-verify-release@

$ServiceName = 'AdvisorAgent'
$ServiceAccount = "NT SERVICE\$ServiceName"
$InstallDir = Join-Path $env:ProgramFiles 'AdvisorAgent'
$Exe = Join-Path $InstallDir 'advisor-agent.exe'
$DataRoot = Join-Path $env:ProgramData 'AdvisorAgent'
$Config = Join-Path $DataRoot 'agent.json'
$DataDir = Join-Path $DataRoot 'data'
$LogDir = Join-Path $DataRoot 'logs'

function Write-Step([string]$Message) { Write-Host "==> $Message" }
function Write-Aviso([string]$Message) { Write-Warning $Message }
function Stop-Install([string]$Message) { throw "ERRO: $Message" }

function Test-PlatformUrl([string]$Value) {
  try { $u = [Uri]$Value } catch { return $false }
  if (-not $u.IsAbsoluteUri) { return $false }
  if ($u.Scheme -eq 'https') { return $true }
  if ($u.Scheme -eq 'http') {
    $h = $u.Host.ToLowerInvariant()
    return ($h -eq 'localhost' -or $h.EndsWith('.localhost') -or $h -eq '127.0.0.1')
  }
  return $false
}

function Invoke-Sc([string[]]$Arguments) {
  $out = & sc.exe @Arguments
  if ($LASTEXITCODE -ne 0) { Stop-Install "sc.exe $($Arguments[0]) falhou: $out" }
}

# --- pre-requisitos ---------------------------------------------------------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Stop-Install 'abra o PowerShell como Administrador'
}

if ($Uninstall) {
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($svc) {
    if ($svc.Status -ne 'Stopped') { Stop-Service -Name $ServiceName -Force }
    Invoke-Sc @('delete', $ServiceName)
  }
  if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir }
  if ($Purge) {
    if (Test-Path $DataRoot) { Remove-Item -Recurse -Force $DataRoot }
    Write-Step 'configuracao, credencial, buffer e logs removidos'
  } else {
    Write-Step "mantido: $DataRoot (use -Purge para remover)"
  }
  Write-Step 'agente removido'
  return
}

if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
  Stop-Install "arquitetura nao suportada: $($env:PROCESSOR_ARCHITECTURE) (suportada: AMD64)"
}
if ($Version -notmatch '^(latest|\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?)$') { Stop-Install "versao invalida: $Version" }

if (-not $DownloadUrl) {
  $DownloadUrl = $DefaultDownloadUrl
  if (-not $DownloadUrl -or $DownloadUrl -like '__*__') { Stop-Install 'pacote sem endereco de download; informe -DownloadUrl' }
}
$DownloadUrl = $DownloadUrl.TrimEnd('/')
if (-not (Test-PlatformUrl $DownloadUrl) -and -not $DownloadUrl.StartsWith('file:')) {
  Stop-Install '-DownloadUrl precisa ser https (ou file:)'
}

$identityExists = Test-Path (Join-Path $DataDir 'identity.json')
if (-not $identityExists -and -not $Token) { Stop-Install 'informe -Token (gerado no app, em Servidores e agentes)' }
if ($Token -and $Token -notmatch '^aet_[A-Za-z0-9_-]{43}$') { Stop-Install 'token em formato invalido; copie o comando de novo no app' }
if ($Url) {
  $Url = $Url.TrimEnd('/')
  if (-not (Test-PlatformUrl $Url)) { Stop-Install '-Url precisa ser https (http so para localhost)' }
} elseif (-not (Test-Path $Config)) {
  Stop-Install 'informe -Url (endereco da plataforma)'
}

# Windows PowerShell 5.1 ainda pode negociar TLS 1.0 por padrao.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# --- download e verificacao -------------------------------------------------------------------
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("advisor-agent-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $name = 'advisor-agent_windows_amd64.exe'
  function Get-ReleaseFile([string]$Relative, [string]$Destination) {
    $src = "$DownloadUrl/agent/$Version/$Relative"
    if ($src.StartsWith('file:')) {
      Copy-Item -LiteralPath ([Uri]$src).LocalPath -Destination $Destination
    } else {
      Invoke-WebRequest -UseBasicParsing -Uri $src -OutFile $Destination
    }
  }
  Write-Step "baixando o agente ($Version, windows/amd64)"
  try { Get-ReleaseFile 'SHA256SUMS' (Join-Path $tmp 'SHA256SUMS') } catch { Stop-Install "nao foi possivel baixar SHA256SUMS de $DownloadUrl" }
  try { Get-ReleaseFile $name (Join-Path $tmp $name) } catch { Stop-Install "nao foi possivel baixar $name" }

  if (-not (Get-Command Test-AdvisorRelease -ErrorAction SilentlyContinue)) {
    Stop-Install 'este install.ps1 nao passou pelo build de distribuicao (sem editor nem verificacao de assinatura); nada foi instalado. Use o comando gerado no app'
  }
  try {
    Test-AdvisorRelease -Mode $AdvisorReleaseSigning -Publisher $AdvisorPublisher -Directory $tmp -Files @($name)
  } catch {
    Stop-Install "verificacao de integridade falhou: $($_.Exception.Message)"
  }

  # --- binario, servico e permissoes ----------------------------------------------------------
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($svc -and $svc.Status -ne 'Stopped') { Stop-Service -Name $ServiceName -Force }
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Copy-Item -LiteralPath (Join-Path $tmp $name) -Destination $Exe -Force

  $binPath = "`"$Exe`" -config `"$Config`""
  if (-not $svc) {
    Invoke-Sc @('create', $ServiceName, 'binPath=', $binPath, 'start=', 'delayed-auto', 'obj=', $ServiceAccount, 'DisplayName=', 'AI Database Advisor Agent')
    Write-Step "servico $ServiceName criado (conta virtual $ServiceAccount)"
  } else {
    Invoke-Sc @('config', $ServiceName, 'binPath=', $binPath, 'start=', 'delayed-auto', 'obj=', $ServiceAccount)
  }
  Invoke-Sc @('description', $ServiceName, 'Agente local do AI Database Advisor: coleta metricas com usuario somente leitura e envia por HTTPS de saida.')
  # Reinicia apos falha (10 s, 10 s, 60 s); zera a contagem depois de um dia.
  Invoke-Sc @('failure', $ServiceName, 'reset=', '86400', 'actions=', 'restart/10000/restart/10000/restart/60000')
  Invoke-Sc @('failureflag', $ServiceName, '1')

  foreach ($d in @($DataRoot, $DataDir, $LogDir)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  # Sem heranca: so SYSTEM, Administradores e a conta do servico (configuracao so leitura).
  $grant = @('/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '/grant:r', '*S-1-5-32-544:(OI)(CI)F')
  & icacls.exe $DataRoot @grant /grant:r "${ServiceAccount}:(OI)(CI)RX" /T /C /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-Install "icacls falhou em $DataRoot" }
  foreach ($d in @($DataDir, $LogDir)) {
    & icacls.exe $d /grant:r "${ServiceAccount}:(OI)(CI)M" /T /C /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { Stop-Install "icacls falhou em $d" }
  }

  if (-not (Test-Path $Config)) {
    $cfg = [ordered]@{ platformUrl = $Url; dataDir = $DataDir } | ConvertTo-Json
    [IO.File]::WriteAllText($Config, $cfg, (New-Object Text.UTF8Encoding($false)))
    Write-Step "configuracao criada em $Config"
  } elseif ($Url) {
    $current = (Get-Content -Raw $Config | ConvertFrom-Json).platformUrl
    if ($current -ne $Url) { Stop-Install "$Config ja existe com outro platformUrl ($current); ajuste o arquivo ou rode -Uninstall -Purge antes" }
  }
  & $Exe -check-config -config $Config | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-Install "configuracao invalida em $Config" }

  # --- enroll ---------------------------------------------------------------------------------
  if ($Token) {
    Write-Step 'registrando o agente na plataforma'
    $env:ADVISOR_AGENT_ENROLLMENT_TOKEN = $Token
    try {
      & $Exe enroll -config $Config
      $code = $LASTEXITCODE
    } finally {
      Remove-Item Env:\ADVISOR_AGENT_ENROLLMENT_TOKEN -ErrorAction SilentlyContinue
      $Token = $null
    }
    if ($code -ne 0) { Stop-Install 'enroll falhou (token expirado ou ja usado? gere um comando novo no app)' }
  } else {
    Write-Step "credencial existente mantida ($DataDir\identity.json)"
  }

  # --- inicio ---------------------------------------------------------------------------------
  if ($NoStart) {
    Write-Step "para iniciar: Start-Service $ServiceName"
  } else {
    Start-Service -Name $ServiceName
    Start-Sleep -Seconds 2
    if ((Get-Service -Name $ServiceName).Status -ne 'Running') {
      Stop-Install "o servico nao ficou em execucao; veja $LogDir\advisor-agent.log"
    }
    Write-Step "servico $ServiceName em execucao. Log: $LogDir\advisor-agent.log"
  }
  Write-Step 'instalacao concluida. O servidor aparece como online no app em ate 1 minuto.'
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
