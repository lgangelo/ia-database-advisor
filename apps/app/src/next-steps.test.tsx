import type { BlockingResponse, FindingDetail } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FindingContent } from '@/app/orgs/[orgId]/diagnosticos/[findingId]/FindingView';
import { closingProof, liveText, startedAt } from '@/lib/finding-time';
import { nextSteps } from '@/lib/next-steps';

const T = '2026-12-26T12:00:00.000Z';
const min = (n: number) => new Date(Date.parse(T) + n * 60_000).toISOString();
type Ev = FindingDetail['evidence'][number];
const ev = (values: Ev['values'], over: Partial<Ev> = {}): Ev => ({
  ref: 'E1',
  role: 'detected',
  kind: 'series',
  description: 'x',
  metric: null,
  labels: null,
  points: null,
  values,
  truncated: false,
  windowStart: T,
  windowEnd: min(5),
  ...over,
});
const finding = (ruleId: string, evidence: Ev[], over: Partial<FindingDetail> = {}) =>
  ({
    id: 'f',
    instanceId: 'i',
    instanceName: 'Produção',
    engine: 'postgresql',
    ruleId,
    ruleVersion: 1,
    title: 'T',
    summary: 'Resumo.',
    subject: 'instance',
    severity: 'HIGH',
    dimension: 'performance',
    status: 'OPEN',
    firstSeenAt: min(5),
    lastSeenAt: min(12),
    occurrences: 3,
    resolvedAt: null,
    recommendation: 'Orientação geral.',
    ruleSetVersion: 1,
    params: { minSlowdownRatio: { value: 2, provisional: false } },
    statusChangedAt: T,
    statusChangedBy: null,
    evidence,
    ...over,
  }) satisfies FindingDetail;
const snapshot = (over: object = {}): BlockingResponse => ({
  snapshot: {
    collectedAt: min(6),
    sessions: [
      {
        sessionId: '4242',
        user: 'app',
        program: 'erp',
        transactionOpenMs: 1000,
        idleInTransaction: true,
        blockedCount: 4,
        ...over,
      },
    ],
  },
});

describe('passos específicos por regra (T-147)', () => {
  it('banco fora do ar: serviço, rede e log a partir do início', () => {
    const s = nextSteps(finding('DB-001', [ev({ from: T, downMs: 300_000 })]))!;
    expect(s).toHaveLength(3);
    expect(s[0]).toContain('PostgreSQL');
    expect(s[2]).not.toContain('T12:00');
  });
  it('bloqueio: aponta a sessão; parada e executando pedem ações diferentes', () => {
    const f = finding('DB-002', []);
    expect(nextSteps(f, snapshot())!.join(' ')).toMatch(/sessão 4242.*parada, sem executar/);
    expect(nextSteps(f, snapshot({ idleInTransaction: false }))![1]).toContain('em execução');
    expect(nextSteps(f, snapshot({ sessionId: null }))!.join(' ')).not.toContain('null');
    expect(nextSteps(f, null)).toBeNull();
  });
  it('não repete nos passos texto que vem do banco do cliente', () => {
    const s = nextSteps(finding('DB-002', []), snapshot({ user: 'maria', program: 'planilha' }))!;
    expect(s.join(' ')).not.toMatch(/maria|planilha/);
  });
  it('conexões: usa os números do pico', () => {
    const s = nextSteps(
      finding('DB-004', [ev({ peakRatio: 0.95, peakAt: T }), ev({ limitAtPeak: 100 })]),
    )!;
    expect(s[0]).toContain('95 de 100');
  });
  it('espera: o passo segue o tipo dominante; tipo desconhecido fica com o texto geral', () => {
    const waits = (v: Ev['values']) =>
      nextSteps(finding('DB-006', [ev(v, { metric: 'db_wait_duration_ms' })]));
    expect(waits({ buffer_io: 3, cpu: 1 })!.join(' ')).toMatch(/ir ao disco.*75%/);
    expect(waits({ cpu: 3 })![0]).toContain('processador');
    expect(waits({ novidade: 3 })).toBeNull();
    expect(waits({ constructor: 3 })).toBeNull();
  });
  it('consulta lenta: separa mudança de caminho de espera', () => {
    const d = ev({ baselineMs: 10, recentMs: 100 });
    const r = (a: number, b: number) =>
      ev({ logicalReadsBaseline: a, logicalReadsRecent: b, cpuMsBaseline: 5, cpuMsRecent: 5 });
    expect(nextSteps(finding('DB-007', [d, r(10, 100)]))![1]).toContain('mudou de caminho');
    expect(nextSteps(finding('DB-007', [d, r(10, 11)]))![1]).toContain('Procure espera');
    expect(nextSteps(finding('DB-007', [d]))![1]).toBe(
      'Compare o plano de execução atual com o anterior.',
    );
  });
  it('conflitos, crescimento e estatísticas usam o que foi medido', () => {
    expect(nextSteps(finding('DB-003', [ev({ count: 7, intervals: 3 })]))![0]).toContain('7');
    expect(
      nextSteps(
        finding('DB-005', [ev({ growthBytes: 1, bytesPerDay: 1024 ** 3 })], { subject: 'erp' }),
      )![0],
    ).toMatch(/erp cresce 1.*GB? por dia|erp cresce 1.*GiB por dia/);
    expect(
      nextSteps(
        finding('DB-009', [
          ev({ 'public.a': 0.3, 'public.b': 2.5 }, { metric: 'db_table_stats_modified_rows' }),
        ]),
      )![0],
    ).toMatch(/public\.b: 250%/);
  });
  it('sem evidência ou sem passos para a regra: orientação geral', () => {
    for (const id of [
      'DB-001',
      'DB-003',
      'DB-004',
      'DB-005',
      'DB-006',
      'DB-007',
      'DB-009',
      'DB-099',
    ])
      expect(nextSteps(finding(id, []))).toBeNull();
  });
});

describe('tempo e prova de encerramento (T-147)', () => {
  const measured = ev({ from: T, durationMs: 300_000 });
  it('só diz "acontecendo" quando o início foi medido', () => {
    const now = new Date(min(12));
    expect(liveText(finding('DB-002', [measured]), now)).toBe(
      'Acontecendo há 12 min · confirmado agora há pouco',
    );
    expect(liveText(finding('DB-003', [ev({ from: T, count: 2 })]), now)).toContain(
      'Detectado há 7 min',
    );
    expect(startedAt(finding('DB-002', [ev({ from: 'x', durationMs: 1 })])).measured).toBe(false);
  });
  it('resolvido mostra duração, motivo e nenhum passo em aberto', () => {
    const f = finding(
      'DB-002',
      [
        measured,
        ev(
          { reason: 'nenhuma sessão bloqueada na janela' },
          { role: 'resolved', kind: 'resolution' },
        ),
      ],
      { status: 'RESOLVED', resolvedAt: min(30) },
    );
    expect(closingProof(f)).toEqual({
      lasted: '30 min',
      measured: true,
      reason: 'nenhuma sessão bloqueada na janela',
    });
    const html = renderToStaticMarkup(
      <FindingContent finding={f} cause={null} blocking={snapshot()} base="/orgs/x" />,
    );
    expect(html).toContain('O problema passou');
    expect(html).toContain('Se acontecer de novo');
    expect(html).not.toContain('steps-list');
    expect(html).not.toContain('Acontecendo');
  });
  it('mostra quem está cuidando, como texto', () => {
    const html = renderToStaticMarkup(
      <FindingContent
        finding={finding('DB-002', [], { status: 'ACKNOWLEDGED', statusChangedBy: '<b>Ana</b>' })}
        cause={null}
        base="/orgs/x"
      />,
    );
    expect(html).toContain('Em tratamento');
    expect(html).toContain('<bdi>&lt;b&gt;Ana&lt;/b&gt;</bdi>');
  });
});
