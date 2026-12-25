// Verificações estáticas do laboratório de monitoramento (scripts/vm/lab.sh). Subir o contêiner e
// provocar os problemas só acontece na VM, pelo responsável; aqui se confere o que dá sem Docker:
// isolamento do PostgreSQL da VM e do vm-test, senha fora da linha de comando e a ligação entre
// cada cenário e os limiares das regras em packages/diagnostics/src/rules.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(import.meta.url), '..', '..');
const labPath = join(root, 'scripts', 'vm', 'lab.sh');
const lab = readFileSync(labPath, 'utf8');
const vmTest = readFileSync(join(root, 'scripts', 'vm-test.sh'), 'utf8');
const readme = readFileSync(join(root, 'agent', 'README.md'), 'utf8');

const scalar = (name) => {
  const m = lab.match(
    new RegExp(`^${name}="?\\$\\{${name}:-([^}]+)\\}"?|^${name}=([^\\s#]+)`, 'm'),
  );
  expect(m, name).toBeTruthy();
  return (m[1] ?? m[2]).replace(/"/g, '');
};
const durations = Object.fromEntries(
  [...lab.matchAll(/\[(\w+)\]=(\d+)/g)].map(([, k, v]) => [k, Number(v) * 1000]),
);
const scenarios = lab.match(/^LAB_SCENARIOS="([^"]+)"/m)[1].split(' ');

/** Valor padrão de um parâmetro de regra (`nome: { value: <expr>, ...`), avaliado. */
function param(rule, name) {
  const src = readFileSync(
    join(root, 'packages', 'diagnostics', 'src', 'rules', `${rule}.ts`),
    'utf8',
  );
  const m = src.match(new RegExp(`${name}: \\{\\s*value: ([^,]+),`));
  expect(m, `${rule}.${name}`).toBeTruthy();
  return Function(`return (${m[1].replace(/_/g, '')})`)();
}
const SLOW_CYCLE_MS = 5 * 60_000; // MinSlowInterval do coletor PostgreSQL

describe('scripts/vm/lab.sh', () => {
  it('é bash estrito e passa no bash -n (quando há bash)', () => {
    expect(lab.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(lab).toContain('set -euo pipefail');
    // No Windows, o bash do PATH pode ser o do WSL: só com ADVISOR_TEST_BASH=1 (Git Bash).
    if (process.platform === 'win32' && process.env.ADVISOR_TEST_BASH !== '1') return;
    const r = spawnSync('bash', ['-n', labPath], { encoding: 'utf8' });
    if (r.error) return; // sem bash no PATH: o CI (Linux) cobre
    expect(r.status, r.stderr).toBe(0);
  });

  it('só toca no contêiner próprio: nunca no PostgreSQL da VM', () => {
    expect(scalar('LAB_NAME')).toBe('advisor-lab-pg');
    expect(scalar('LAB_VOLUME')).toBe('advisor-lab-pgdata');
    expect(lab).toMatch(/-p "127\.0\.0\.1:\$LAB_PORT:5432"/);
    expect(lab).not.toMatch(/systemctl (restart|stop) postgresql/);
    expect(lab).not.toMatch(/PGPORT|:5432 |-port 5432|-port "\$\{PGPORT/);
    expect(lab).not.toMatch(/docker (system|volume|container) prune/);
    // Todo SQL vai pelo docker exec no contêiner do laboratório.
    for (const line of lab.split('\n').filter((l) => /\bpsql\b/.test(l) && !/^\s*#/.test(l))) {
      expect(line, line).toMatch(/docker exec|bg |\| psql|psql -X -q[ "']|psql -X -q$|LAB_APP/);
    }
  });

  it('não disputa nome, volume nem porta com o vm-test, e o vm-test não apaga o laboratório', () => {
    const port = scalar('LAB_PORT');
    expect(vmTest).not.toContain('advisor-lab');
    expect(vmTest).not.toMatch(/docker (system|volume|container) prune|docker rm -f \$\(docker ps/);
    expect(vmTest).not.toMatch(new RegExp(`\\b${port}\\b`));
    for (const used of ['14331', '14332', '15210', '15432']) expect(port).not.toBe(used);
  });

  it('senha nunca na linha de comando nem na saída', () => {
    expect(lab).not.toMatch(/-e "?POSTGRES_PASSWORD=/);
    expect(lab).toContain('--env-file "$LAB_DIR/postgres.env"');
    expect(lab).not.toMatch(/-v ADVISOR_PASSWORD/);
    expect(lab).toContain("printf '\\\\set ADVISOR_PASSWORD %s\\n'");
    expect(lab).toContain(
      '-password-stdin -interval "$LAB_INTERVAL" \\\n    <"$LAB_DIR/monitor.pw"',
    );
    expect(lab).toMatch(/chmod 600 "\$LAB_DIR\/monitor\.pw" "\$LAB_DIR\/postgres\.env"/);
    expect(lab).not.toMatch(/(echo|printf|cat)[^\n|]*monitor\.pw"?\s*$/m);
  });

  it('recursos limitados e recusa sem memória, dizendo o valor', () => {
    expect(Number(scalar('LAB_MEMORY_MB'))).toBeLessThanOrEqual(512);
    expect(lab).toMatch(
      /--memory "\$\{LAB_MEMORY_MB\}m" --memory-swap "\$\{LAB_MEMORY_MB\}m" --cpus "\$LAB_CPUS"/,
    );
    expect(lab).toMatch(/memória disponível: \$\{avail\} MB; o laboratório precisa de/);
    expect(lab).toContain('shared_preload_libraries=pg_stat_statements');
    expect(lab).toContain('max_parallel_workers_per_gather=0');
  });

  it('o advisor_monitor vem do script de GRANT da versão, com CONNECTION LIMIT 5', () => {
    const grant = readFileSync(
      join(root, 'agent', 'scripts', 'grants', 'postgresql', 'postgresql-17.sql'),
      'utf8',
    );
    expect(lab).toContain('cat agent/scripts/grants/postgresql/postgresql-17.sql');
    expect(grant).toContain('CONNECTION LIMIT 5');
    // O agente usa 1 conexão por banco; o db add de teste, mais 1: cabe no limite e no max_connections.
    expect(Number(scalar('LAB_MAX_CONNECTIONS'))).toBeGreaterThan(5 + 3);
  });

  it('cada cenário tem duração, regra esperada e limpeza', () => {
    expect(scenarios.sort()).toEqual([
      'conexoes',
      'deadlocks',
      'estatisticas',
      'indice',
      'locks',
      'queda',
      'regressao',
    ]);
    const expected = {
      locks: ['DB-002', 'DB-006'],
      deadlocks: ['DB-003'],
      conexoes: ['DB-004'],
      indice: ['DB-008'],
      estatisticas: ['DB-009'],
      queda: ['DB-001'],
      regressao: ['DB-007'],
    };
    for (const s of scenarios) {
      expect(durations[s], s).toBeGreaterThan(0);
      expect(lab).toContain(`scenario_${s}() {`);
      const block = lab.match(new RegExp(`\\[${s}\\]="([^"]+)"`));
      expect(block, s).toBeTruthy();
      for (const rule of expected[s]) expect(block[1], s).toContain(rule);
      expect(block[1], s).toMatch(/LOW|MEDIUM|HIGH|CRITICAL/);
      expect(block[1], s).toMatch(/~\d+/);
    }
    expect(lab).toContain("trap 'exit 130' INT TERM HUP");
    expect(lab).toMatch(/timeout "\$2" bash -c "\$3"/);
    expect(lab).toContain('DB-005');
  });

  it('as durações batem com os limiares das regras', () => {
    // DB-002: HIGH com 10 min de bloqueio contínuo; DB-006: 5 min com 2+ tarefas esperando (4 sessões).
    expect(durations.locks).toBeGreaterThan(param('db-002', 'highDurationMs') + 60_000);
    expect(durations.locks).toBeLessThanOrEqual(param('db-002', 'windowMs'));
    expect(durations.locks).toBeGreaterThan(param('db-006', 'minDurationMs') + 120_000);
    expect(4).toBeGreaterThanOrEqual(param('db-006', 'minWaitingTasks'));
    expect(4).toBeLessThan(param('db-006', 'highWaitingTasks'));
    // DB-003: deadlocks em 2+ coletas, abaixo do ritmo do HIGH.
    const every = Number(scalar('LAB_DEADLOCK_EVERY'));
    expect(60 / every).toBeLessThanOrEqual(param('db-003', 'highPerMinute'));
    expect(durations.deadlocks / (every * 1000)).toBeGreaterThanOrEqual(
      param('db-003', 'minIntervalsWithDeadlock') * 3,
    );
    // DB-004: (utilizáveis − 1) / utilizáveis entre o HIGH e o CRITICAL, por mais que minDurationMs.
    const usable = Number(scalar('LAB_MAX_CONNECTIONS')) - 3;
    const ratio = (usable - 1) / usable;
    expect(ratio).toBeGreaterThanOrEqual(param('db-004', 'saturationRatio'));
    expect(ratio).toBeLessThan(param('db-004', 'criticalRatio'));
    expect(durations.conexoes).toBeGreaterThan(param('db-004', 'minDurationMs') + 120_000);
    // DB-008: 60+ seq scans de 10 mil+ linhas entre duas coletas lentas (1 scan a cada 3 s de 200 mil linhas).
    expect(lab).toContain('generate_series(1, 200000) g;\nALTER TABLE lab_scan');
    expect(200_000).toBeGreaterThanOrEqual(param('db-008', 'minRowsPerScan'));
    expect(SLOW_CYCLE_MS / 3000).toBeGreaterThanOrEqual(param('db-008', 'minSeqScans'));
    expect(durations.indice).toBeGreaterThanOrEqual(2 * SLOW_CYCLE_MS + 60_000);
    // DB-009: 200% modificadas (2 UPDATEs de 50 mil), mantidas por minPersistMs mais duas coletas lentas.
    expect(2).toBeGreaterThanOrEqual(param('db-009', 'highModifiedRatio'));
    expect(100_000).toBeGreaterThanOrEqual(param('db-009', 'minModifiedRows'));
    expect(durations.estatisticas).toBeGreaterThan(
      param('db-009', 'minPersistMs') + 2 * SLOW_CYCLE_MS,
    );
    // DB-001: fora do ar por mais que minDownMs, com folga para 2+ amostras.
    expect(durations.queda).toBeGreaterThan(2 * param('db-001', 'minDownMs'));
    // DB-007: baseline com minBaselineSamples+1 coletas lentas, recentSamples+1 já lentas, 100 execuções por coleta.
    const sw = Number(scalar('LAB_REGRESSAO_SWITCH')) * 1000;
    expect(sw).toBeGreaterThanOrEqual((param('db-007', 'minBaselineSamples') + 1) * SLOW_CYCLE_MS);
    expect(durations.regressao - sw).toBeGreaterThanOrEqual(
      (param('db-007', 'recentSamples') + 1) * SLOW_CYCLE_MS,
    );
    expect(SLOW_CYCLE_MS / 3000).toBeGreaterThanOrEqual(param('db-007', 'minExecutions'));
    expect(300).toBeGreaterThanOrEqual(param('db-007', 'minDeltaMs')); // pg_sleep(0.3)
    // 2 coletas × 100 execuções × 300 ms = 60 s a mais.
    expect(param('db-007', 'recentSamples') * (SLOW_CYCLE_MS / 3000) * 300).toBeGreaterThanOrEqual(
      param('db-007', 'minTotalDelayMs'),
    );
    expect(lab).toContain('PERFORM pg_sleep(0.3);');
  });

  it('está documentado no README do agente', () => {
    expect(readme).toContain('scripts/vm/lab.sh');
    for (const s of scenarios) expect(readme).toContain(`\`${s}\``);
  });
});
