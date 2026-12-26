import { describe, expect, it } from 'vitest';
import { decideEmail, SUMMARY_MAX_ITEMS, summarize } from './email-quota';
import type { AlertItem, AlertMessage } from './plan';
import { renderAlertEmail } from './render';

const base = {
  limits: { perOrganization: 10, perRecipient: 3 },
  organizationSent: 0,
  recipientSent: 0,
  waiting: false,
  othersUntold: 0,
};

describe('decideEmail', () => {
  it('envia até a última vaga da pessoa, que avisa do limite; depois segura', () => {
    const at = (recipientSent: number) => decideEmail({ ...base, recipientSent });
    expect([0, 1, 2, 3, 9].map(at)).toEqual(['send', 'send', 'last', 'hold', 'hold']);
  });

  it('a cota da organização guarda uma vaga para cada pessoa que ainda não soube', () => {
    const at = (organizationSent: number) =>
      decideEmail({ ...base, organizationSent, othersUntold: 2 });
    expect([6, 7, 9, 10].map(at)).toEqual(['send', 'last', 'last', 'hold']);
  });

  it('quem já tem alerta esperando não recebe um mais novo antes', () => {
    expect(decideEmail({ ...base, waiting: true })).toBe('hold');
    expect(decideEmail({ ...base, limits: {}, waiting: true })).toBe('hold');
  });

  it('sem limite configurado, sempre envia', () => {
    expect(decideEmail({ ...base, limits: {}, organizationSent: 1e6, recipientSent: 1e6 })).toBe(
      'send',
    );
  });
});

const T0 = new Date('2026-12-25T12:00:00Z');
const item = (findingId: string, over: Partial<AlertItem> = {}): AlertItem => ({
  findingId,
  severity: 'HIGH',
  title: `Problema ${findingId}`,
  meaning: 'Texto longo.',
  instanceName: 'ERP',
  since: T0.toISOString(),
  ...over,
});
const msg = (opened: AlertItem[], resolved: AlertItem[] = []): AlertMessage => ({
  organizationName: 'ACME',
  opened,
  resolved,
});
const state = (status: string) => ({
  status,
  first_seen_at: T0,
  resolved_at: status === 'RESOLVED' ? new Date(T0.getTime() + 60 * 60_000) : null,
});

describe('summarize', () => {
  it('cada problema aparece uma vez, com o estado de agora e o mais grave primeiro', () => {
    const [m, ...rest] = summarize(
      [
        msg([item('a'), item('b'), item('d')]),
        msg([item('c', { severity: 'CRITICAL' })], [item('a')]),
      ],
      new Map([
        ['a', state('RESOLVED')],
        ['b', state('RESOLVED')],
        ['c', state('NEW')],
        ['d', state('NEW')],
      ]),
    );
    expect(rest).toEqual([]);
    expect(m!.opened.map((i) => i.findingId)).toEqual(['c', 'd']);
    expect(m!.resolved.map((i) => [i.findingId, i.durationMs])).toEqual([
      ['a', 3_600_000],
      ['b', 3_600_000],
    ]);
  });

  it('nada fica de fora: o que não cabe vai no resumo seguinte, críticos primeiro', () => {
    const many = Array.from({ length: SUMMARY_MAX_ITEMS + 30 }, (_, i) =>
      item(`f${i}`, i % 10 ? {} : { severity: 'CRITICAL' }),
    );
    const out = summarize([msg(many)], new Map());
    expect(out.map((m) => m.opened.length)).toEqual([SUMMARY_MAX_ITEMS, 30]);
    expect(new Set(out.flatMap((m) => m.opened.map((i) => i.findingId))).size).toBe(130);
    expect(out[1]!.opened.some((i) => i.severity === 'CRITICAL')).toBe(false);

    const mail = renderAlertEmail('a@b.test', out[0]!, {
      appUrl: 'https://app.exemplo.test',
      orgId: 'o1',
    });
    expect(mail.subject).toBe('Resumo de alertas: 100 problemas, 13 críticos abertos');
    for (const i of out[0]!.opened) expect(mail.text).toContain(`/diagnosticos/${i.findingId}`);
    expect(mail.text).not.toContain('E mais');
  });
});

it('o último e-mail do dia leva o alerta normal e diz que o resto vem num resumo', () => {
  const mail = renderAlertEmail('a@b.test', msg([item('a')]), {
    appUrl: 'https://app.exemplo.test',
    orgId: 'o1',
    lastToday: true,
  });
  expect(mail.subject).toBe('[Alto] Problema a: ERP (último e-mail de hoje)');
  expect(mail.text).toContain('o limite diário foi atingido');
  expect(mail.text).toContain('Texto longo.');
});
