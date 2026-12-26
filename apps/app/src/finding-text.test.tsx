import type { FindingDetail, FindingSummary } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FindingContent } from '@/app/orgs/[orgId]/diagnosticos/[findingId]/FindingView';
import { blockingCause, readableText, readableValue, valueLabel } from '@/lib/finding-text';

const AT = '2026-12-25T20:39:44.844Z';
const id = (n: number) => `0193f6c2-0000-7000-8000-${String(n).padStart(12, '0')}`;
const date = () => '25/12 17:39';

/** Os dois achados do laboratório de bloqueio (2026-12-25). */
function finding(over: Partial<FindingDetail> = {}): FindingDetail {
  return {
    id: id(6),
    instanceId: id(1),
    instanceName: 'Laboratório',
    engine: 'postgresql',
    ruleId: 'DB-006',
    ruleVersion: 4,
    title: 'Waits elevados',
    summary: `Em média, 4,0 tarefa(s) ficaram esperando ao mesmo tempo por 9 min 14 s, a partir de ${AT} (pico de 4,0); principais classes de espera: lock (100%).`,
    subject: 'instance',
    severity: 'MEDIUM',
    dimension: 'performance',
    status: 'OPEN',
    firstSeenAt: AT,
    lastSeenAt: AT,
    occurrences: 6,
    resolvedAt: null,
    recommendation: 'Olhe a classe de espera dominante antes de agir.',
    ruleSetVersion: 17,
    params: { minDurationMs: { value: 300_000, provisional: false } },
    statusChangedAt: AT,
    statusChangedBy: null,
    evidence: [
      {
        ref: 'E2',
        role: 'detected',
        kind: 'series',
        description: 'Média por classe.',
        metric: 'db_wait_duration_ms',
        labels: null,
        values: { lock: 4 },
        points: null,
        truncated: false,
        windowStart: AT,
        windowEnd: AT,
      } as unknown as FindingDetail['evidence'][number],
    ],
    ...over,
  };
}
const blocked = finding({ id: id(2), ruleId: 'DB-002', title: 'Sessões bloqueadas' });

describe('texto dos achados', () => {
  it('troca horário ISO e plural entre parênteses', () => {
    expect(readableText(`desde ${AT}, com pico de 4 sessão(ões) (bancos: erp).`, date)).toBe(
      'desde 25/12 17:39, com pico de 4 sessões (bancos: erp).',
    );
    expect(readableText('1 deadlock(s) em 3 coleta(s) diferentes')).toBe(
      '1 deadlock em 3 coletas diferentes',
    );
    expect(readableText('Em média, 1,0 tarefa(s); 0 janela(s) semanal(is) e 0 diária(s)')).toBe(
      'Em média, 1,0 tarefa; 0 janelas semanais e 0 diárias',
    );
    expect(readableText('1 índice(s) comum(ns) nunca usado(s) desde')).toBe(
      '1 índice comum nunca usado desde',
    );
    expect(readableText('3 índice(s) comum(ns) nunca usado(s) desde')).toBe(
      '3 índices comuns nunca usados desde',
    );
    expect(readableText('No banco erp, 2 tabela(s): public.t1 (250,0%)')).toBe(
      'No banco erp, 2 tabelas: public.t1 (250,0%)',
    );
  });

  it('valores com unidade; nome desconhecido fica como veio', () => {
    expect(readableValue('durationMs', 309_186)).toBe('5 min 9 s');
    expect(readableValue('minDurationMs', 300_000)).toBe('5 min');
    expect(readableValue('minDeltaMs', 10)).toBe('10 ms');
    expect(readableValue('saturationRatio', 0.85)).toBe('85%');
    expect(readableValue('minSlowdownRatio', 2)).toBe('2');
    expect(readableValue('peakAt', AT, date)).toBe('25/12 17:39');
    expect(readableValue('ongoing', true)).toBe('sim');
    expect(readableValue('advisor_lab', 4)).toBe('4');
    expect(valueLabel('advisor_lab')).toBe('advisor_lab');
    expect(valueLabel('toString')).toBe('toString');
  });
});

describe('causa do bloqueio', () => {
  const open: FindingSummary[] = [blocked];
  it('liga a espera por lock ao bloqueio aberto no mesmo banco', () => {
    expect(blockingCause(finding(), open)?.id).toBe(id(2));
  });
  it('não liga sem lock dominante, em outro banco ou sem bloqueio aberto', () => {
    const base = finding().evidence[0]!;
    const disk = finding({ evidence: [{ ...base, values: { lock: 1, io_data: 3 } }] });
    expect(blockingCause(disk, open)).toBeNull();
    expect(blockingCause(finding(), [{ ...blocked, instanceId: id(9) }])).toBeNull();
    expect(blockingCause(finding(), [])).toBeNull();
    expect(blockingCause(finding({ status: 'RESOLVED' }), open)).toBeNull();
  });
});

describe('tela do achado', () => {
  it('significado e ação primeiro; técnico recolhido e sem nome interno à mostra', () => {
    const html = renderToStaticMarkup(
      <FindingContent finding={finding()} cause={blocked} base="/orgs/o1" />,
    );
    expect(html).toContain('<h1>O banco está esperando demais</h1>');
    expect(html).toContain('Waits elevados');
    expect(html).toContain('Comece por outro problema');
    expect(html).toContain(`/orgs/o1/diagnosticos/${id(2)}`);
    expect(html).toContain('4,0 tarefas ficaram');
    expect(html).not.toContain('T20:39');
    expect(html).toContain('<details class="panel technical">');
    expect(html).not.toContain('>minDurationMs<');
    expect(html.indexOf('O que fazer')).toBeLessThan(html.indexOf('Detalhes técnicos'));
  });
});

describe('quem está segurando, só na DB-002 (T-123)', () => {
  const blocking = {
    snapshot: {
      collectedAt: AT,
      sessions: [
        {
          sessionId: '4242',
          user: 'app',
          program: null,
          transactionOpenMs: 1000,
          idleInTransaction: true,
          blockedCount: 4,
        },
      ],
    },
  };
  const page = (f: FindingDetail, b: typeof blocking | null) =>
    renderToStaticMarkup(<FindingContent finding={f} cause={null} blocking={b} base="/orgs/x" />);

  it('fica acima de "O que fazer"', () => {
    const out = page(blocked, blocking);
    expect(out).toContain('Sessão 4242');
    expect(out.indexOf('Quem está segurando')).toBeLessThan(out.indexOf('O que fazer'));
  });

  it('não aparece em outro achado nem quando a leitura falhou', () => {
    expect(page(finding(), blocking)).not.toContain('Quem está segurando');
    expect(page(blocked, null)).not.toContain('Quem está segurando');
  });
});
