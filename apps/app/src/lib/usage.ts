import type {
  QueryTextsResponse,
  BackupStatus,
  DashboardSeries,
  DatabaseEngine,
  DatabaseState,
  FindingSummary,
  InstanceDashboard,
  TableUsage,
} from '@advisor/contracts';

import { backupState, beyondBackupHistory } from '@advisor/contracts/dist/backup';
import {
  sqlServerDatabaseState,
  type SqlServerDatabaseState,
} from '@advisor/contracts/dist/sqlserver-codes';
import { formatBytes, formatStamp, formatUptime } from './dashboard';
import { groupFindings } from './finding-group';

/** Textos e contas dos gráficos do banco (T-129): puros, testáveis sem navegador. */

const nf0 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 });
export const formatCount = (n: number) => (n < 10_000 ? nf0.format(n) : compact.format(n));

/** Problema desenhado como faixa no gráfico, para ligar o que se vê ao que foi avisado. */
export interface ProblemMark {
  id: string;
  title: string;
  startMs: number;
  endMs: number;
  serious: boolean;
  open: boolean;
  /** Dura o período inteiro: vai só na lista, porque pintar tudo não mostra nada. */
  whole: boolean;
}

const MAX_MARKS = 8;
/**
 * Problemas sem hora: a data é a da descoberta, não a de algo que aconteceu no banco. Pintar o
 * gráfico com eles sugeriria uma relação que não existe. Continuam na lista de problemas.
 */
const TIMELESS = new Set(['DB-008', 'DB-009', 'DB-013']);

export function problemMarks(
  findings: readonly FindingSummary[],
  range: { startMs: number; endMs: number },
  nowMs: number,
): ProblemMark[] {
  const until = Math.min(range.endMs, nowMs);
  return findings
    .filter((f) => f.severity !== 'LOW' && f.severity !== 'INFO' && !TIMELESS.has(f.ruleId))
    .map((f) => ({
      id: f.id,
      title: groupFindings([f])[0]!.title,
      startMs: Date.parse(f.firstSeenAt),
      endMs: f.resolvedAt ? Date.parse(f.resolvedAt) : until,
      serious: f.severity === 'CRITICAL' || f.severity === 'HIGH',
      open: !f.resolvedAt,
    }))
    .filter((m) => m.endMs >= range.startMs && m.startMs <= until)
    .map((m) => ({
      ...m,
      whole: m.startMs <= range.startMs && m.endMs >= until,
    }))
    .sort((a, b) => Number(b.serious) - Number(a.serious) || b.startMs - a.startMs)
    .slice(0, MAX_MARKS)
    .sort((a, b) => a.startMs - b.startMs);
}

export const markText = (m: ProblemMark) =>
  m.open
    ? `${m.title}: desde ${formatStamp(m.startMs)}, ainda aberto`
    : `${m.title}: ${formatStamp(m.startMs)}, durante ${formatUptime(m.endMs - m.startMs)}`;

/** Média dos pontos medidos; null sem ponto. */
export function averageOf(series: readonly DashboardSeries[]): number | null {
  const v = series.flatMap((s) => s.points.flatMap(([, x]) => (x === null ? [] : [x])));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/** "18% acima do período anterior". null sem base de comparação. */
export function comparisonText(
  current: readonly DashboardSeries[],
  previous: readonly DashboardSeries[],
): string | null {
  const now = averageOf(current);
  const before = averageOf(previous);
  if (now === null || before === null || before === 0) return null;
  // Período anterior quase todo sem dado não serve de comparação.
  const measured = (s: readonly DashboardSeries[]) =>
    s.flatMap((x) => x.points).filter(([, v]) => v !== null).length;
  if (measured(previous) < measured(current) / 2) return null;
  const change = Math.round(((now - before) / before) * 100);
  if (change === 0) return 'Na média, igual ao período anterior.';
  return `Na média, ${nf0.format(Math.abs(change))}% ${change > 0 ? 'acima' : 'abaixo'} do período anterior.`;
}

const DAY = 24 * 60 * 60_000;
/** Menos que isso é pouco para projetar um mês. */
const MIN_FORECAST_SPAN = 3 * DAY;

export function growthText(g: InstanceDashboard['growth']): string {
  if (!g) return 'Ainda não há duas medidas para comparar.';
  const span = formatUptime(g.spanMs);
  if (g.changeBytes === 0) return `Sem mudança de tamanho em ${span}.`;
  const verb = g.changeBytes > 0 ? 'Cresceu' : 'Diminuiu';
  const base = `${verb} ${formatBytes(Math.abs(g.changeBytes))} em ${span}.`;
  if (g.changeBytes < 0) return base;
  if (g.spanMs < MIN_FORECAST_SPAN) {
    return `${base} Escolha 7 ou 30 dias para ver a previsão.`;
  }
  return `${base} Nesse ritmo, mais ${formatBytes((g.changeBytes / g.spanMs) * 30 * DAY)} em 30 dias.`;
}

/** Tabela pequena lida por inteiro é normal: ler tudo sai mais barato que usar o índice. */
const SMALL_TABLE_ROWS = 10_000;

export function fullScanRows(tables: readonly TableUsage[]): TableUsage[] {
  return tables
    .filter((t) => (t.fullScans ?? 0) > 0 && (t.fullScanRows ?? 0) > 0)
    .sort((a, b) => b.fullScanRows! - a.fullScanRows!)
    .slice(0, 8);
}

export function scanAdvice(t: TableUsage): string {
  const perScan = (t.fullScanRows ?? 0) / Math.max(1, t.fullScans ?? 0);
  if (perScan < SMALL_TABLE_ROWS) return 'Tabela pequena: é normal';
  return (t.indexScans ?? 0) > (t.fullScans ?? 0) * 10
    ? 'Às vezes: veja relatórios e rotinas'
    : 'Vale avaliar um índice';
}

export const missingIndexRows = (tables: readonly TableUsage[]) =>
  tables
    .filter((t) => (t.missingIndexUses ?? 0) > 0 && t.missingIndexGain !== null)
    .sort(
      (a, b) =>
        b.missingIndexUses! * b.missingIndexGain! - a.missingIndexUses! * a.missingIndexGain!,
    )
    .slice(0, 8);

export const unusedIndexRows = (tables: readonly TableUsage[]) =>
  tables
    .filter((t) => (t.unusedIndexes ?? 0) > 0)
    .sort((a, b) => b.unusedIndexes! - a.unusedIndexes! || a.table.localeCompare(b.table));

/** Onde achar o texto da consulta no próprio banco, quando ele não veio para cá. */
export function queryTextHint(engine: DatabaseEngine): string {
  const where =
    engine === 'postgresql'
      ? 'na coluna queryid da pg_stat_statements'
      : engine === 'sqlserver'
        ? 'na coluna query_hash da sys.dm_exec_query_stats'
        : 'na coluna SQL_ID da V$SQL';
  return `Para ver qual é a consulta, procure o número ${where}.`;
}

/**
 * Quebra o comando antes das partes principais, só para leitura. O texto já vem sem valores nem
 * comentários; o que já tem quebra de linha fica como está.
 */
export function formatSql(text: string): string {
  if (text.includes('\n')) return text;
  return text.replace(
    / (?=(?:FROM|WHERE|(?:(?:LEFT|RIGHT|FULL|INNER|CROSS)(?: OUTER)? )?JOIN|GROUP BY|ORDER BY|HAVING|UNION|VALUES|SET|LIMIT|OFFSET|RETURNING)\b)/gi,
    (_, at: number) =>
      /\b(?:LEFT|RIGHT|FULL|INNER|CROSS|OUTER)$/i.test(text.slice(0, at)) ? ' ' : '\n',
  );
}

/** O texto guardado de uma consulta da tabela. O rótulo da métrica corta o nome do banco em 128. */
export const textOfQuery = (
  items: QueryTextsResponse['items'],
  q: { database: string; queryId: string },
) => items.find((t) => t.queryId === q.queryId && t.database.slice(0, 128) === q.database);

const DATABASE_STATE_TEXT: Record<Exclude<SqlServerDatabaseState, 'ONLINE'>, string> = {
  SUSPECT: 'Fora do ar: os arquivos podem estar danificados.',
  RECOVERY_PENDING: 'Fora do ar: faltou um arquivo ou recurso para abrir.',
  EMERGENCY: 'Em modo de emergência: só administradores entram.',
  RECOVERING: 'Abrindo: a recuperação está em andamento.',
  RESTORING: 'Em restauração. É normal na cópia de reserva de outro servidor.',
  OFFLINE: 'Desligado por alguém, de propósito.',
};

export interface DatabaseStateRow {
  database: string;
  state: string;
  text: string;
  /** Estado que abre problema grave (DB-016). */
  serious: boolean;
}

/** Bancos fora do ar, os graves primeiro. */
export function databaseStateRows(list: readonly DatabaseState[]): DatabaseStateRow[] {
  return list
    .map((d) => {
      const known = d.state === null ? null : sqlServerDatabaseState(d.state);
      const [state, text] =
        d.state === null
          ? [
              'Saiu da lista',
              `Removido, renomeado ou desligado (OFFLINE). Visto por último em ${formatStamp(Date.parse(d.lastSeenAt))}.`,
            ]
          : known === null || known === 'ONLINE'
            ? [`Código ${d.state}`, 'Estado que o Advisor ainda não conhece.']
            : [known, DATABASE_STATE_TEXT[known]];
      return {
        database: d.database,
        state,
        text,
        serious: known === 'SUSPECT' || known === 'RECOVERY_PENDING' || known === 'EMERGENCY',
      };
    })
    .sort((a, b) => Number(b.serious) - Number(a.serious) || a.database.localeCompare(b.database));
}

const MAX_BACKUP_ROWS = 10;
const BACKUP_TEXT = {
  missing: 'Sem backup',
  old: 'Muito atrasado',
  failed: 'Falhou na última vez',
  late: 'Atrasado',
  log: 'Falta backup do log',
  new: 'Aguardando o primeiro',
  ok: 'Em dia',
} as const;
const BACKUP_ORDER = Object.keys(BACKUP_TEXT);

export interface BackupRow {
  database: string;
  state: keyof typeof BACKUP_TEXT;
  status: string;
  last: string;
  /** Tudo o que mudou desde o último backup (de dados ou do log). */
  loss: string;
}

/** Bancos com backup atrasado primeiro; `hidden` são os que não couberam, do mais em dia. */
export function backupRows(list: readonly BackupStatus[]): {
  rows: BackupRow[];
  hidden: number;
  late: number;
} {
  const all = list
    .map((b) => ({ b, state: backupState(b) }))
    .sort(
      (x, y) =>
        BACKUP_ORDER.indexOf(x.state) - BACKUP_ORDER.indexOf(y.state) || y.b.ageMs - x.b.ageMs,
    );
  const late = all.filter((x) => x.state !== 'ok' && x.state !== 'new').length;
  const rows = all.slice(0, Math.max(MAX_BACKUP_ROWS, late)).map(({ b, state }) => ({
    database: b.database,
    state,
    status: BACKUP_TEXT[state],
    last: b.recorded
      ? `há ${formatUptime(b.ageMs)}`
      : b.intervalMs === null && beyondBackupHistory(b.ageMs)
        ? 'nenhum em 35 dias'
        : b.intervalMs === null
          ? 'nenhum desde a criação'
          : 'nenhum desde o cadastro',
    loss: b.recorded ? formatUptime(Math.min(b.ageMs, b.logAgeMs ?? Infinity)) : 'tudo',
  }));
  return { rows, hidden: all.length - rows.length, late };
}
