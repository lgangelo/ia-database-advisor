import type { AlertDestination } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import {
  ALERT_LEVELS,
  alertAudience,
  alertProblem,
  dailyLimitText,
  isTelegramUrl,
  levelValue,
} from '@/lib/alerts';
import { activeNav, orgNav } from '@/lib/workspace';

const base: AlertDestination = {
  id: '0193f6c2-0000-7000-8000-000000000001',
  channel: 'telegram',
  name: 'Plantão',
  target: 'Grupo',
  minSeverity: 'HIGH',
  notifyResolved: true,
  enabled: true,
  state: 'active',
  lastError: null,
  lastSentAt: null,
  dailyLimit: null,
};

describe('alertas', () => {
  it('explica só o que pede atenção, sem mostrar código interno', () => {
    expect(alertProblem(base)).toBeNull();
    expect(alertProblem({ ...base, state: 'paused' })).toBeNull();
    expect(alertProblem({ ...base, state: 'link_expired' })).toContain('Gere outro');
    expect(
      alertProblem({ ...base, state: 'failing', lastError: 'telegram_chat_unreachable' }),
    ).toContain('bloqueado');
    expect(
      alertProblem({
        ...base,
        channel: 'teams',
        state: 'failing',
        lastError: 'teams_webhook_rejected',
      }),
    ).toContain('troque o endereço');
    expect(alertProblem({ ...base, state: 'failing', lastError: 'codigo_novo' })).toBe(
      'O último envio falhou. Tentaremos de novo.',
    );
  });

  it('limite diário: diz quantos alertas esperam e quando chegam', () => {
    const text = (waiting: number) =>
      dailyLimitText(
        { ...base, dailyLimit: { waiting, resumesAt: '2026-12-27T03:00:00Z' } },
        'America/Sao_Paulo',
      );
    expect(dailyLimitText(base)).toBeNull();
    expect(text(0)).toContain('Novos alertas chegam num resumo a partir de 27/12, 00:00');
    expect(text(1)).toContain('1 alerta espera e chega');
    expect(text(3)).toContain('3 alertas esperam e chegam');
  });

  it('diz quem deixa de receber', () => {
    expect(alertAudience(base)).toContain('Todos que leem os alertas de Plantão no Telegram');
    expect(alertAudience({ ...base, channel: 'email', name: 'Ana' })).toMatch(/^Ana\. Os outros/);
  });

  it('toda gravidade da API tem uma opção na tela', () => {
    for (const s of ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const) {
      expect(ALERT_LEVELS.map((l) => l.value)).toContain(levelValue(s));
    }
  });

  it('só abre link do Telegram', () => {
    expect(isTelegramUrl('https://t.me/bot?start=x')).toBe(true);
    expect(isTelegramUrl('https://t.me.exemplo.test/bot')).toBe(false);
    expect(isTelegramUrl('javascript:alert(1)')).toBe(false);
  });

  it('está no menu', () => {
    expect(orgNav('o1', 'viewer', true).map((i) => i.key)).toContain('alertas');
    expect(activeNav('/orgs/o1/alertas', 'o1')).toBe('alertas');
  });
});
