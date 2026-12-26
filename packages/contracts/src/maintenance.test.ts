import { describe, expect, it } from 'vitest';
import { saveMaintenanceWindowRequestSchema } from './http/maintenance';

const base = {
  name: ' Troca de disco ',
  target: { type: 'server', id: '0193f6c2-0000-7000-8000-000000000001' },
};
const once = (over: object = {}) => ({
  ...base,
  schedule: {
    kind: 'once',
    timezone: 'America/Sao_Paulo',
    start: '2026-12-27T22:00',
    end: '2026-12-28T02:00',
    ...over,
  },
});
const weekly = (over: object = {}) => ({
  ...base,
  schedule: {
    kind: 'weekly',
    timezone: 'America/Sao_Paulo',
    weekdays: [6, 0, 6],
    startTime: '22:00',
    endTime: '02:00',
    ...over,
  },
});
const ok = (v: unknown) => saveMaintenanceWindowRequestSchema.safeParse(v).success;

describe('janela de manutenção', () => {
  it('aceita a única e a semanal, sem dia repetido', () => {
    expect(ok(once())).toBe(true);
    const parsed = saveMaintenanceWindowRequestSchema.parse(weekly());
    expect(parsed.name).toBe('Troca de disco');
    expect(parsed.schedule).toMatchObject({ weekdays: [0, 6] });
  });

  it('recusa horário impossível, longo demais ou sem dia', () => {
    for (const bad of [
      once({ end: '2026-12-27T22:00' }),
      once({ end: '2027-02-27T22:00' }),
      once({ start: '2026-02-31T10:00' }),
      once({ start: '2026-13-01T10:00' }),
      once({ start: '2026-12-27T24:00' }),
      weekly({ weekdays: [] }),
      weekly({ weekdays: [7] }),
      weekly({ endTime: '22:00' }),
    ]) {
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('só aceita fuso com nome conhecido', () => {
    expect(ok(once({ timezone: 'UTC' }))).toBe(true);
    for (const timezone of ['+03:00', 'EST5EDT4', 'Lua/Mar', "UTC'; --", '']) {
      expect(ok(once({ timezone })), timezone).toBe(false);
    }
  });
});
