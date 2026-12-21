// Verificações do instalador Windows (E09-20). Onde houver PowerShell, o script passa pelo
// parser; a instalação de verdade (serviço, conta virtual) precisa de um Windows Server.
import { spawnSync } from 'node:child_process';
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
      'Test-AdvisorRelease -Mode $AdvisorReleaseSigning -Publisher $AdvisorPublisher -Directory $tmp -Files @($name)',
    );
    expect(ps1).toContain('Get-Command Test-AdvisorRelease');
    expect(ps1).not.toMatch(/RequireSignature|ExpectedSigner/);
  });

  it('token só por variável de ambiente, removida depois do enroll', () => {
    expect(ps1).toContain('$env:ADVISOR_AGENT_ENROLLMENT_TOKEN = $Token');
    expect(ps1).toContain('Remove-Item Env:\\ADVISOR_AGENT_ENROLLMENT_TOKEN');
    expect(ps1).not.toMatch(/enroll[^\n]*-token/i);
  });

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
