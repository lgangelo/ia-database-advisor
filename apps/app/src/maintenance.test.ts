import { describe, expect, it } from 'vitest';
import { maintenanceText, scheduleText, zoneLabel, zoneOptions } from '@/lib/maintenance';

const tz = 'America/Sao_Paulo';

describe('janelas de manutenção', () => {
  it('diz o horário em uma frase, no fuso cadastrado', () => {
    expect(
      scheduleText({
        kind: 'once',
        timezone: tz,
        start: '2026-12-27T22:00',
        end: '2026-12-27T23:30',
      }),
    ).toBe('27/12/2026, das 22:00 às 23:30 (Brasília)');
    expect(
      scheduleText({
        kind: 'once',
        timezone: 'UTC',
        start: '2026-12-31T22:00',
        end: '2027-01-01T02:00',
      }),
    ).toBe('De 31/12/2026 às 22:00 até 01/01/2027 às 02:00 (UTC)');
    const weekly = { kind: 'weekly', timezone: tz, startTime: '22:00', endTime: '02:00' } as const;
    expect(scheduleText({ ...weekly, weekdays: [0, 5, 6] })).toBe(
      'Toda semana: dom, sex e sáb, das 22:00 às 02:00 do dia seguinte (Brasília)',
    );
    expect(scheduleText({ ...weekly, weekdays: [0, 1, 2, 3, 4, 5, 6], endTime: '23:00' })).toBe(
      'Todo dia, das 22:00 às 23:00 (Brasília)',
    );
  });

  it('marca só o problema que está em manutenção', () => {
    const now = new Date(2026, 11, 26, 12, 0);
    const until = (d: number, h: number) => new Date(2026, 11, d, h, 0).toISOString();
    expect(maintenanceText({}, now)).toBeNull();
    expect(maintenanceText({ maintenanceUntil: until(26, 14) }, now)).toBe(
      'Em manutenção até 14:00',
    );
    expect(maintenanceText({ maintenanceUntil: until(27, 2) }, now)).toBe(
      'Em manutenção até 27/12 às 02:00',
    );
  });

  it('oferece os fusos do Brasil, o do navegador e o já gravado, sem repetir', () => {
    const zones = zoneOptions(tz, 'Europe/Lisbon');
    expect(zones.filter((z) => z === tz)).toHaveLength(1);
    expect(zones).toContain('Europe/Lisbon');
    expect(zoneLabel('Asia/Ho_Chi_Minh')).toBe('Asia/Ho Chi Minh');
  });
});
