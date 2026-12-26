// Verificações do instalador Windows (E09-20). Onde houver PowerShell, o script passa pelo
// parser; a instalação de verdade (serviço, conta virtual) precisa de um Windows Server.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(import.meta.url), '..', '..');
const file = join(root, 'agent', 'installer', 'install.ps1');
const ps1 = readFileSync(file, 'utf8');

const shell = ['pwsh', 'powershell'].find(
  (c) => spawnSync(c, ['-NoProfile', '-Command', '1'], { encoding: 'utf8' }).status === 0,
);

describe('agent/installer/install.ps1', () => {
  it('aceita os parâmetros do comando gerado no app (-Token, -Url)', () => {
    expect(ps1).toMatch(/\[string\]\$Token\b/);
    expect(ps1).toMatch(/\[string\]\$Url\b/);
  });

  it('é ASCII puro (Windows PowerShell 5.1 lê sem BOM como ANSI)', () => {
    expect(/[^\x00-\x7f]/.test(ps1)).toBe(false);
  });

  it('nunca usa exit: roda num scriptblock na sessão do usuário', () => {
    expect(ps1).not.toMatch(/^\s*exit\b/m);
  });

  it('serviço com conta virtual e permissões restritas', () => {
    expect(ps1).toContain('NT SERVICE\\$ServiceName');
    expect(ps1).toContain("'obj=', $ServiceAccount");
    expect(ps1).toContain('/inheritance:r');
    expect(ps1).toContain("'failure', $ServiceName");
  });

  it('verificação de assinatura pelo contrato do ADR-0006 (falha fechado)', () => {
    expect(ps1).toMatch(/^\$AdvisorReleaseSigning = 'required' +# @advisor-signing-mode@$/m);
    expect(ps1).toMatch(/^\$AdvisorPublisher = '' +# @advisor-authenticode-publisher@$/m);
    expect(ps1).toMatch(/^# @advisor-verify-release@$/m);
    expect(ps1).toContain(
      'Test-AdvisorRelease -Mode $AdvisorReleaseSigning -Publisher $AdvisorPublisher -Thumbprint $AdvisorPublisherThumbprint -Issuer $AdvisorPublisherIssuer -ExeSha256 $AdvisorExeSha256 -Directory $tmp -Files @($name)',
    );
    expect(ps1).toContain('Get-Command Test-AdvisorRelease');
    expect(ps1).not.toMatch(/RequireSignature|ExpectedSigner/);
  });

  it('token só por variável de ambiente, removida depois do enroll', () => {
    expect(ps1).toContain('$env:ADVISOR_AGENT_ENROLLMENT_TOKEN = $Token');
    expect(ps1).toContain('Remove-Item Env:\\ADVISOR_AGENT_ENROLLMENT_TOKEN');
    expect(ps1).not.toMatch(/enroll[^\n]*-token/i);
  });

  it('ProgramData: toma a posse, zera ACLs, recusa conteúdo de outra conta e confere com Get-Acl', () => {
    expect(ps1).toContain('\'/setowner\', "*$SidAdmins"');
    expect(ps1).toContain("'/reset'");
    expect(ps1).toContain('Get-AclProblem');
    expect(ps1).toContain('permissoes inesperadas em');
    expect(ps1).toContain('tem conteudo criado por outra conta');
    expect(ps1).toContain('Protect-DataRoot -Root $DataRoot');
    // Sem /C: erro de icacls interrompe a instalação.
    expect(ps1).not.toMatch(/icacls[^\n]*\/C\b/);
    // Purge não segue junction (no PowerShell 5.1, Remove-Item -Recurse apagaria o destino).
    expect(ps1).toContain('[IO.Directory]::Delete($DataRoot, $false)');
  });

  it('agent.json existente só é aceito com o dataDir protegido', () => {
    expect(ps1).toContain('fora do diretorio protegido');
  });

  it('pacote de desenvolvimento só instala de file:, localhost ou *.localhost', () => {
    expect(ps1).toContain("$AdvisorReleaseSigning -eq 'dev'");
    expect(ps1).toContain('so instala de file:, localhost ou *.localhost');
  });

  // Funções de ACL do próprio install.ps1, carregadas pelo parser (sem rodar o instalador, que
  // exige administrador): SID da conta virtual, varredura sem entrar em junction e contas
  // fora da lista permitida.
  it.skipIf(process.platform !== 'win32')(
    'funções de ACL: SID do serviço, junction detectada e não seguida, dono fora da lista',
    () => {
      const cmd = String.raw`
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($env:PS1_FILE, [ref]$null, [ref]$null)
foreach ($f in $ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
  if (@('Get-ServiceSid', 'Test-ReparsePoint', 'Get-DataTree', 'Get-OwnerSid', 'Get-AclProblem') -contains $f.Name) {
    . ([scriptblock]::Create($f.Extent.Text))
  }
}
$id = [Guid]::NewGuid().ToString('N')
$root = Join-Path $env:TEMP "advisor-acl-$id"
$target = Join-Path $env:TEMP "advisor-alvo-$id"
New-Item -ItemType Directory -Path $root, "$root\data", $target | Out-Null
Set-Content -LiteralPath "$root\data\f.txt" -Value x
Set-Content -LiteralPath "$target\fora.txt" -Value x
New-Item -ItemType Junction -Path "$root\link" -Target $target | Out-Null
try {
  $base = (Get-Item -LiteralPath $root).FullName
  $tree = @(Get-DataTree $root)
  [pscustomobject]@{
    sid      = Get-ServiceSid 'AdvisorAgent'
    tree     = @($tree | ForEach-Object { $_.FullName.Substring($base.Length).TrimStart([char]92) })
    links    = @($tree | Where-Object { Test-ReparsePoint $_ } | ForEach-Object Name)
    me       = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    problems = @(Get-AclProblem "$root\data" @('S-1-5-18', 'S-1-5-32-544'))
  } | ConvertTo-Json -Compress
} finally {
  [IO.Directory]::Delete("$root\link", $false)
  Remove-Item -LiteralPath $root, $target -Recurse -Force
}`;
      const r = spawnSync(
        shell ?? 'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', cmd],
        {
          encoding: 'utf8',
          env: { ...process.env, PS1_FILE: file },
        },
      );
      expect(r.status, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout.trim());
      // Mesmo valor de "sc.exe showsid AdvisorAgent".
      expect(out.sid).toBe('S-1-5-80-3528300569-793233722-216506145-4031897992-4238270206');
      expect(out.tree).toEqual(expect.arrayContaining(['data', 'data\\f.txt', 'link']));
      expect(out.tree).not.toContain('link\\fora.txt');
      expect(out.links).toEqual(['link']);
      expect(out.problems.some((p) => p.includes(out.me))).toBe(true);
    },
    30_000,
  );

  // Download dos binários (GitHub Releases redireciona para outro host): cada salto precisa ser
  // https. Servidor local em http: o primeiro pedido é aceito (127.0.0.1), mas um redirecionamento
  // para http é recusado, mesmo para o próprio host.
  it.skipIf(process.platform !== 'win32')(
    'Save-HttpsFile: baixa direto, recusa redirecionamento para http e trata 404',
    async () => {
      const server = createServer((req, res) => {
        if (req.url === '/ok') return res.end('conteudo');
        if (req.url === '/para-http') {
          res.writeHead(302, { Location: '/ok' });
          return res.end();
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const port = server.address().port;
      const cmd = String.raw`
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($env:PS1_FILE, [ref]$null, [ref]$null)
$f = $ast.Find({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'Save-HttpsFile' }, $false)
. ([scriptblock]::Create($f.Extent.Text))
$dest = Join-Path $env:TEMP ("advisor-dl-" + [Guid]::NewGuid().ToString('N'))
$r = [ordered]@{}
try {
  Save-HttpsFile "$env:BASE/ok" $dest; $r.ok = [IO.File]::ReadAllText($dest)
  foreach ($case in 'para-http', 'nao-existe') {
    try { Save-HttpsFile "$env:BASE/$case" $dest; $r[$case] = 'aceito' } catch { $r[$case] = $_.Exception.Message }
  }
} finally { Remove-Item -LiteralPath $dest -ErrorAction SilentlyContinue }
$r | ConvertTo-Json -Compress`;
      try {
        const out = await new Promise((resolveRun, reject) => {
          const child = spawn(
            shell ?? 'powershell',
            ['-NoProfile', '-NonInteractive', '-Command', cmd],
            {
              env: { ...process.env, PS1_FILE: file, BASE: `http://127.0.0.1:${port}` },
            },
          );
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => (stdout += d));
          child.stderr.on('data', (d) => (stderr += d));
          child.on('error', reject);
          child.on('close', (code) =>
            code === 0 ? resolveRun(stdout) : reject(new Error(`código ${code}: ${stderr}`)),
          );
        });
        const r = JSON.parse(out.trim());
        expect(r.ok).toBe('conteudo');
        expect(r['para-http']).toContain('redirecionamento recusado (so https): http://127.0.0.1');
        expect(r['nao-existe']).toMatch(/404/);
      } finally {
        server.close();
      }
    },
    30_000,
  );

  it.skipIf(!shell)('passa pelo parser do PowerShell', () => {
    const cmd =
      '$e=$null;$t=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($env:PS1_FILE,[ref]$t,[ref]$e);' +
      'if($e.Count){$e|%{Write-Output "$($_.Extent.StartLineNumber): $($_.Message)"};exit 1}';
    const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      encoding: 'utf8',
      env: { ...process.env, PS1_FILE: file },
    });
    expect(r.stdout + r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
