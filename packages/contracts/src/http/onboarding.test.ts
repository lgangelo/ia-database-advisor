import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MONITOR_LOGIN,
  ORACLE_MONITOR_LOGIN,
  ORACLE_VIEWS,
  SUPPORTED_ENGINES,
  grantInstructions,
  onboardingResponseSchema,
  oracleServiceNameSchema,
  ORACLE_SERVICE_NAME_PATTERN,
  ORACLE_SERVICE_PLACEHOLDER,
  DB_SETUP_MIN_AGENT_VERSION,
  DB_SETUP_NETWORK_MIN_AGENT_VERSION,
  dbSetupCommand,
} from '../index';

const AGENT_DIR = join(__dirname, '..', '..', '..', '..', 'agent');
const GRANTS_DIR = join(AGENT_DIR, 'scripts', 'grants');
const DB_GO = readFileSync(join(AGENT_DIR, 'cmd', 'advisor-agent', 'db.go'), 'utf8');

/** Flags que um subcomando do `advisor-agent db` aceita, lidas do código Go (fs.String("x", ...)). */
function goFlags(fn: string): Set<string> {
  const start = DB_GO.indexOf(`func ${fn}(`);
  const end = DB_GO.indexOf('\nfunc ', start + 1);
  const body = DB_GO.slice(start, end);
  const flags = [...body.matchAll(/fs\.(?:String|Bool|Int|Duration)\("([a-z-]+)"/g)].map(
    (m) => m[1]!,
  );
  if (body.includes('newFlags(')) flags.push('config');
  return new Set(flags);
}

/** Flags (-x) de um comando do agente na tela, só o trecho a partir do binário. */
function usedFlags(command: string, sub: string): string[] {
  const at = command.indexOf(` db ${sub} `);
  const tail = command.slice(at).split(/[;|>]/)[0]!;
  return [...tail.matchAll(/\s-([a-z][a-z-]*)/g)].map((m) => m[1]!);
}

/** Service names válidos e recusados (os mesmos do TestServiceNameAllowList do agente). */
const SERVICE_OK = ['FREE', 'FREEPDB1', 'vendas.empresa.com', 'ORCL_CDB-1', 'a'];
const SERVICE_BAD = [
  '',
  ' FREE',
  'FREE ',
  'a b',
  'FREE$',
  'C##X',
  'host/svc',
  "o'x",
  'o"x',
  '1abc',
  'x;id',
  'x|id',
  'x&id',
  'x`id`',
  '$(id)',
  'x\nid',
  'x\rid',
  'x$env:PATH',
  'x@y',
  'x(1)',
  'x>y',
  'x<y',
  'x,y',
  'x\\y',
  '-x',
  '.x',
  'a'.repeat(129),
];

/** Arquivo do script da versão (Oracle 26ai usa oracle-23.sql). */
const scriptFile = (engine: string, v: { version: string; scriptVersion?: string }) =>
  join(GRANTS_DIR, engine, `${engine}-${v.scriptVersion ?? v.version}.sql`);

/** Comandos de permissão do script, como estão no arquivo (GRANT, ALTER ROLE ... SET e o usuário no msdb). */
function grantLines(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.replace(/^ {4}(?=CREATE USER )/, ''))
    .filter((l) => /^(GRANT|CREATE USER|USE msdb;)/.test(l) || /^ALTER ROLE \S+ SET /.test(l));
}

describe('versões suportadas e GRANT por versão (E08-02, D-17)', () => {
  it('cada versão com coletor tem o script do agente, e os GRANTs batem com ele', () => {
    for (const e of SUPPORTED_ENGINES.filter((x) => x.collectorAvailable)) {
      const files = readdirSync(join(GRANTS_DIR, e.engine)).sort();
      expect(files).toEqual(
        e.versions.map((v) => scriptFile(e.engine, v).split(/[\\/]/).pop()).sort(),
      );
      for (const v of e.versions) {
        if (e.engine === 'oracle') {
          // Bloco PL/SQL: as views da lista do script, na ordem, e os comandos que ele monta.
          const sql = readFileSync(scriptFile(e.engine, v), 'utf8');
          const list = sql.match(/ODCIVARCHAR2LIST\(([\s\S]*?)\);/)![1]!;
          expect([...list.matchAll(/'([A-Z_$]+)'/g)].map((m) => m[1])).toEqual([...ORACLE_VIEWS]);
          expect(sql).toContain("run('GRANT CREATE SESSION TO ' || v_login || v_scope);");
          expect(sql).toContain(
            "run('GRANT SELECT ON SYS.' || v_views(i) || ' TO ' || v_login || v_scope);",
          );
          expect(sql).toContain(
            "run('ALTER USER ' || v_login || ' SET CONTAINER_DATA = ALL CONTAINER = CURRENT');",
          );
          expect(sql).toContain("v_scope := ' CONTAINER=ALL';");
          expect(v.grants).toEqual([
            'GRANT CREATE SESSION TO &&ADVISOR_LOGIN CONTAINER=ALL;',
            ...ORACLE_VIEWS.map(
              (x) => `GRANT SELECT ON SYS.${x} TO &&ADVISOR_LOGIN CONTAINER=ALL;`,
            ),
            'ALTER USER &&ADVISOR_LOGIN SET CONTAINER_DATA = ALL CONTAINER = CURRENT;',
          ]);
          // A senha do usuário novo é pedida sem eco; nunca é argumento (&2).
          expect(sql).toContain('ACCEPT ADVISOR_PASSWORD CHAR PROMPT');
          expect(sql).toMatch(/ HIDE\r?\n/);
          expect(sql).not.toContain('&2');
          continue;
        }
        expect(grantLines(scriptFile(e.engine, v))).toEqual(v.grants);
      }
      expect(e.versions.some((v) => v.version === e.defaultVersion)).toBe(true);
    }
  });

  it('lista da D-17: SQL Server 2017 a 2025, PostgreSQL 15 a 19, Oracle 19c, 21c e 26ai em prévia', () => {
    const by = Object.fromEntries(SUPPORTED_ENGINES.map((e) => [e.engine, e]));
    expect(by.sqlserver!.versions.map((v) => v.version)).toEqual(['2017', '2019', '2022', '2025']);
    expect(by.postgresql!.versions.map((v) => v.version)).toEqual(['15', '16', '17', '18', '19']);
    expect(by.oracle!.versions.map((v) => v.label)).toEqual([
      'Oracle 19c',
      'Oracle 21c',
      'Oracle 26ai',
    ]);
    expect(by.oracle!.collectorAvailable).toBe(true);
    expect(by.oracle!.preview).toBe(true);
    const notes = by.oracle!.notices.join(' ');
    expect(notes).toContain('Prévia');
    expect(notes).toContain('RAC é recusado');
    expect(notes).toContain('P-12');
    expect(notes).toMatch(/Diagnostics Pack e Tuning Pack/);
    expect(by.sqlserver!.preview || by.postgresql!.preview).toBe(false);
  });

  it('instruções com o login de monitoramento e o id do banco; nada para versão fora', () => {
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
    expect(grantInstructions('oracle', '23', inst)).toBeNull();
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
  it('Oracle: serviço, porta 1521, usuário C## e senha pela entrada padrão, lida sem eco', () => {
    const inst = { id: '0193f6a0-1111-7222-8333-444455556666', name: 'ERP' };
    for (const os of ['linux', 'windows'] as const) {
      const g = grantInstructions('oracle', '26', inst, os)!;
      expect(g.login).toBe(ORACLE_MONITOR_LOGIN);
      expect(g.grants[1]).toBe(
        `GRANT SELECT ON SYS.V_$INSTANCE TO ${ORACLE_MONITOR_LOGIN} CONTAINER=ALL;`,
      );
      expect(g.scriptCommand).toContain(
        'db grants -engine oracle -version 26 -out advisor-grants.sql',
      );
      expect(g.runCommand).toContain('as sysdba" @advisor-grants.sql C##ADVISOR_MONITOR');
      expect(g.runCommand).not.toMatch(/senha/i);
      expect(g.addCommand).toContain(
        `db add -engine oracle -instance-ref ${inst.id} -name "ERP" -host <servidor> -port 1521 -service ${ORACLE_SERVICE_PLACEHOLDER} -user C##ADVISOR_MONITOR -password-stdin`,
      );
      // Sem serviço: marcador evidente, e a tela não oferece copiar.
      expect([g.addReady, g.addProblem]).toEqual([
        false,
        'Preencha o service name acima para montar o comando.',
      ]);
      expect(g.addCommand).toMatch(os === 'windows' ? /Read-Host -AsSecureString/ : /read -rsp /);
      expect(g.addCommand).toMatch(os === 'windows' ? /Remove-Variable pw$/ : /unset ADVISOR_PW$/);
      expect(
        g.addCommand.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0],
      ).toBe(inst.id);
    }
    const filled = grantInstructions('oracle', '19', inst, 'linux', { service: 'ORCLCDB' })!;
    expect(filled.addCommand).toContain('-service ORCLCDB -user');
    expect([filled.addReady, filled.addProblem]).toEqual([true, null]);
    for (const ok of SERVICE_OK)
      expect(oracleServiceNameSchema.safeParse(ok).success, ok).toBe(true);
    // Injeção para bash e PowerShell: o valor é recusado com o motivo e nunca entra no comando.
    for (const bad of SERVICE_BAD) {
      expect(oracleServiceNameSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      for (const os of ['linux', 'windows'] as const) {
        const g = grantInstructions('oracle', '19', inst, os, { service: bad })!;
        expect(g.addReady, JSON.stringify(bad)).toBe(false);
        expect(g.addCommand).toContain(`-service ${ORACLE_SERVICE_PLACEHOLDER} -user`);
        if (bad !== '') {
          expect(g.addCommand.includes(bad), JSON.stringify(bad)).toBe(false);
          expect(g.addProblem).toMatch(/^Service name inválido: /);
        }
      }
    }
  });

  it('o service name segue a mesma lista permitida do agente', () => {
    const conn = readFileSync(
      join(AGENT_DIR, 'internal', 'collectors', 'oracle', 'conn.go'),
      'utf8',
    );
    const goPattern = conn.match(/const ServiceNamePattern = `([^`]+)`/)![1];
    expect(ORACLE_SERVICE_NAME_PATTERN.source).toBe(goPattern);
    expect(ORACLE_SERVICE_NAME_PATTERN.flags).toBe('');
    // Os mesmos casos do TestServiceNameAllowList do agente.
    const goTest = readFileSync(
      join(AGENT_DIR, 'internal', 'collectors', 'oracle', 'unit_test.go'),
      'utf8',
    );
    for (const v of [
      '"x;id"',
      '"x|id"',
      '"x&id"',
      '"$(id)"',
      '"x\\nid"',
      '"x$env:PATH"',
      '"FREE$"',
      '"a b"',
    ])
      expect(goTest, v).toContain(v);
  });

  it('db setup: PostgreSQL só no Linux e com agente que tem o comando (T-122)', () => {
    const inst = { id: '0193f6a0-1111-7222-8333-444455556666', name: 'ERP' };
    const cmd = dbSetupCommand('postgresql', inst, 'linux', DB_SETUP_MIN_AGENT_VERSION);
    expect(cmd).toBe(
      `sudo /opt/advisor-agent/bin/advisor-agent db setup -engine postgresql -instance-ref ${inst.id} -name "ERP"`,
    );
    const src = readFileSync(join(AGENT_DIR, 'cmd', 'advisor-agent', 'db_setup.go'), 'utf8');
    for (const f of cmd!.matchAll(/ -([a-z-]+) /g))
      expect(src, f[1]).toMatch(new RegExp(`fs\\.\\w+\\("${f[1]}"`));
    for (const v of ['0.1.2', '0.2.0', '1.0.0', '0.10.0'])
      expect(dbSetupCommand('postgresql', inst, 'linux', v), v).not.toBeNull();
    for (const v of ['0.1.0', '0.0.0-dev', '0.1.1-rc.1', '', 'x', null, undefined])
      expect(dbSetupCommand('postgresql', inst, 'linux', v), String(v)).toBeNull();
    expect(dbSetupCommand('postgresql', inst, 'windows', '1.0.0')).toBeNull();
  });

  it('db setup do SQL Server e do Oracle: nos dois sistemas, a partir da 0.4.0 (T-156)', () => {
    const inst = { id: '0193f6a0-1111-7222-8333-444455556666', name: 'ERP' };
    for (const engine of ['sqlserver', 'oracle'] as const) {
      const tail = `db setup -engine ${engine} -instance-ref ${inst.id} -name "ERP"`;
      expect(dbSetupCommand(engine, inst, 'linux', DB_SETUP_NETWORK_MIN_AGENT_VERSION)).toBe(
        `sudo /opt/advisor-agent/bin/advisor-agent ${tail}`,
      );
      expect(dbSetupCommand(engine, inst, 'windows', '1.0.0')).toBe(
        `& "$env:ProgramFiles\\AdvisorAgent\\advisor-agent.exe" ${tail}`,
      );
      for (const v of ['0.3.1', '0.4.0-rc.1', null])
        expect(dbSetupCommand(engine, inst, 'linux', v), String(v)).toBeNull();
    }
  });

  it('cada comando da tela usa só flags e versões que o agente aceita', () => {
    const add = goFlags('dbAdd');
    const grants = goFlags('dbGrants');
    expect([
      add.has('service'),
      add.has('password-stdin'),
      grants.has('out'),
      add.has('nao-existe'),
    ]).toEqual([true, true, true, false]);
    const versionHelp = DB_GO.match(/version := fs\.Int\("version", 0, "([^"]+)"\)/)![1]!;
    const inst = { id: '0193f6a0-1111-7222-8333-444455556666', name: 'X' };
    for (const e of SUPPORTED_ENGINES.filter((x) => x.collectorAvailable)) {
      for (const v of e.versions) {
        expect(versionHelp, `${e.engine} ${v.version}`).toMatch(
          e.engine === 'postgresql' ? /PostgreSQL: 15 a 19/ : new RegExp(`\\b${v.version}\\b`),
        );
        for (const os of ['linux', 'windows'] as const) {
          const g = grantInstructions(e.engine, v.version, inst, os)!;
          for (const f of usedFlags(g.addCommand, 'add'))
            expect(add.has(f), `db add -${f}`).toBe(true);
          for (const f of usedFlags(g.scriptCommand, 'grants'))
            expect(grants.has(f), `db grants -${f}`).toBe(true);
          expect(g.addCommand).toContain(`-engine ${e.engine}`);
          // Nunca o > do shell (UTF-16 no PowerShell 5.1) e nunca senha do db add na linha de comando.
          expect(g.scriptCommand).not.toContain('>');
          expect(g.addCommand).not.toMatch(/-password\s|-password=|senha forte/);
          expect(g.restartCommand).toBe(
            os === 'windows'
              ? 'Restart-Service AdvisorAgent'
              : 'sudo systemctl restart advisor-agent',
          );
          expect(g.addCommand).toContain(
            os === 'windows'
              ? '& "$env:ProgramFiles\\AdvisorAgent\\advisor-agent.exe" db add'
              : 'sudo /opt/advisor-agent/bin/advisor-agent db add',
          );
        }
      }
    }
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
