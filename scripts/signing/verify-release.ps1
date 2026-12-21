# Verificação de assinatura Authenticode e de checksum dos artefatos do agente, do lado do
# instalador Windows (P-25, ADR-0006). FONTE ÚNICA: o sign-release.sh embute este código no
# install.ps1 publicado (no lugar da linha "# @advisor-verify-release@").
#
#   Test-AdvisorRelease -Mode <required|dev> -Publisher <Subject> -Directory <dir> -Files <nomes>
#
#   required  cada .exe/.ps1/.msi/.dll precisa de assinatura Authenticode VÁLIDA (cadeia até uma
#             raiz confiável do Windows), com carimbo de tempo, emitida exatamente para o editor
#             fixado em -Publisher, por certificado com EKU de assinatura de código
#             (1.3.6.1.5.5.7.3.3) e, se fixados, com o -Thumbprint e o -Issuer dados.
#             Qualquer falha lança exceção: FALHA FECHADO.
#   dev       MODO DE DESENVOLVIMENTO: assinatura NÃO verificada, aviso visível. Checksum continua.
#             Só vale com ADVISOR_ALLOW_DEV_SIGNING=1 no ambiente; sem ela, falha.
#
# Todo arquivo precisa constar do SHA256SUMS do mesmo diretório. Compatível com Windows
# PowerShell 5.1 e PowerShell 7. Não usa rede. As mensagens ficam sem acento de propósito: o
# Windows PowerShell 5.1 lê .ps1 sem BOM como ANSI e o install.ps1 chega por irm.

function Write-AdvisorDevBanner {
    $line = '#' * 80
    Write-Host $line -ForegroundColor Yellow
    Write-Host '#  MODO DE DESENVOLVIMENTO: a assinatura dos arquivos NAO foi verificada.' -ForegroundColor Yellow
    Write-Host '#  Use so na VM de testes. Em clientes a verificacao e obrigatoria.' -ForegroundColor Yellow
    Write-Host $line -ForegroundColor Yellow
}

function Test-AdvisorRelease {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Mode,
        [AllowEmptyString()][string]$Publisher = '',
        [Parameter(Mandatory = $true)][string]$Directory,
        [Parameter(Mandatory = $true)][string[]]$Files,
        # Opcionais, vazios hoje: fixam o certificado (thumbprint SHA-1) ou a AC emissora (Issuer
        # exato) quando o certificado de assinatura existir (P-25).
        [AllowEmptyString()][string]$Thumbprint = '',
        [AllowEmptyString()][string]$Issuer = ''
    )
    $ErrorActionPreference = 'Stop'
    $CodeSigningEku = '1.3.6.1.5.5.7.3.3'
    $Thumbprint = ($Thumbprint -replace '\s', '').ToUpperInvariant()
    if ($Thumbprint -and $Thumbprint -notmatch '^[0-9A-F]{40}$') {
        throw "Thumbprint fixado invalido: '$Thumbprint' (40 digitos hex)."
    }
    if ($Mode -ne 'required' -and $Mode -ne 'dev') {
        throw "Modo de assinatura desconhecido: '$Mode' (use required ou dev)."
    }
    if ($Mode -eq 'dev') {
        # Trava explicita tambem na instalacao: pacote de desenvolvimento nao instala em cliente.
        if ($env:ADVISOR_ALLOW_DEV_SIGNING -ne '1') {
            throw 'Pacote de desenvolvimento (sem assinatura): so instala com ADVISOR_ALLOW_DEV_SIGNING=1, na VM de testes. Nada foi instalado.'
        }
        Write-AdvisorDevBanner
    }

    $sumsPath = Join-Path $Directory 'SHA256SUMS'
    if (-not (Test-Path -LiteralPath $sumsPath -PathType Leaf)) {
        throw "Lista de checksums ausente: $sumsPath. Nada foi instalado."
    }
    $sums = @{}
    foreach ($line in [System.IO.File]::ReadAllLines($sumsPath)) {
        if ($line -match '^([0-9a-fA-F]{64}) [ *](.+)$') { $sums[$Matches[2]] = $Matches[1].ToLowerInvariant() }
    }

    if ($Mode -eq 'required') {
        if ([string]::IsNullOrWhiteSpace($Publisher)) {
            throw 'Este instalador nao tem o editor (certificado Authenticode) configurado. Nada foi instalado.'
        }
        $onWindows = ($PSVersionTable.PSEdition -eq 'Desktop') -or ($IsWindows -eq $true)
        if (-not $onWindows) { throw 'Verificacao Authenticode so e possivel no Windows.' }
    }

    foreach ($name in $Files) {
        $path = Join-Path $Directory $name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Arquivo ausente: $path. Nada foi instalado." }

        if ($Mode -eq 'required' -and $name -match '\.(exe|ps1|msi|dll)$') {
            $sig = Get-AuthenticodeSignature -LiteralPath $path
            if ($sig.Status -ne 'Valid') {
                throw "Assinatura Authenticode de $name invalida ou ausente ($($sig.Status)). Nada foi instalado."
            }
            $cert = $sig.SignerCertificate
            if ($cert.Subject -ne $Publisher) {
                throw "$name foi assinado por '$($cert.Subject)', e nao pelo editor esperado '$Publisher'. Nada foi instalado."
            }
            # O Subject sozinho nao basta: o certificado precisa ser de assinatura de codigo.
            $ekus = @(foreach ($ext in $cert.Extensions) {
                    if ($ext -is [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]) {
                        foreach ($oid in $ext.EnhancedKeyUsages) { $oid.Value }
                    }
                })
            if ($ekus -notcontains $CodeSigningEku) {
                throw "O certificado que assinou $name nao e de assinatura de codigo (EKU $CodeSigningEku ausente). Nada foi instalado."
            }
            if ($Thumbprint -and $cert.Thumbprint -ne $Thumbprint) {
                throw "$name foi assinado pelo certificado $($cert.Thumbprint), e nao pelo fixado ($Thumbprint). Nada foi instalado."
            }
            if ($Issuer -and $cert.Issuer -ne $Issuer) {
                throw "O certificado que assinou $name foi emitido por '$($cert.Issuer)', e nao pela AC esperada '$Issuer'. Nada foi instalado."
            }
            if ($null -eq $sig.TimeStamperCertificate) {
                throw "$name nao tem carimbo de tempo na assinatura. Nada foi instalado."
            }
        }

        if (-not $sums.ContainsKey($name)) { throw "$name nao consta do SHA256SUMS. Nada foi instalado." }
        $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $sums[$name]) {
            throw "Checksum de $name nao confere (esperado $($sums[$name]), obtido $actual). Nada foi instalado."
        }
    }

    if ($Mode -eq 'required') {
        Write-Host "Assinaturas Authenticode e checksums conferidos (editor: $Publisher)."
    } else {
        Write-Host 'Checksums conferidos; assinatura NAO verificada (modo de desenvolvimento).'
    }
}

# @fim-embutivel@ — o sign-release.sh embute no install.ps1 só o que vem ANTES desta linha.
