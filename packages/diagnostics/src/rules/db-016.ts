import {
  SQLSERVER_DATABASE_STATE as STATE,
  type SqlServerDatabaseState,
  sqlServerDatabaseState,
} from '@advisor/contracts';
import { defineRule } from '../engine';
import {
  collectionIntervalMs,
  combineByTime,
  effectiveMaxGapMs,
  formatDuration,
  isoUtc,
  runs,
} from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation, Series } from '../types';

// Quais estados alarmam: "Database States" (Microsoft) e o template MSSQL do Zabbix (estado > 1 →
// High; RESTORING não alarma). Os tempos são convenção nossa: a Microsoft só diz que RECOVERING é
// passageiro.
const params = {
  windowMs: {
    value: 3 * 60 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás: cobre o maior tempo exigido, mesmo com coleta de 1 h.',
  },
  minSamples: {
    value: 2,
    unit: 'count',
    provisional: true,
    description:
      'Coletas seguidas em SUSPECT, RECOVERY_PENDING ou EMERGENCY para abrir (HIGH); também as coletas sem o banco na lista para considerá-lo removido.',
  },
  recoveringMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Tempo seguido em RECOVERING para abrir (MEDIUM).',
  },
  restoringMs: {
    value: 60 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Tempo seguido em RESTORING para abrir (LOW).',
  },
  maxGapMs: {
    value: 3 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Buraco máximo entre coletas do mesmo trecho (efetivo: 2 intervalos, se maior).',
  },
  maxRecentAgeMs: {
    value: 15 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'A última coleta precisa ser deste período (ou 3 intervalos, se maior).',
  },
} as const;

type Problem = Exclude<SqlServerDatabaseState, 'ONLINE' | 'OFFLINE'>;

const TEXT: Record<
  Problem,
  { severity: 'HIGH' | 'MEDIUM' | 'LOW'; problem: string; action: string }
> = {
  SUSPECT: {
    severity: 'HIGH',
    problem: 'os arquivos podem estar danificados e ninguém consegue usar o banco',
    action:
      'Não desanexe nem apague o banco. Procure a causa no log de erros do SQL Server (disco, arquivo ausente ou danificado), confira o disco e separe o último backup bom para restaurar. O reparo com perda de dados do DBCC CHECKDB é o último recurso.',
  },
  RECOVERY_PENDING: {
    severity: 'HIGH',
    problem:
      'o SQL Server não conseguiu iniciar a recuperação, por falta de arquivo ou de recurso, e ninguém consegue usar o banco',
    action:
      'O banco não está necessariamente danificado. Confira no log de erros do SQL Server qual arquivo ou recurso faltou (disco fora, espaço, permissão da conta do serviço), corrija e só então coloque o banco ONLINE de novo.',
  },
  EMERGENCY: {
    severity: 'HIGH',
    problem: 'um administrador o colocou em modo de emergência e só administradores entram',
    action:
      'Confirme com quem administra o servidor se há um reparo em andamento. Terminado o reparo, coloque o banco ONLINE e faça um backup completo.',
  },
  RECOVERING: {
    severity: 'MEDIUM',
    problem: 'a recuperação está demorando mais que o normal e o banco ainda não abre',
    action:
      'Acompanhe o andamento no log de erros do SQL Server. Não reinicie o serviço: a recuperação recomeçaria. Se ela falhar, o banco passa para SUSPECT.',
  },
  RESTORING: {
    severity: 'LOW',
    problem:
      'isso é normal numa cópia de espelhamento, log shipping ou réplica, mas também acontece quando uma restauração ficou pela metade',
    action:
      'Se o banco é a cópia de reserva de outro servidor, não há o que fazer: silencie este aviso. Se deveria estar em uso, confira se a restauração ainda roda ou se faltou o último passo (WITH RECOVERY).',
  },
};

const byDatabase = (list: readonly Series[]) => {
  const groups = new Map<string, Series[]>();
  for (const s of list) {
    const db = s.labels.database;
    if (db) groups.set(db, [...(groups.get(db) ?? []), s]);
  }
  return new Map([...groups].map(([db, g]) => [db, combineByTime(g, (v) => Math.max(...v))]));
};

const GRAVE: readonly number[] = [STATE.SUSPECT, STATE.RECOVERY_PENDING, STATE.EMERGENCY];

/**
 * DB-016 — Banco fora do ar dentro da instância (SQL Server). A instância responde (DB-001 não vê
 * nada), mas um banco não. SUSPECT, RECOVERY_PENDING e EMERGENCY → HIGH; RECOVERING e RESTORING só
 * quando persistem. OFFLINE é ação explícita de alguém: não abre e, se o achado já existia, fecha.
 *
 * Fecha por evidência: banco ONLINE, colocado OFFLINE, ou ausente da lista em coletas que deram
 * certo. Coleta parada nunca fecha. Aberto, o achado segue enquanto o banco não voltar, mesmo que
 * o estado mude (de SUSPECT para RESTORING durante o conserto, por exemplo).
 */
export const db016 = defineRule({
  id: 'DB-016',
  version: 1,
  resolveAfter: { ms: 5 * 60_000, cycle: 'fast' },
  title: 'Banco fora do ar dentro da instância',
  dimension: 'disponibilidade',
  engines: ['sqlserver'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_database_state'],
  params,
  defaultSeverity: 'HIGH',
  severityProvisional: true,
  findingTemplate: 'O banco {database} está em {state}: {problem}.',
  recommendationTemplate: '{action}',
  evaluate(ctx): RuleEvaluation {
    const databases = byDatabase(ctx.series('db_database_state'));
    const times = [...new Set([...databases.values()].flat().map((p) => p.t))].sort(
      (a, b) => a - b,
    );
    const lastAt = times[times.length - 1];
    if (lastAt === undefined) {
      return {
        status: 'insufficient_data',
        reason:
          'nenhuma amostra de db_database_state na janela (agente antigo ou banco sem coleta)',
      };
    }
    const intervalMs = collectionIntervalMs(
      ctx.expectedCollectors,
      times.map((t) => ({ t, v: 0 })),
    );
    if (lastAt < ctx.windowEnd - Math.max(ctx.params.maxRecentAgeMs, 3 * intervalMs)) {
      return { status: 'insufficient_data', reason: 'nenhuma coleta recente do estado dos bancos' };
    }
    const gapMs = effectiveMaxGapMs(ctx.params.maxGapMs, intervalMs);
    /** Trecho final em que `match` vale até a última coleta. */
    const tail = (points: readonly Point[], match: (v: number) => boolean) => {
      const run = runs(points, (p) => match(p.v), gapMs).at(-1);
      return run?.end === lastAt ? run : undefined;
    };

    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let pending = 0;
    let online = 0;
    for (const [database, points] of [...databases].sort(([a], [b]) => a.localeCompare(b))) {
      const last = points[points.length - 1]!;
      if (last.t < lastAt) {
        if (times.filter((t) => t > last.t).length >= ctx.params.minSamples) {
          cleared.push({
            subject: database,
            reason: `${database} não aparece mais na lista de bancos da instância (removido, ou colocado OFFLINE, que o login do agente não enxerga)`,
          });
        } else pending++;
        continue;
      }
      const state = sqlServerDatabaseState(last.v);
      if (state === 'ONLINE' || state === 'OFFLINE') {
        if (state === 'ONLINE') online++;
        cleared.push({
          subject: database,
          reason:
            state === 'ONLINE' ? `${database} ONLINE` : `${database} colocado OFFLINE por alguém`,
        });
        continue;
      }
      // Código que não existe no SQL Server instalado (ou versão nova): não conclui nada.
      if (state === null) {
        pending++;
        continue;
      }
      const grave = GRAVE.includes(last.v);
      const run = tail(points, grave ? (v) => GRAVE.includes(v) : (v) => v === last.v)!;
      const sustained = grave
        ? run.points.length >= ctx.params.minSamples
        : run.durationMs >=
          (state === 'RECOVERING' ? ctx.params.recoveringMs : ctx.params.restoringMs);
      if (!sustained && !ctx.isOpen(database)) {
        pending++;
        continue;
      }
      const text = TEXT[state];
      findings.push({
        subject: database,
        severity: text.severity,
        vars: { database, state, problem: text.problem, action: text.action },
        evidence: [
          {
            kind: 'series',
            description: `Estado do banco em sys.databases, lido em ${run.points.length} coleta(s) seguida(s) (${formatDuration(run.durationMs)}).`,
            metric: 'db_database_state',
            labels: { database },
            values: {
              state,
              samples: run.points.length,
              durationMs: run.durationMs,
              from: isoUtc(run.start),
              lastAt: isoUtc(last.t),
            },
          },
          {
            kind: 'threshold',
            description: 'Limites aplicados.',
            values: grave
              ? { minSamples: ctx.params.minSamples }
              : state === 'RECOVERING'
                ? { recoveringMs: ctx.params.recoveringMs }
                : { restoringMs: ctx.params.restoringMs },
          },
        ],
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    // `ok` fecha todo achado da regra: com um banco ainda indefinido, não há como afirmar isso.
    if (pending > 0) {
      return {
        status: 'insufficient_data',
        reason: `${pending} banco(s) fora de ONLINE há pouco tempo ou sem estado conclusivo`,
      };
    }
    return { status: 'ok', reason: `${online} banco(s) ONLINE; nenhum com defeito` };
  },
});
