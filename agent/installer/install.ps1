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
       e recusa instalar. Build de desenvolvimento (ADVISOR_SIGNING_MODE=dev com
       ADVISOR_ALLOW_DEV_SIGNING=1 no build E na instalacao) confere so o checksum, mostra a
       faixa "MODO DE DESENVOLVIMENTO" e so instala de file:, localhost ou *.localhost;
       depois confere a versao que o proprio .exe verificado informa (-version): recusa versao
       mais antiga que a deste instalador ou, com -Version, diferente da pedida (P-31).
       Versao de TESTE (D-24, sem certificado Authenticode): em vez da assinatura do Windows,
       confere o SHA-256 do .exe gravado NESTE script pelo build, mostra a faixa "VERSAO DE
       TESTE" e so instala a propria versao;
    3. instala em "%ProgramFiles%\AdvisorAgent" e cria o servico AdvisorAgent com a conta
       virtual "NT SERVICE\AdvisorAgent" (sem senha, sem privilegio de administrador);
    4. restringe "%ProgramData%\AdvisorAgent" (configuracao, credencial, buffer e logs) a SYSTEM,
       Administradores e a conta do servico: toma a posse, zera as ACLs, recusa links e
       arquivos criados por outra conta (pasta criada antes da instalacao) e confere com Get-Acl;
    5. faz o enroll com o token de uso unico (a credencial fica em
       "%ProgramData%\AdvisorAgent\data\identity.json");
    6. configura reinicio automatico em caso de falha e inicia o servico.

  O token tambem pode vir de $env:ADVISOR_AGENT_ENROLLMENT_TOKEN. Ele nunca e gravado em disco
  nem exibido, e vai para o enroll por variavel de ambiente. Atencao: no comando gerado no app
  (-Token ...) ele fica no historico do PowerShell (PSReadLine) e em logs de linha de comando,
  se o servidor os grava; por isso e de uso unico e vale 15 minutos. Quem automatiza deve
  preferir a variavel de ambiente.

  Este script roda dentro de um scriptblock na sessao do usuario: erros usam throw, nunca exit
  (exit fecharia a janela do PowerShell).

.PARAMETER Token
  Token de uso unico gerado no app (obrigatorio na primeira instalacao).
.PARAMETER Url
  Endereco da plataforma (https; http so para localhost/*.localhost).
.PARAMETER Version
  Versao do agente (padrao: latest).
.PARAMETER DownloadUrl
  Onde estao os binarios, no formato do GitHub Releases (https://github.com/<dono>/<repo>/releases;
  padrao: gravado no build do pacote).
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
# Versao com que este instalador foi gerado (build-release.sh): a minima aceita (P-31, requisito 3).
$AdvisorReleaseVersion = '__ADVISOR_RELEASE_VERSION__'

# Verificacao de assinatura (ADR-0006 secao 4): o scripts/signing/sign-release.sh troca as linhas
# de constantes e poe o codigo de verificacao no lugar do marcador. Nao ha parametro para
# desligar: o modo vem do build, nunca da linha de comando; o ambiente so pode TRAVAR (build de
# desenvolvimento exige ADVISOR_ALLOW_DEV_SIGNING=1). Thumbprint e emissor sao opcionais
# (vazios ate o certificado existir, P-25).
$AdvisorReleaseSigning = 'required'  # @advisor-signing-mode@
$AdvisorPublisher = ''               # @advisor-authenticode-publisher@
$AdvisorPublisherThumbprint = ''     # @advisor-authenticode-thumbprint@
$AdvisorPublisherIssuer = ''         # @advisor-authenticode-issuer@
$AdvisorExeSha256 = ''               # @advisor-exe-sha256@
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

# Baixa por HTTP(S) seguindo redirecionamentos a mao: o GitHub Releases manda para
# objects/release-assets.githubusercontent.com, e cada salto precisa ser https (o .NET Framework
# do PowerShell 5.1 seguiria tambem para http). No maximo 5 saltos.
function Save-HttpsFile([string]$Uri, [string]$Destination) {
  $target = [Uri]$Uri
  for ($hop = 0; $hop -le 5; $hop++) {
    $req = [Net.HttpWebRequest]::Create($target)
    $req.AllowAutoRedirect = $false
    $req.UserAgent = 'advisor-agent-installer'
    try { $resp = $req.GetResponse() } catch [Net.WebException] {
      $resp = $_.Exception.Response
      if (-not $resp) { throw }
    }
    try {
      $code = [int]$resp.StatusCode
      if ($code -ge 300 -and $code -lt 400) {
        $location = $resp.Headers['Location']
        if (-not $location) { throw "redirecionamento sem destino em $($target.Host)" }
        $next = New-Object Uri -ArgumentList $target, $location
        if ($next.Scheme -ne 'https') { throw "redirecionamento recusado (so https): $($next.Scheme)://$($next.Host)" }
        $target = $next
        continue
      }
      if ($code -ne 200) { throw "HTTP $code em $($target.Host)" }
      $in = $resp.GetResponseStream()
      $out = [IO.File]::Create($Destination)
      try { $in.CopyTo($out) } finally { $out.Dispose(); $in.Dispose() }
      return
    } finally { $resp.Close() }
  }
  throw "redirecionamentos demais a partir de $Uri"
}

function Invoke-Sc([string[]]$Arguments) {
  $out = & sc.exe @Arguments
  if ($LASTEXITCODE -ne 0) { Stop-Install "sc.exe $($Arguments[0]) falhou: $out" }
}

# --- permissoes de %ProgramData%\AdvisorAgent ----------------------------------------------------
# Qualquer usuario pode criar pastas em %ProgramData%. Quem criar AdvisorAgent antes da instalacao
# fica dono dela (e pode mudar a ACL quando quiser) e pode deixar ACEs explicitas que
# "icacls /grant:r" nao remove; a credencial (data\identity.json) herdaria esse acesso. Por isso o
# instalador toma a posse, zera as ACLs, recusa conteudo de outra conta e confere o resultado.
$SidSystem = 'S-1-5-18'
$SidAdmins = 'S-1-5-32-544'

function Get-ServiceSid([string]$Name) {
  # SID da conta virtual "NT SERVICE\<nome>": S-1-5-80- seguido do SHA-1 do nome em maiusculas
  # (UTF-16LE) em 5 inteiros. E o mesmo de "sc.exe showsid", cuja saida e traduzida.
  $sha1 = [Security.Cryptography.SHA1]::Create()
  $hash = $sha1.ComputeHash([Text.Encoding]::Unicode.GetBytes($Name.ToUpperInvariant()))
  $parts = foreach ($i in 0..4) { [BitConverter]::ToUInt32($hash, $i * 4) }
  'S-1-5-80-' + ($parts -join '-')
}

function Test-ReparsePoint($Item) { [bool]($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) }

function Get-DataTree([string]$Path) {
  # Tudo abaixo de $Path, sem entrar em links (junction/symlink); erro de leitura interrompe.
  foreach ($i in @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop)) {
    $i
    if ($i.PSIsContainer -and -not (Test-ReparsePoint $i)) { Get-DataTree $i.FullName }
  }
}

function Get-OwnerSid([string]$Path) {
  try { (Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { '' }
}

function Get-AclProblem([string]$Path, [string[]]$Allowed) {
  # Contas fora de $Allowed no dono ou em qualquer ACE (explicita ou herdada) de $Path.
  try { $acl = Get-Acl -LiteralPath $Path } catch { return "${Path}: ACL ilegivel" }
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($Allowed -notcontains $owner) { "${Path}: dono $owner" }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    $sid = $rule.IdentityReference.Value
    if ($Allowed -notcontains $sid) { "${Path}: acesso de $sid" }
  }
}

function Invoke-Icacls([string[]]$Arguments) {
  # Sem /C: o primeiro erro interrompe e a instalacao falha.
  $out = & icacls.exe @Arguments /Q 2>&1
  if ($LASTEXITCODE -ne 0) { Stop-Install "icacls $($Arguments -join ' ') falhou: $out" }
}

function Protect-DataRoot([string]$Root, [string[]]$Writable, [string]$ServiceSid) {
  $allowed = @($SidSystem, $SidAdmins, $ServiceSid)
  $how = "remova a pasta $Root (se o Windows negar acesso, assuma a posse com takeown /f `"$Root`" /r) e rode o instalador de novo"

  if (Test-Path -LiteralPath $Root) {
    if (Test-ReparsePoint (Get-Item -LiteralPath $Root -Force)) { Stop-Install "$Root e um link (junction ou symlink), nao uma pasta; $how" }
  } else {
    New-Item -ItemType Directory -Path $Root | Out-Null
  }
  $rootTrusted = $allowed -contains (Get-OwnerSid $Root)

  # 1. A raiz primeiro (/L: age no proprio item, nunca no destino de um link): dono Administradores
  #    e so SYSTEM e Administradores na ACL. Daqui em diante ninguem mais cria nada nela.
  Invoke-Icacls @($Root, '/setowner', "*$SidAdmins", '/L')
  Invoke-Icacls @($Root, '/reset', '/L')
  Invoke-Icacls @($Root, '/inheritance:r', '/grant:r', "*${SidSystem}:(OI)(CI)F", '/grant:r', "*${SidAdmins}:(OI)(CI)F", '/L')
  if (Test-ReparsePoint (Get-Item -LiteralPath $Root -Force)) { Stop-Install "$Root virou um link durante a instalacao; $how" }

  # 2. O que ja havia dentro: nenhum link e nenhum arquivo de outra conta (poderia ter sido
  #    plantado: configuracao com outro dataDir, credencial de outro agente, buffer forjado).
  try { $items = @(Get-DataTree $Root) } catch { Stop-Install "nao foi possivel ler o conteudo de ${Root}: $($_.Exception.Message); $how" }
  $links = @($items | Where-Object { Test-ReparsePoint $_ })
  if ($links.Count) { Stop-Install "$Root contem links (junction ou symlink): $(($links | ForEach-Object FullName) -join ', '); $how" }
  $foreign = @($items | Where-Object { $allowed -notcontains (Get-OwnerSid $_.FullName) })
  $foreignPaths = @($foreign | ForEach-Object FullName)
  $suspect = @(foreach ($i in $items) {
      $p = $i.FullName
      $inForeignDir = @($foreignPaths | Where-Object { $p.StartsWith($_ + '\') }).Count -gt 0
      $isFile = -not $i.PSIsContainer
      # Arquivo de outra conta, qualquer coisa dentro de pasta de outra conta, ou qualquer arquivo
      # se a propria raiz era de outra conta.
      if ($inForeignDir -or ($isFile -and (-not $rootTrusted -or $foreignPaths -contains $p))) { $p }
    })
  if ($suspect.Count) { Stop-Install "$Root tem conteudo criado por outra conta: $($suspect -join ', '); $how" }
  # Pastas vazias de outra conta (alguem se adiantou a instalacao): removidas; sao recriadas abaixo.
  foreach ($d in @($foreign | Sort-Object { $_.FullName.Length } -Descending)) {
    Remove-Item -LiteralPath $d.FullName -Recurse -Force -ErrorAction Stop
  }

  # 3. Pastas do agente; dono e ACL de tudo abaixo da raiz zerados (so heranca da raiz). A raiz
  #    nao passa por /reset: voltaria a herdar de %ProgramData%, que deixa qualquer um criar pastas.
  foreach ($d in $Writable) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  foreach ($child in @(Get-ChildItem -LiteralPath $Root -Force -ErrorAction Stop)) {
    Invoke-Icacls @($child.FullName, '/setowner', "*$SidAdmins", '/T', '/L')
    Invoke-Icacls @($child.FullName, '/reset', '/T', '/L')
  }
  # Conta do servico: leitura na raiz (configuracao), modificacao em dados e logs.
  Invoke-Icacls @($Root, '/grant:r', "*${ServiceSid}:(OI)(CI)RX", '/L')
  foreach ($d in $Writable) { Invoke-Icacls @($d, '/grant:r', "*${ServiceSid}:(OI)(CI)M", '/L') }

  # 4. Confere: so SYSTEM, Administradores e a conta do servico, como dono ou em qualquer ACE.
  $paths = @($Root) + @(Get-DataTree $Root | ForEach-Object FullName)
  $problems = @(foreach ($p in $paths) { Get-AclProblem $p $allowed })
  if ($problems.Count) { Stop-Install "permissoes inesperadas em ${Root}: $($problems -join '; ')" }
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
    if (Test-Path -LiteralPath $DataRoot) {
      # No Windows PowerShell 5.1, Remove-Item -Recurse numa junction apaga o conteudo do DESTINO.
      # Link no lugar da pasta: remove so o link. Link dentro dela: recusa.
      if (Test-ReparsePoint (Get-Item -LiteralPath $DataRoot -Force)) {
        [IO.Directory]::Delete($DataRoot, $false)
      } else {
        $links = @(Get-DataTree $DataRoot | Where-Object { Test-ReparsePoint $_ })
        if ($links.Count) { Stop-Install "$DataRoot contem links (junction ou symlink): $(($links | ForEach-Object FullName) -join ', '); remova-os e rode de novo" }
        Remove-Item -LiteralPath $DataRoot -Recurse -Force
      }
    }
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
# Build de desenvolvimento (sem assinatura) so instala da propria maquina, nunca de um servidor.
if ($AdvisorReleaseSigning -eq 'dev' -and -not $DownloadUrl.StartsWith('file:')) {
  $devHost = ([Uri]$DownloadUrl).Host.ToLowerInvariant()
  if (-not ($devHost -eq 'localhost' -or $devHost.EndsWith('.localhost'))) {
    Stop-Install 'pacote de desenvolvimento (sem assinatura) so instala de file:, localhost ou *.localhost'
  }
}

# Versao de teste (sem certificado): o SHA-256 gravado neste script so vale para um binario.
if ($AdvisorReleaseSigning -eq 'teste') {
  if ($Version -ne 'latest' -and $Version -ne $AdvisorReleaseVersion) {
    Stop-Install "este instalador de teste so instala a versao $AdvisorReleaseVersion"
  }
  $Version = $AdvisorReleaseVersion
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
  # Formato do GitHub Releases (D-15), com -DownloadUrl = https://github.com/<dono>/<repo>/releases:
  # <base>/download/v<versao>/<arquivo> ou <base>/latest/download/<arquivo>.
  if ($Version -eq 'latest') { $releasePath = 'latest/download' } else { $releasePath = "download/v$Version" }
  function Get-ReleaseFile([string]$Name, [string]$Destination) {
    $src = "$DownloadUrl/$releasePath/$Name"
    if ($src.StartsWith('file:')) {
      Copy-Item -LiteralPath ([Uri]$src).LocalPath -Destination $Destination
    } else {
      Save-HttpsFile $src $Destination
    }
  }
  Write-Step "baixando o agente ($Version, windows/amd64)"
  try { Get-ReleaseFile 'SHA256SUMS' (Join-Path $tmp 'SHA256SUMS') } catch { Stop-Install "nao foi possivel baixar SHA256SUMS de $DownloadUrl" }
  try { Get-ReleaseFile $name (Join-Path $tmp $name) } catch { Stop-Install "nao foi possivel baixar $name" }

  if (-not (Get-Command Test-AdvisorRelease -ErrorAction SilentlyContinue)) {
    Stop-Install 'este install.ps1 nao passou pelo build de distribuicao (sem editor nem verificacao de assinatura); nada foi instalado. Use o comando gerado no app'
  }
  try {
    Test-AdvisorRelease -Mode $AdvisorReleaseSigning -Publisher $AdvisorPublisher -Thumbprint $AdvisorPublisherThumbprint -Issuer $AdvisorPublisherIssuer -ExeSha256 $AdvisorExeSha256 -Directory $tmp -Files @($name)
  } catch {
    Stop-Install "verificacao de integridade falhou: $($_.Exception.Message)"
  }
  # Versao informada pelo proprio .exe, ja verificado acima (P-31, requisito 3).
  # E a primeira execucao do arquivo: se o Windows for barrar, e aqui.
  try {
    $reported = (& (Join-Path $tmp $name) -version 2>$null | Select-Object -First 1)
  } catch {
    Stop-Install "o Windows nao deixou executar o agente: $($_.Exception.Message) Causas comuns: antivirus, Smart App Control ou politica da empresa (AppLocker, WDAC). Nada foi instalado; nao desligue a protecao, fale com quem administra o servidor"
  }
  try {
    $reported = ([string]$reported).Trim() -replace '^advisor-agent\s+', ''
    Test-AdvisorMinVersion -Version $reported -Minimum $AdvisorReleaseVersion -Wanted $Version
  } catch {
    Stop-Install "versao recusada: $($_.Exception.Message)"
  }

  # --- binario, servico e permissoes ----------------------------------------------------------
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($svc -and $svc.Status -ne 'Stopped') { Stop-Service -Name $ServiceName -Force }
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Copy-Item -LiteralPath (Join-Path $tmp $name) -Destination $Exe -Force

  $binPath = "`"$Exe`" -config `"$Config`""
  # O caminho tem aspas (espaco em "Program Files"), e o Windows PowerShell 5.1 as perde ao chamar
  # sc.exe: quem grava o binPath e o New-Service ou o CIM. Conta e inicio vao pelo sc.exe, sem aspas.
  if (-not $svc) {
    New-Service -Name $ServiceName -BinaryPathName $binPath -DisplayName 'AI Database Advisor Agent' -StartupType Manual | Out-Null
    Write-Step "servico $ServiceName criado (conta virtual $ServiceAccount)"
  } else {
    $change = Invoke-CimMethod -Query "SELECT * FROM Win32_Service WHERE Name='$ServiceName'" -MethodName Change -Arguments @{ PathName = $binPath }
    if ($change.ReturnValue -ne 0) { Stop-Install "nao foi possivel atualizar o servico $ServiceName (codigo $($change.ReturnValue))" }
  }
  Invoke-Sc @('config', $ServiceName, 'start=', 'delayed-auto', 'obj=', $ServiceAccount)
  Invoke-Sc @('description', $ServiceName, 'Agente local do AI Database Advisor: coleta metricas com usuario somente leitura e envia por HTTPS de saida.')
  # Reinicia apos falha (10 s, 10 s, 60 s); zera a contagem depois de um dia.
  Invoke-Sc @('failure', $ServiceName, 'reset=', '86400', 'actions=', 'restart/10000/restart/10000/restart/60000')
  Invoke-Sc @('failureflag', $ServiceName, '1')

  # So SYSTEM, Administradores e a conta do servico (configuracao so leitura), conferido no fim.
  Protect-DataRoot -Root $DataRoot -Writable @($DataDir, $LogDir) -ServiceSid (Get-ServiceSid $ServiceName)
  Write-Step "$DataRoot restrito a SYSTEM, Administradores e $ServiceAccount"

  if (-not (Test-Path $Config)) {
    $cfg = [ordered]@{ platformUrl = $Url; dataDir = $DataDir } | ConvertTo-Json
    [IO.File]::WriteAllText($Config, $cfg, (New-Object Text.UTF8Encoding($false)))
    Write-Step "configuracao criada em $Config"
  } else {
    try { $existing = Get-Content -Raw -LiteralPath $Config | ConvertFrom-Json } catch { Stop-Install "$Config ilegivel; corrija o arquivo ou rode -Uninstall -Purge antes" }
    if ($Url -and $existing.platformUrl -ne $Url) { Stop-Install "$Config ja existe com outro platformUrl ($($existing.platformUrl)); ajuste o arquivo ou rode -Uninstall -Purge antes" }
    # A credencial e o buffer so ficam protegidos no diretorio padrao (ACL acima): outro dataDir
    # levaria identity.json para fora dele.
    $existingDataDir = [string]$existing.dataDir
    if (-not $existingDataDir -or ([IO.Path]::GetFullPath($existingDataDir).TrimEnd('\') -ne [IO.Path]::GetFullPath($DataDir).TrimEnd('\'))) {
      Stop-Install "$Config ja existe com dataDir '$existingDataDir', fora do diretorio protegido $DataDir; ajuste o arquivo ou rode -Uninstall -Purge antes"
    }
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
