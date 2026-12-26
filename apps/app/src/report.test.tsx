import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ReportFinding,
  type TechnicalReport,
  technicalReportSchema,
} from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TechnicalReportView } from '@/components/report/TechnicalReportView';

const INST = '0193f6a0-1111-7222-8333-000000000001';
const END = Date.parse('2026-12-24T12:00:00Z');
const DAY = 24 * 60 * 60_000;
const LONG =
  'Texto muito longo para conferir a quebra de linha na impressão, com um identificador sem espaços ' +
  'schema_muito_longo.tabela_com_nome_enorme_que_nao_cabe_na_coluna_da_tabela_do_laudo_impresso_' +
  'em_A4_e_precisa_quebrar e mais texto. '.repeat(3);

function finding(i: number, over: Partial<ReportFinding> = {}): ReportFinding {
  const severities = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const;
  return {
    id: `0193f6c2-0000-7000-8000-${String(i).padStart(12, '0')}`,
    instanceId: INST,
    instanceName: 'ERP',
    engine: 'postgresql',
    ruleId: `DB-00${(i % 9) + 1}`,
    ruleVersion: 2,
    title: `Achado ${i}`,
    summary: `Resumo do achado ${i}.`,
    subject: `banco_${i}`,
    severity: severities[i % 5]!,
    dimension: 'performance',
    status: 'OPEN',
    firstSeenAt: new Date(END - DAY).toISOString(),
    lastSeenAt: new Date(END - 60_000).toISOString(),
    occurrences: i + 1,
    resolvedAt: null,
    recommendation: 'Recomendação objetiva.',
    ruleSetVersion: 17,
    evidence: [
      {
        ref: 'E1',
        role: 'detected',
        kind: 'threshold',
        description: 'Waits acima do limiar.',
        metric: 'db_wait_duration_ms',
        labels: null,
        values: { valor: 1234.5, limiar: 1000, provisorio: true },
        truncated: false,
        windowStart: new Date(END - 15 * 60_000).toISOString(),
        windowEnd: new Date(END).toISOString(),
      },
    ],
    evidenceTruncated: i % 2 === 0,
    ...over,
  };
}

function report(over: Partial<TechnicalReport> = {}): TechnicalReport {
  return technicalReportSchema.parse({
    reportVersion: 1,
    generatedAt: new Date(END).toISOString(),
    organizationName: 'Acme Indústria',
    instance: {
      id: INST,
      agentId: '0193f6c2-0000-7000-8000-0000000000a1',
      name: 'ERP produção',
      engine: 'postgresql',
      environment: 'production',
      collectionIntervalSeconds: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    period: { range: '7d', startMs: END - 7 * DAY, endMs: END, observedFromMs: END - 7 * DAY },
    summary: {
      conclusive: true,
      headline: 'Nenhum problema em aberto nas regras avaliadas.',
      points: ['A coleta cobriu 99,5% do período.'],
    },
    coverage: {
      level: 'good',
      ratio: 0.995,
      firstSampleAt: new Date(END - 7 * DAY).toISOString(),
      lastSampleAt: new Date(END).toISOString(),
      collectors: [
        {
          collector: 'postgresql.instance',
          cycle: 'fast',
          intervalMs: 60_000,
          samples: 10080,
          coveredRatio: 0.995,
          gapCount: 1,
          longestGapMs: 50 * 60_000,
          lastSampleAt: new Date(END).toISOString(),
          state: 'ok',
        },
        {
          collector: 'postgresql.statements',
          cycle: 'slow',
          intervalMs: 300_000,
          samples: 0,
          coveredRatio: 0,
          gapCount: 1,
          longestGapMs: 7 * DAY,
          lastSampleAt: null,
          state: 'error',
        },
      ],
      gaps: [{ startMs: END - 3 * DAY, endMs: END - 3 * DAY + 50 * 60_000 }],
      gapCount: 1,
    },
    availability: { samples: 10080, upRatio: 1, downtimeMs: 0, lastDownAt: null },
    capacity: {
      databases: [
        {
          database: 'erp',
          firstBytes: 10e9,
          lastBytes: 17e9,
          firstAt: new Date(END - 7 * DAY).toISOString(),
          lastAt: new Date(END).toISOString(),
          growthBytes: 7e9,
          growthPerDayBytes: 1e9,
        },
      ],
      databasesTruncated: false,
      connections: {
        peak: 80,
        peakAt: new Date(END - DAY).toISOString(),
        usableMax: 97,
        peakUsageRatio: 80 / 97,
      },
      tablespaces: [],
    },
    findings: {
      open: [],
      acknowledged: [],
      suppressed: [],
      resolved: [],
      totals: { open: 0, acknowledged: 0, suppressed: 0, resolved: 0 },
      truncated: false,
    },
    rules: [
      {
        id: 'DB-001',
        version: 2,
        title: 'Banco indisponível',
        evaluable: true,
        missingMetrics: [],
      },
      {
        id: 'DB-007',
        version: 4,
        title: 'Regressão SQL',
        evaluable: false,
        missingMetrics: ['db_statement_executions', 'db_statement_duration_ms'],
      },
    ],
    ruleSetVersion: 17,
    limitations: [
      {
        kind: 'extension',
        subject: 'DB-007',
        text: 'Regra DB-007 (Regressão SQL) não pôde ser avaliada.',
      },
      { kind: 'scope', subject: 'escopo', text: 'O laudo não avalia o sistema operacional.' },
    ],
    ...over,
  });
}

const render = (r: TechnicalReport) =>
  renderToStaticMarkup(<TechnicalReportView report={r} format={{ timeZone: 'UTC' }} />);

/** Com REPORT_PREVIEW_DIR, grava o HTML com o CSS do laudo para conferir a impressão (Edge/Chrome). */
function preview(name: string, html: string) {
  const dir = process.env.REPORT_PREVIEW_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const css = readFileSync(
    join(__dirname, 'app/orgs/[orgId]/servidores/bancos/[instanceId]/laudo/report.css'),
    'utf8',
  );
  writeFileSync(
    join(dir, `${name}.html`),
    `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><style>body{font-family:system-ui,sans-serif;margin:0}${css}</style></head><body><main>${html}</main></body></html>`,
  );
}

describe('laudo técnico — apresentação (T-114)', () => {
  it('0 achados: grupos vazios dizem isso; identificação, cobertura e limitações presentes', () => {
    const html = render(report());
    preview('laudo-0-achados', html);
    expect(html).toContain('<h1>ERP produção</h1>');
    expect(html).toContain('Acme Indústria');
    expect(html).toContain('Nenhum problema em aberto.');
    expect(html).toContain('Nenhum problema resolvido no período.');
    expect(html).toContain('Boa');
    expect(html).toContain('Regra DB-007 (Regressão SQL) não pôde ser avaliada.');
    expect(html).toContain('24/12/2026');
    expect(html).not.toMatch(/Health Score<\/|nota \d/);
    expect(html).not.toContain('Laudo não conclusivo');
  });

  it('não conclusivo: aviso explícito', () => {
    const html = render(
      report({
        summary: {
          conclusive: false,
          headline: 'Não houve coleta neste período: não é possível avaliar o banco.',
          points: [],
        },
        coverage: { ...report().coverage, level: 'none', ratio: null, collectors: [], gaps: [] },
      }),
    );
    preview('laudo-sem-dados', html);
    expect(html).toContain('Laudo não conclusivo');
    expect(html).toContain('Sem coleta');
    expect(html).toContain('Nenhum coletor informado');
  });

  it('1 achado: severidade, regra e versão, recomendação e evidência com valores', () => {
    const f = finding(1, { severity: 'HIGH', title: 'Sessões bloqueadas' });
    const html = render(
      report({
        findings: {
          open: [f],
          acknowledged: [],
          suppressed: [],
          resolved: [],
          totals: { open: 1, acknowledged: 0, suppressed: 0, resolved: 0 },
          truncated: false,
        },
      }),
    );
    preview('laudo-1-achado', html);
    expect(html).toContain('Em aberto, ainda não reconhecidos (1)');
    expect(html).toContain('Sessões bloqueadas');
    expect(html).toContain('regra DB-002 v2 (conjunto v17)');
    expect(html).toContain('Recomendação:</span> Recomendação objetiva.');
    expect(html).toContain('valor: 1.234,5; limiar: 1.000; provisorio: sim');
  });

  it('100 achados e textos longos: todos listados, corte informado quando a API corta', () => {
    const open = Array.from({ length: 100 }, (_, i) =>
      finding(i, i % 10 === 0 ? { summary: LONG, recommendation: LONG, subject: LONG } : {}),
    );
    const html = render(
      report({
        instance: { ...report().instance, name: `ERP ${'nome-longo-'.repeat(8)}` },
        summary: { conclusive: true, headline: LONG, points: [LONG, LONG] },
        findings: {
          open,
          acknowledged: [],
          suppressed: [],
          resolved: [],
          totals: { open: 130, acknowledged: 0, suppressed: 0, resolved: 0 },
          truncated: true,
        },
      }),
    );
    preview('laudo-100-achados', html);
    expect(html.match(/class="report-finding sev-/g)).toHaveLength(100);
    expect(html).toContain('Em aberto, ainda não reconhecidos (130)');
    expect(html).toContain('Listados 100 de 130');
    expect(html).toContain('(só as mais recentes)');
  });
});
