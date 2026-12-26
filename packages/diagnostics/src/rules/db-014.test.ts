import { SERVER_RULES } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import { END, input, MIN } from '../__fixtures__/builder';
import { evaluate, type EvaluateOptions } from '../engine';
import type { EvaluationInput } from '../series';
import { DEFAULT_RULE_SET, db014 } from '.';

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;
type S = EvaluationInput['series'];

/** Espaço livre por função do tempo: uma medida por hora no histórico e uma por minuto nas 6,5 h finais. */
function disk(
  freeGb: (t: number) => number | null,
  o: {
    sizeGb?: number | ((t: number) => number);
    days?: number;
    mount?: string;
    end?: number;
  } = {},
): S {
  const { days = 9, mount = '/dados', end = END } = o;
  const size = o.sizeGb ?? 100;
  const times: number[] = [];
  for (let t = end - days * DAY; t < end - 6.5 * HOUR; t += HOUR) times.push(t);
  for (let t = end - Math.min(6.5 * HOUR, days * DAY); t <= end; t += MIN) times.push(t);
  const kept = times.filter((t) => freeGb(t) !== null);
  const labels = { mount };
  return [
    {
      metric: 'host_filesystem_available_bytes',
      labels,
      samples: kept.map((t) => ({ t, v: Math.max(0, freeGb(t)!) * GB })),
    },
    {
      metric: 'host_filesystem_size_bytes',
      labels,
      samples: kept.map((t) => ({ t, v: (typeof size === 'number' ? size : size(t)) * GB })),
    },
  ];
}
const run = (
  series: S,
  options: EvaluateOptions = {},
  server: { name: string } | null = { name: 'srv-01' },
) =>
  evaluate(input({ series, ...(server && { server }) }), { version: 1, rules: [db014] }, options)
    .results[0]!;
const severity = (series: S, options?: EvaluateOptions) =>
  run(series, options).findings.map((f) => f.severity);
const open = { openFindings: [{ ruleId: 'DB-014' as const, subject: '/dados' }] };
const hoursAgo = (t: number) => (END - t) / HOUR;

describe('DB-014 pouco espaço agora', () => {
  it('percentual e tamanho juntos, por gravidade', () => {
    expect(severity(disk(() => 9))).toEqual(['MEDIUM']);
    expect(severity(disk(() => 4))).toEqual(['HIGH']);
    expect(severity(disk(() => 0.5))).toEqual(['CRITICAL']);
    expect(severity(disk(() => 0))).toEqual(['CRITICAL']);
  });

  it('limites exatos não disparam', () => {
    expect(run(disk(() => 10)).status).toBe('ok');
    expect(run(disk(() => 4, { sizeGb: 20 })).status).toBe('ok');
  });

  it('disco gigante com 2% livres e parado não alarma; disco pequeno com folga também não', () => {
    expect(run(disk(() => 200, { sizeGb: 10_000 })).status).toBe('ok');
    expect(run(disk(() => 6, { sizeGb: 20 })).status).toBe('ok');
  });

  it('precisa durar 5 minutos até a última coleta', () => {
    const since = (m: number) => disk((t) => (t >= END - m * MIN ? 4 : 50), { days: 1 });
    expect(run(since(4)).status).toBe('ok');
    expect(severity(since(5))).toEqual(['HIGH']);
    // Encheu e já voltou.
    expect(run(disk((t) => (t < END - MIN && t > END - HOUR ? 1 : 50), { days: 1 })).status).toBe(
      'ok',
    );
  });

  it('histerese: aberto, só fecha com 10% de folga sobre o limite', () => {
    expect(
      severity(
        disk(() => 10.5),
        open,
      ),
    ).toEqual(['MEDIUM']);
    expect(
      run(
        disk(() => 11.5),
        open,
      ).status,
    ).toBe('ok');
  });

  it('/boot fica de fora', () => {
    expect(run(disk(() => 0.1, { mount: '/boot', sizeGb: 1 })).status).toBe('insufficient_data');
  });
});

describe('DB-014 projeção', () => {
  it('enche em menos de 24 h no ritmo das últimas 6 h: HIGH, com o prazo no texto', () => {
    const r = run(disk((t) => (hoursAgo(t) > 6 ? 42 : 30 + 2 * hoursAgo(t))));
    expect(r.findings[0]).toMatchObject({
      severity: 'HIGH',
      subject: '/dados',
      dedupKey: 'DB-014:inst-1:/dados',
    });
    expect(r.findings[0]!.summary).toContain('No servidor srv-01, o disco /dados');
    expect(r.findings[0]!.summary).toContain('enche em cerca de 15 h');
  });

  it('degrau (restauração ou cópia grande de uma vez) não projeta', () => {
    expect(run(disk((t) => (hoursAgo(t) > 2 ? 60 : 30))).status).toBe('ok');
  });

  it('cópia noturna que é apagada depois não alarma, mesmo crescendo na hora da avaliação', () => {
    // Todo dia: 6 h consumindo 4 GB por hora (para em 15 GB), depois a limpeza devolve tudo.
    const nightly = (t: number) => {
      const h = 23 - (Math.floor(hoursAgo(t)) % 24) + (1 - (hoursAgo(t) % 1));
      return h >= 18 ? 39 - 4 * (h - 18) : 39;
    };
    expect(run(disk(nightly, { sizeGb: 100 })).status).toBe('ok');
  });

  it('sem dias anteriores, só projeta com menos de 20% livres', () => {
    const falling = (now: number) => (t: number) => now + 2 * hoursAgo(t);
    expect(run(disk(falling(25), { days: 0.3 })).status).toBe('ok');
    expect(severity(disk(falling(18), { days: 0.3 }))).toEqual(['HIGH']);
  });

  it('buraco na coleta das últimas 6 h: não projeta', () => {
    const r = run(
      disk((t) => (hoursAgo(t) > 2 && hoursAgo(t) < 4 ? null : 18 + 2 * hoursAgo(t)), {
        days: 0.3,
      }),
    );
    expect(r.status).toBe('ok');
  });

  it('tendência de uma semana: MEDIUM quando enche em até 7 dias', () => {
    const daily = (now: number, gbPerDay: number) => (t: number) =>
      now + (gbPerDay * hoursAgo(t)) / 24;
    const r = run(disk(daily(30, 5)));
    expect(r.findings[0]?.severity).toBe('MEDIUM');
    expect(r.findings[0]?.summary).toContain('enche em cerca de 6 dias');
    expect(r.findings[0]!.evidence[0]!.points!.length).toBeLessThanOrEqual(110);
    // 60 dias até encher, ou só 5 dias de histórico: nada.
    expect(run(disk(daily(30, 0.5))).status).toBe('ok');
    expect(run(disk(daily(30, 5), { days: 5 })).status).toBe('ok');
  });

  it('cópia semanal que é apagada no fim do ciclo não alarma', () => {
    const weekly = (t: number) => {
      const day = 8 - Math.floor(hoursAgo(t) / 24);
      return 35 - 4 * (day % 7);
    };
    expect(run(disk(weekly)).status).toBe('ok');
  });

  it('disco aumentado: a queda anterior não conta', () => {
    const r = run(
      disk((t) => (hoursAgo(t) > 24 ? 20 : 35), { sizeGb: (t) => (hoursAgo(t) > 24 ? 80 : 100) }),
    );
    expect(r.status).toBe('ok');
  });
});

describe('DB-014 falta de dado e escopo', () => {
  it('sem servidor na entrada: não se aplica, e nunca resolve', () => {
    expect(
      run(
        disk(() => 1),
        {},
        null,
      ).status,
    ).toBe('not_applicable');
  });

  it('sem coleta recente não vira tudo certo', () => {
    expect(run(disk(() => 50, { end: END - HOUR })).status).toBe('insufficient_data');
    expect(run([]).status).toBe('insufficient_data');
  });

  it('um disco com problema e outro normal; o que parou de ser lido não fecha', () => {
    const r = run([...disk(() => 4), ...disk(() => 60, { mount: '/' })]);
    expect(r.findings.map((f) => f.subject)).toEqual(['/dados']);
    expect(r.status === 'triggered' && r.cleared?.map((c) => c.subject)).toEqual(['/']);
    const stale = run(
      [...disk(() => 4, { end: END - 2 * HOUR }), ...disk(() => 60, { mount: '/' })],
      open,
    );
    expect(stale.status).toBe('triggered');
    expect(stale.findings).toEqual([]);
  });

  it('a evidência traz a linha do limite para o tamanho do disco', () => {
    const f = run(disk(() => 4)).findings[0]!;
    expect(f.evidence[1]!.values).toMatchObject({ limitUsedRatio: 0.9, limitHighUsedRatio: 0.95 });
    expect(f.evidence[0]!.points!.at(-1)).toEqual({ t: END, v: 0.96 });
    expect(f.params.lowFreeRatio).toEqual({ value: 0.2, provisional: false });
    expect(f.params.mediumIfFullWithinMs!.provisional).toBe(true);
  });

  it('a lista de regras do servidor dos contratos é a mesma do conjunto', () => {
    expect(DEFAULT_RULE_SET.rules.filter((r) => r.scope === 'host').map((r) => r.id)).toEqual(
      SERVER_RULES,
    );
  });
});
