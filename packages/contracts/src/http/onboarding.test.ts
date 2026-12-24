import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MONITOR_LOGIN,
  SUPPORTED_ENGINES,
  grantInstructions,
  onboardingResponseSchema,
} from '../index';

const GRANTS_DIR = join(__dirname, '..', '..', '..', '..', 'agent', 'scripts', 'grants');

/** Comandos de permissão do script, como estão no arquivo (GRANT e ALTER ROLE ... SET). */
function grantLines(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => /^GRANT /.test(l) || /^ALTER ROLE \S+ SET /.test(l));
}

describe('versões suportadas e GRANT por versão (E08-02, D-17)', () => {
  it('cada versão com coletor tem o script do agente, e os GRANTs batem com ele', () => {
    for (const e of SUPPORTED_ENGINES.filter((x) => x.collectorAvailable)) {
      const files = readdirSync(join(GRANTS_DIR, e.engine)).sort();
      expect(files).toEqual(e.versions.map((v) => `${e.engine}-${v.version}.sql`).sort());
      for (const v of e.versions) {
        expect(grantLines(join(GRANTS_DIR, e.engine, `${e.engine}-${v.version}.sql`))).toEqual(
          v.grants,
        );
      }
      expect(e.versions.some((v) => v.version === e.defaultVersion)).toBe(true);
    }
  });

  it('lista da D-17: SQL Server 2017 a 2025, PostgreSQL 15 a 19, Oracle sem coletor ainda', () => {
    const by = Object.fromEntries(SUPPORTED_ENGINES.map((e) => [e.engine, e]));
    expect(by.sqlserver!.versions.map((v) => v.version)).toEqual(['2017', '2019', '2022', '2025']);
    expect(by.postgresql!.versions.map((v) => v.version)).toEqual(['15', '16', '17', '18', '19']);
    expect(by.oracle!.versions.map((v) => v.version)).toEqual(['19c', '21c', '26ai']);
    expect(by.oracle!.collectorAvailable).toBe(false);
  });

  it('instruções com o login de monitoramento e o id do banco; nada para Oracle ou versão fora', () => {
    const inst = { id: '0193f6a0-1111-7222-8333-444455556666', name: 'ERP "prod"' };
    const ss = grantInstructions('sqlserver', '2025', inst)!;
    expect(ss.grants[0]).toBe(`GRANT VIEW SERVER PERFORMANCE STATE TO [${MONITOR_LOGIN}];`);
    expect(ss.scriptCommand).toContain('-version 2025');
    expect(ss.addCommand).toContain(`-instance-ref ${inst.id}`);
    expect(ss.addCommand).toContain('-name "ERP prod"');
    expect(grantInstructions('sqlserver', '2017', inst)!.grants[0]).toContain('VIEW SERVER STATE');
    const pg = grantInstructions('postgresql', '15', inst)!;
    expect(pg.grants).toContain(`GRANT CONNECT ON DATABASE postgres TO ${MONITOR_LOGIN};`);
    expect(pg.addCommand).toContain('-engine postgresql');
    expect(grantInstructions('oracle', '19c', inst)).toBeNull();
    // Linux (padrão): caminho completo do instalador com sudo e reinício do serviço.
    expect(ss.scriptCommand.startsWith('sudo /opt/advisor-agent/bin/advisor-agent db grants')).toBe(
      true,
    );
    expect(ss.addCommand.startsWith('sudo /opt/advisor-agent/bin/advisor-agent db add')).toBe(true);
    expect(ss.restartCommand).toBe('sudo systemctl restart advisor-agent');
    // scripts/vm/agent.sh acha o banco pelo primeiro UUID do comando colado.
    expect(
      ss.addCommand.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0],
    ).toBe(inst.id);
    const win = grantInstructions('postgresql', '17', inst, 'windows')!;
    expect(win.addCommand).toMatch(
      /^& "\$env:ProgramFiles\\AdvisorAgent\\advisor-agent\.exe" db add /,
    );
    expect(win.restartCommand).toBe('Restart-Service AdvisorAgent');
    expect(grantInstructions('sqlserver', '2016', inst)).toBeNull();
    expect(grantInstructions('postgresql', '14', inst)).toBeNull();
  });

  it('resposta do onboarding valida no schema', () => {
    expect(
      onboardingResponseSchema.safeParse({
        completed: false,
        completedAt: null,
        current: 'agent_installed',
        steps: [{ key: 'organization', done: true, at: null }],
        agents: [],
        instances: [],
      }).success,
    ).toBe(true);
  });
});
