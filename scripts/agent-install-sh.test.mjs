// Verificações estáticas do instalador Linux (E09-19). O teste de verdade (instalar num
// contêiner Rocky Linux, enroll e agente online) roda no scripts/vm-test.sh.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(import.meta.url), '..', '..');
const sh = readFileSync(join(root, 'agent', 'installer', 'install.sh'), 'utf8');
const build = readFileSync(join(root, 'agent', 'installer', 'build-release.sh'), 'utf8');

describe('agent/installer/install.sh', () => {
  it('aceita os parâmetros do comando gerado no app (--token, --url)', () => {
    expect(sh).toMatch(/--token\)/);
    expect(sh).toMatch(/--url\)/);
    expect(sh).toContain('set -euo pipefail');
  });

  it('verificação de assinatura pelo contrato do ADR-0006 (falha fechado)', () => {
    expect(sh).toMatch(/^ADVISOR_RELEASE_SIGNING='required' +# @advisor-signing-mode@$/m);
    expect(sh).toMatch(/^ADVISOR_RELEASE_KEY_B64='' +# @advisor-release-key@$/m);
    expect(sh).toMatch(/^ADVISOR_RELEASE_FPR='' +# @advisor-release-fpr@$/m);
    expect(sh).toMatch(/^# @advisor-verify-release@$/m);
    expect(sh).toContain(
      'advisor_verify_release "$ADVISOR_RELEASE_SIGNING" "$ADVISOR_RELEASE_KEY_B64" "$ADVISOR_RELEASE_FPR" "$tmp" "$name"',
    );
    expect(sh).toContain('declare -F advisor_verify_release');
    expect(sh).toContain('SHA256SUMS.asc');
    // Nada de desligar a verificação por opção ou ambiente.
    expect(sh).not.toMatch(/--signature-verifier|--require-signature|--insecure/);
  });

  it('roda como usuário de sistema, com systemd endurecido', () => {
    expect(sh).toContain('useradd --system');
    expect(sh).toContain('User=$SVC_USER');
    expect(sh).toContain('NoNewPrivileges=yes');
    expect(sh).toContain('ProtectSystem=strict');
    expect(sh).toContain('ReadWritePaths=$DATA');
    expect(sh).toContain('RestartPreventExitStatus=2 3');
  });

  it('passa o token ao enroll só por variável de ambiente', () => {
    expect(sh).toContain(
      'ADVISOR_AGENT_ENROLLMENT_TOKEN="$token" runuser -u "$SVC_USER" -- "$BIN" enroll',
    );
    expect(sh).not.toMatch(/enroll[^\n]*-token/);
    expect(sh).not.toMatch(/echo[^\n]*\$token/);
  });

  it('o endereço de download é gravado pelo build do pacote', () => {
    expect(sh).toContain('DEFAULT_DOWNLOAD_URL="__ADVISOR_DOWNLOAD_URL__"');
    expect(build).toContain('__ADVISOR_DOWNLOAD_URL__');
    expect(build).toContain('sign-release.sh');
    expect(build).toMatch(/sem SHA256SUMS/);
  });
});
