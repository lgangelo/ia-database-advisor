import type { BackupStatus, InstanceDashboard, RoutineStatus } from '@advisor/contracts';
import { ROUTINE_STATE } from '@advisor/contracts/dist/routines';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RoutinesWidget } from '@/components/widgets/ContinuityWidgets';
import { continuityView, lagChart, paceText, routinesView, scriptBackups } from '@/lib/continuity';
import { DEFAULT_THEME, timeSeriesOption } from '@/lib/dashboard';

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const NOW = Date.parse('2026-12-26T16:00:00.000Z');
const iso = (ms: number) => new Date(NOW - ms).toISOString();

const rman: BackupStatus = {
  database: 'PRD',
  recorded: true,
  ageMs: H,
  logAgeMs: 10 * MIN,
  logIntervalMs: 20 * MIN,
  intervalMs: H,
  lastRunOk: true,
};
const kind = (k: 'full' | 'incremental' | 'log', age: number, intervalMs: number | null) => ({
  kind: k,
  startedAt: iso(age + 10 * MIN),
  finishedAt: iso(age),
  durationMs: 10 * MIN,
  intervalMs,
});
const history = {
  database: 'PRD',
  failures24h: 0,
  kinds: [kind('full', 17 * H, D), kind('incremental', H, H), kind('log', 10 * MIN, 20 * MIN)],
};
const standby = {
  name: 'RESERVA',
  lagMs: 5 * MIN,
  appliedUntil: iso(5 * MIN),
  lastSyncAt: iso(4 * MIN),
  intervalMs: 20 * MIN,
  plannedDelayMs: null,
  destinationOk: true,
};
type Data = Parameters<typeof continuityView>[0];
const data = (over: Partial<Data> = {}): Data => ({
  generatedAt: new Date(NOW).toISOString(),
  instance: { name: 'ERP' } as InstanceDashboard['instance'],
  backups: [rman],
  backupHistory: [history],
  standbys: [standby],
  ...over,
});
const view = (over: Partial<Data> = {}, why: string | null = null) =>
  continuityView(data(over), () => why);
const tones = (v: ReturnType<typeof view>) => v.checks.map((c) => [c.key, c.tone]);

describe('Backup e DR (T-174)', () => {
  it('tudo lido e em dia: uma frase, o fluxo e cada item conferido', () => {
    const v = view();
    expect([v.tone, v.headline]).toEqual([
      'ok',
      'Backup em dia e banco de reserva com dados recentes',
    ]);
    expect(v.nodes.map((n) => [n.title, n.tone, n.pace, n.value])).toEqual([
      ['Backup completo', 'ok', 'todo dia', 'há 17 h'],
      ['Backup incremental', 'ok', 'de hora em hora', 'há 1 h'],
      ['Banco de reserva (DR)', 'ok', 'a cada 20 min', expect.stringMatching(/^dados até /)],
    ]);
    expect(v.checks.every((c) => c.tone === 'ok')).toBe(true);
    expect(v.checks).toHaveLength(5);
  });

  it('o que não foi lido nunca fica verde e diz o motivo', () => {
    const v = view({ backups: [], backupHistory: [], standbys: null }, 'Falta permissão.');
    expect(v.tone).toBe('unknown');
    expect(v.headline).toBe('Ainda não dá para confirmar o backup nem o banco de reserva');
    expect(tones(v)).toEqual([
      ['backup', 'unknown'],
      ['standby', 'unknown'],
    ]);
    expect(v.checks.every((c) => c.detail === 'Falta permissão.')).toBe(true);
    expect(v.nodes.map((n) => [n.tone, n.value])).toEqual([
      ['unknown', 'não verificado'],
      ['unknown', 'não verificado'],
      ['unknown', 'não verificado'],
    ]);
  });

  it('só um lado verificado: a frase diz o que falta', () => {
    expect(view({ standbys: null })).toMatchObject({
      tone: 'unknown',
      headline: 'Backup em dia; falta verificar o banco de reserva',
    });
    expect(view({ backups: [], backupHistory: [] }).headline).toBe(
      'Banco de reserva com dados recentes; falta verificar o backup',
    );
  });

  it('sem banco de reserva: neutro, nunca problema', () => {
    const v = view({ standbys: [] });
    expect([v.tone, v.headline]).toEqual([
      'ok',
      'Backup em dia; nenhum banco de reserva encontrado',
    ]);
    expect(v.nodes.at(-1)).toMatchObject({ tone: 'none', value: 'nenhum encontrado' });
  });

  it('defasagem: atenção no limite, grave no dobro; sem medida, não verificado', () => {
    const lag = (lagMs: number | null) =>
      view({
        standbys: [{ ...standby, lagMs, appliedUntil: lagMs === null ? null : iso(lagMs) }],
      });
    expect(lag(59 * MIN).tone).toBe('ok');
    expect(lag(60 * MIN)).toMatchObject({
      tone: 'warn',
      headline: 'O banco de reserva precisa de atenção',
    });
    expect(lag(120 * MIN).tone).toBe('bad');
    expect(lag(null).tone).toBe('unknown');
  });

  it('envio com erro não fica verde nem com a defasagem ainda baixa', () => {
    const v = view({ standbys: [{ ...standby, destinationOk: false }] });
    expect(v.tone).toBe('warn');
    expect(v.nodes.at(-1)!.tone).toBe('warn');
  });

  it('backup atrasado, com erro e log parado', () => {
    expect(view({ backups: [{ ...rman, ageMs: 8 * D }] }).tone).toBe('bad');
    expect(view({ backups: [{ ...rman, lastRunOk: false }] }).headline).toBe(
      'O backup precisa de atenção',
    );
    const log = view({ backups: [{ ...rman, logAgeMs: 3 * H }] });
    expect(tones(log)).toContainEqual(['rman:PRD:log', 'warn']);
    expect(tones(log)).toContainEqual(['rman:PRD', 'ok']);
  });

  it('erro já superado por um backup bom é informação, não alarme', () => {
    const v = view({ backupHistory: [{ ...history, failures24h: 1 }] });
    expect(tones(v)).toContainEqual(['rman:PRD:erros', 'none']);
    expect(v.tone).toBe('ok');
  });

  it('um tipo parado enquanto o outro cobre os dados fica neutro e diz por quê', () => {
    const v = view({
      backupHistory: [{ ...history, kinds: [kind('full', 3 * D, D), kind('incremental', H, H)] }],
    });
    expect(v.nodes[0]).toMatchObject({ tone: 'none' });
    expect(v.nodes[0]!.detail).toContain('mais tempo que o costume');
  });

  it('banco com reserva e sem backup de dados no histórico: não afirma nada', () => {
    const v = view({
      backups: [],
      backupHistory: [{ ...history, kinds: [kind('log', 10 * MIN, null)] }],
    });
    expect(tones(v)[0]).toEqual(['rman:PRD', 'unknown']);
  });

  it('RMAN vazio é grave, menos quando o backup por script funciona', () => {
    const empty = { ...rman, recorded: false, ageMs: 7 * D, logAgeMs: null, intervalMs: null };
    const script = { ...rman, database: 'noturno', intervalMs: D, logAgeMs: null };
    const none = view({ backups: [empty], backupHistory: [] });
    expect([none.tone, none.nodes[0]!.value]).toEqual(['bad', 'nenhum']);
    const both = { backups: [empty, script], backupHistory: [] };
    expect(view(both).tone).toBe('ok');
    expect(view(both).nodes[0]).toMatchObject({ title: 'Backup por script', tone: 'ok' });
    expect(scriptBackups(data(both)).map((b) => b.database)).toEqual(['noturno']);
  });

  it('ritmo em palavras', () => {
    expect([23.7 * H, 7 * D, 62 * MIN, 21 * MIN + 14_000, null].map((v) => paceText(v))).toEqual([
      'todo dia',
      'toda semana',
      'de hora em hora',
      'a cada 21 min',
      null,
    ]);
  });

  it('gráfico: dados em azul e os dois limites sempre à vista', () => {
    const c = lagChart(
      {
        key: 'standby:RESERVA',
        label: 'RESERVA',
        unit: 'ms',
        points: [
          [NOW - H, 5 * MIN],
          [NOW, null],
        ],
      },
      standby,
    );
    expect(c.series[0]!.points).toEqual([
      [NOW - H, 5],
      [NOW, null],
    ]);
    const o = timeSeriesOption(c.series, DEFAULT_THEME, c.options);
    const s = o.series[0] as unknown as {
      color: string;
      markLine: { data: { name: string; lineStyle: { color: string } }[] };
    };
    expect(s.color).toBe(DEFAULT_THEME.series[0]);
    expect(s.markLine.data.map((l) => [l.name, l.lineStyle.color])).toEqual([
      ['Atenção: 1 h', DEFAULT_THEME.warning],
      ['Grave: 2 h', DEFAULT_THEME.danger],
    ]);
  });
});

describe('Rotinas (T-174)', () => {
  const routine = (name: string, over: Partial<RoutineStatus> = {}): RoutineStatus => ({
    database: 'PRD',
    name,
    state: ROUTINE_STATE.SCHEDULED,
    lastRunAt: iso(2 * H),
    lastRunOk: true,
    durationMs: 9.1 * MIN,
    nextRunAt: iso(-22 * H),
    delayMs: 0,
    intervalMs: D,
    failures24h: 0,
    ...over,
  });
  const off = routine('ANTIGA', {
    state: ROUTINE_STATE.DISABLED,
    lastRunOk: false,
    nextRunAt: null,
  });

  it('desativada é neutra e não diz quando roda', () => {
    const v = routinesView({ total: 2, items: [routine('CARGA'), off] }, NOW);
    expect([v.tone, v.headline]).toEqual(['ok', 'Nenhuma rotina com falha ou atraso']);
    expect(v.rows[1]).toMatchObject({
      tone: 'none',
      status: 'Desativada',
      next: 'não vai rodar',
    });
    expect(v.rows[0]).toMatchObject({ duration: '9,1 min', database: null });
    expect(routinesView({ total: 1, items: [off] }, NOW).tone).toBe('none');
  });

  it('conta as que precisam de atenção e as que ficaram fora da lista', () => {
    const items = [
      routine('PARADA', { state: ROUTINE_STATE.BROKEN, lastRunOk: false }),
      routine('LENTA', { delayMs: 3 * H }),
      routine('CARGA'),
    ];
    const v = routinesView({ total: 25, items }, NOW);
    expect([v.tone, v.headline, v.hidden]).toEqual([
      'bad',
      '2 de 25 rotinas precisam de atenção',
      22,
    ]);
    expect(v.rows.map((r) => r.next)[1]).toBe('devia ter rodado há 3 h');
    expect(
      routinesView({ total: 1, items: [routine('X', { lastRunOk: false })] }, NOW).headline,
    ).toBe('1 de 1 rotina precisa de atenção');
  });

  it('sem leitura: não verificado, com os comandos separados do texto', () => {
    const html = renderToStaticMarkup(
      <RoutinesWidget
        d={{ routines: null } as InstanceDashboard}
        why={() => 'Coleta desligada: rode como SYSDBA: GRANT A TO C##M; GRANT B TO C##M;'}
      />,
    );
    expect(html).toContain('Rotinas não verificadas');
    expect(html).toContain('>GRANT A TO C##M;\nGRANT B TO C##M;</code>');
    expect(html).not.toContain('cont-ok');
  });
});
