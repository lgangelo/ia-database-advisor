import { type MonthlyBank, type MonthlySummary, monthlySummarySchema } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MonthlySummaryView } from '@/components/report/MonthlySummaryView';
import {
  backupCell,
  chooseMonth,
  comparisonNote,
  gaps,
  headline,
  numbers,
  percent,
  uptimeCell,
} from '@/lib/monthly-summary';
import { activeNav, orgNav } from '@/lib/workspace';

const ORG = '0193f6a0-1111-7222-8333-00000000000a';
const START = Date.parse('2026-12-01T03:00:00Z');
const END = Date.parse('2027-01-01T03:00:00Z');
const H = 60 * 60_000;

function bank(over: Partial<MonthlyBank> = {}): MonthlyBank {
  return {
    id: '0193f6a0-1111-7222-8333-000000000001',
    name: 'ERP',
    engine: 'postgresql',
    environment: 'production',
    addedOn: null,
    coverage: {
      level: 'good',
      ratio: 0.99,
      observedMs: 30 * 24 * H,
      unreadDays: 0,
      lastSampleAt: '2027-01-01T02:59:00.000Z',
    },
    uptime: { ratio: 0.997, downMs: 2 * H },
    size: { bytes: 5e9, day: '2026-12-31', growthBytes: 1e9, since: '2026-12-01' },
    backups: {
      day: '2026-12-31',
      total: 4,
      ok: 4,
      fresh: 0,
      worst: [],
      daysChecked: 31,
      daysBad: 0,
    },
    ...over,
  };
}

function summary(over: Partial<MonthlySummary> = {}): MonthlySummary {
  const totals = {
    opened: 3,
    resolved: 2,
    openAtEnd: 1,
    meanResolveMs: 5 * H,
    downMs: 2 * H,
    uptimeRatio: 0.997,
    sizeBytes: 5e9,
    growthBytes: 1e9,
    banks: 1,
    complete: true,
  };
  return monthlySummarySchema.parse({
    version: 1,
    month: '2026-12',
    timeZone: 'America/Sao_Paulo',
    organizationName: 'Acme Indústria',
    closed: true,
    generatedAt: '2027-01-02T03:10:00.000Z',
    startMs: START,
    endMs: END,
    measuredUntilMs: END,
    totals,
    suppressed: 0,
    previous: { ...totals, month: '2026-11', opened: 5 },
    attention: [
      {
        title: 'Backup atrasado ou ausente',
        meaning: 'Pode não haver cópia recente dos dados.',
        action: 'Confira a rotina de backup.',
        severity: 'HIGH',
        where: ['ERP'],
        more: 2,
        since: '2026-12-15T12:00:00.000Z',
        acknowledged: true,
        findingId: '0193f6a0-1111-7222-8333-0000000000f1',
      },
    ],
    banks: [bank()],
    ...over,
  });
}
const noData = bank({
  name: 'Folha',
  coverage: { level: 'none', ratio: 0, observedMs: 0, unreadDays: 0, lastSampleAt: null },
  uptime: null,
  size: null,
  backups: null,
});
const render = (s: MonthlySummary) =>
  renderToStaticMarkup(<MonthlySummaryView summary={s} base={`/orgs/${ORG}`} />);

describe('resumo mensal na tela (E10-33)', () => {
  it('mês fechado: números, comparação, atenção com o que fazer e link', () => {
    const html = render(summary());
    expect(html).toContain('Dezembro de 2026');
    expect(html).toContain('Em novembro: 5 abertos');
    expect(html).toContain('Confira a rotina de backup.');
    expect(html).toContain('ERP e mais 2');
    expect(html).toContain('a equipe já está cuidando');
    expect(html).toContain(`/orgs/${ORG}/diagnosticos/0193f6a0-1111-7222-8333-0000000000f1`);
    expect(html).toContain('Fechado em 02/01/2027');
    expect(html).not.toContain('Mês em andamento');
    expect(html).not.toContain('O que este resumo não sabe');
    expect(comparisonNote(summary())).toBeNull();
  });

  it('mês em andamento: avisa que é parcial e não compara', () => {
    const s = summary({ closed: false, previous: null, measuredUntilMs: START + 5 * 24 * H });
    const html = render(s);
    expect(html).toContain('As medidas dos bancos vão até 05/12/2026');
    expect(html).not.toContain('Em novembro');
    expect(headline(s)).toContain('1 problema segue aberto agora');
    expect(render({ ...s, measuredUntilMs: START })).toContain('aparecem no dia 3');
  });

  it('sem dado: diz que faltou, nunca que está tudo bem', () => {
    const s = summary({
      attention: [],
      banks: [noData],
      totals: {
        ...summary().totals,
        openAtEnd: 0,
        meanResolveMs: null,
        downMs: null,
        uptimeRatio: null,
        sizeBytes: null,
        growthBytes: null,
        complete: false,
      },
    });
    expect(headline(s)).toContain('não bastam');
    expect(numbers(s).map((n) => n.value)).toEqual(['Sem dados', '3', '—', 'Sem dados']);
    expect(gaps(s)).toEqual([
      'Folha: nenhum dado chegou.',
      'Backup não verificado: Folha. Não quer dizer que não exista.',
    ]);
    const html = render(s);
    expect(html).toContain('mas faltaram dados');
    expect(html).not.toMatch(/100%|Em dia/);
    expect(comparisonNote(s)).toContain('com cuidado');
    expect(comparisonNote(summary({ previous: null }))).toContain('Não há resumo de novembro');
  });

  it('cobertura baixa não vira percentual; banco novo e agente parado são explicados', () => {
    const low = bank({
      addedOn: '2026-12-10',
      coverage: {
        level: 'low',
        ratio: 0.3,
        observedMs: 6 * 24 * H,
        unreadDays: 2,
        lastSampleAt: '2026-12-16T12:00:00.000Z',
      },
      uptime: { ratio: 1, downMs: 0 },
    });
    expect(uptimeCell(low).value).toBe('Dados insuficientes');
    expect(gaps(summary({ banks: [low], suppressed: 1 }))).toEqual([
      'ERP: acompanhado desde 10/12, quando foi cadastrado; só 30% do tempo teve dados; o último chegou em 16/12; 2 dias não foram lidos pela plataforma.',
      '1 problema silenciado pela equipe ficou fora das contas.',
    ]);
  });

  it('backup: fora do prazo com o motivo; em dia no fim, mas com dias ruins', () => {
    const b = bank().backups!;
    expect(
      backupCell(
        bank({ backups: { ...b, ok: 1, worst: [{ name: 'erp', state: 'missing' }], daysBad: 9 } }),
      ),
    ).toEqual({
      value: '3 de 4 fora do prazo (31/12)',
      note: 'erp: sem backup; e mais 2',
      bad: true,
    });
    expect(backupCell(bank({ backups: { ...b, daysBad: 2 } })).note).toBe(
      'fora do prazo em 2 dias do mês',
    );
  });

  it('qualquer queda impede o 100%', () => {
    expect(percent(1)).toBe('100%');
    expect(percent(0.999999)).toBe('99,99%');
    expect(percent(0.9975)).toBe('99,75%');
  });

  it('muitos bancos: mostra 12 e diz quantos são', () => {
    const banks = Array.from({ length: 30 }, (_, i) =>
      bank({ id: `0193f6a0-1111-7222-8333-${String(i).padStart(12, '0')}`, name: `Banco ${i}` }),
    );
    const html = render(summary({ banks }));
    expect(html).toContain('Banco 11');
    expect(html).not.toContain('Banco 12');
    expect(html).toContain('de 30.');
  });

  it('escolha do mês: o do endereço, senão o último fechado, senão o atual', () => {
    const email = { available: false, enabled: false };
    const list = {
      months: [
        { month: '2027-01', closed: false },
        { month: '2026-12', closed: true },
      ],
      email,
    };
    expect(chooseMonth(list, '2026-11')).toBe('2026-11');
    expect(chooseMonth(list, 'abc')).toBe('2026-12');
    expect(chooseMonth({ months: list.months.slice(0, 1), email }, null)).toBe('2027-01');
  });

  it('menu: quem lê a organização vê; o financeiro não', () => {
    const item = (role: 'viewer' | 'billing') =>
      orgNav(ORG, role, true).find((i) => i.key === 'resumo');
    expect(item('viewer')?.group).toBe('acompanhar');
    expect(item('billing')).toBeUndefined();
    expect(activeNav(`/orgs/${ORG}/resumo`, ORG)).toBe('resumo');
  });
});
