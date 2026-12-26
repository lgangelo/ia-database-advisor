import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isRoutineProblem,
  ROUTINE_STATE,
  routineCondition,
  routineLateLimitMs,
  type RoutineReading,
  standbyLimits,
  standbyState,
} from './index';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('defasagem do banco de reserva (DB-017)', () => {
  it('o limite acompanha o ritmo observado, com piso de 45 min e teto de um dia', () => {
    expect(standbyLimits({}).warnMs).toBe(45 * MIN);
    expect(standbyLimits({ intervalMs: 5 * MIN }).warnMs).toBe(45 * MIN);
    expect(standbyLimits({ intervalMs: 2 * HOUR })).toEqual({
      warnMs: 6 * HOUR,
      highMs: 12 * HOUR,
    });
    expect(standbyLimits({ intervalMs: 3 * DAY }).warnMs).toBe(DAY);
  });

  it('atraso combinado na configuração não é problema', () => {
    const planned = { plannedDelayMs: 4 * HOUR, intervalMs: 10 * MIN };
    expect(standbyState({ ...planned, lagMs: 4 * HOUR + 10 * MIN })).toBe('ok');
    expect(standbyState({ ...planned, lagMs: 5 * HOUR })).toBe('late');
  });

  it('sem medida não é "em dia"', () => {
    expect(standbyState({ lagMs: null })).toBe('unknown');
    expect(standbyState({ lagMs: 0 })).toBe('ok');
    expect(standbyState({ lagMs: 45 * MIN })).toBe('late');
    expect(standbyState({ lagMs: 90 * MIN })).toBe('very_late');
  });
});

describe('situação da rotina (DB-018)', () => {
  const base: RoutineReading = {
    state: ROUTINE_STATE.SCHEDULED,
    lastRunOk: true,
    delayMs: 0,
    intervalMs: DAY,
  };

  it('desativada é neutra mesmo depois de falhar', () => {
    const c = routineCondition({ ...base, state: ROUTINE_STATE.DISABLED, lastRunOk: false });
    expect(c).toBe('disabled');
    expect(isRoutineProblem(c)).toBe(false);
  });

  it.each([
    [{ state: ROUTINE_STATE.BROKEN }, 'broken', true],
    [{ lastRunOk: false }, 'failed', true],
    [{ delayMs: 2 * HOUR }, 'late', true],
    [{ delayMs: DAY }, 'very_late', true],
    [{ delayMs: 90 * MIN }, 'ok', false],
    [{ intervalMs: 10 * MIN, delayMs: 15 * MIN }, 'late', true],
    [{ intervalMs: 7 * DAY, delayMs: DAY }, 'late', true],
    [{ state: ROUTINE_STATE.RUNNING, delayMs: null }, 'running', false],
    [{ state: ROUTINE_STATE.COMPLETED, delayMs: null }, 'completed', false],
    [{ lastRunOk: null }, 'waiting', false],
    [{}, 'ok', false],
  ] as const)('%o → %s', (over, want, problem) => {
    const c = routineCondition({ ...base, ...over });
    expect(c).toBe(want);
    expect(isRoutineProblem(c)).toBe(problem);
  });

  it('atraso tolerado: metade do ritmo, entre 15 min e 2 h', () => {
    expect(routineLateLimitMs(HOUR)).toBe(30 * MIN);
    expect(routineLateLimitMs(MIN)).toBe(15 * MIN);
    expect(routineLateLimitMs(null)).toBe(2 * HOUR);
  });

  it('os códigos são os que o script do agente devolve', () => {
    const sql = readFileSync(
      join(__dirname, '..', '..', '..', 'agent', 'scripts', 'oracle', 'routines.sql'),
      'utf8',
    );
    expect(sql).toMatch(/'BROKEN'[^\n]*THEN 3/);
    expect(sql).toMatch(/'RUNNING' THEN 2/);
    expect(sql).toMatch(/'COMPLETED'[^\n]*THEN 4/);
    expect(sql).toMatch(/'DISABLED'[^\n]*THEN 0/);
    expect(sql).toMatch(/ELSE 1 END AS state_code/);
  });
});
