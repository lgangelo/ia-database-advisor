import { describe, expect, it } from 'vitest';
import { END, MIN, SEC, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db001 } from './db-001';
import { db010 } from './db-010';

const SET = { version: 1, rules: [db010] };
const C = 'sqlserver.activity';
const lbl = { collector: C };
const expected = [{ collector: C, intervalMs: 15 * SEC }];
const perMinute = [{ collector: C, intervalMs: MIN }];
const step = { stepMs: MIN };

function run(...args: Parameters<typeof input>) {
  return evaluate(input(...args), SET).results[0]!;
}

describe('DB-010 — falha de coleta', () => {
  it('positivo (silêncio): coletor esperado sem dados há mais de 5 min', () => {
    // Último dado 6 min antes do fim da janela; limite = max(3 × 15 s, 5 min) = 5 min.
    const r = run({
      expectedCollectors: expected,
      series: [series('db_collector_up', [1, 1, 1], { labels: lbl, end: END - 6 * MIN })],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('HIGH');
    expect(f.subject).toBe(C);
    expect(f.summary).toContain('não envia dados há 6 min');
    expect(f.evidence[0]).toMatchObject({
      ref: 'E1',
      kind: 'absence',
      values: { silenceMs: 6 * MIN, silenceCoversWholeWindow: false },
    });
    expect(f.evidence[1]?.values).toMatchObject({ limitMs: 5 * MIN });
  });

  it('borda: com intervalo longo vale 3 intervalos (acima do piso)', () => {
    const at = (end: number) =>
      run({
        expectedCollectors: [{ collector: C, intervalMs: 3 * MIN }],
        series: [series('db_collector_up', [1], { labels: lbl, end })],
      }).status;
    expect(at(END - 9 * MIN)).toBe('ok');
    expect(at(END - 9 * MIN - 1)).toBe('triggered');
  });

  it('positivo (falha explícita): 3 coletas seguidas (3 min) com db_collector_up = 0', () => {
    const r = run({
      expectedCollectors: perMinute,
      series: [series('db_collector_up', [1, 1, 0, 0, 0], { labels: lbl, ...step })],
    });
    expect(r.status).toBe('triggered');
    const f = r.findings[0]!;
    expect(f.severity).toBe('MEDIUM');
    expect(f.summary).toBe(`O coletor ${C} falhou em 3 coletas seguidas e continua falhando.`);
    expect(f.evidence[0]?.points).toHaveLength(3);
    expect(f.evidence[0]?.values).toMatchObject({ failures: 3, failingMs: 3 * MIN, ongoing: true });
  });

  it('borda: com coleta de 15 s, 3 falhas não bastam; vale o piso de 3 min', () => {
    const fails = (n: number) =>
      run({
        expectedCollectors: expected,
        series: [series('db_collector_up', [1, ...repeat(0, n)], { labels: lbl })],
      }).status;
    expect(fails(3)).toBe('ok');
    expect(fails(11)).toBe('ok');
    expect(fails(12)).toBe('triggered');
  });

  it('negativo: coletor enviando e sem falhas', () => {
    const r = run({
      expectedCollectors: expected,
      series: [series('db_collector_up', repeat(1, 20), { labels: lbl })],
    });
    expect(r.status).toBe('ok');
  });

  it('negativo: falhas isoladas não abrem finding', () => {
    const r = run({ series: [series('db_collector_up', [0, 1, 0, 0, 1, 0], { labels: lbl })] });
    expect(r.status).toBe('ok');
  });

  it('borda: silêncio exatamente no limite não dispara; 1 ms além dispara', () => {
    const at = (end: number) =>
      run({
        expectedCollectors: expected,
        series: [series('db_collector_up', [1], { labels: lbl, end })],
      }).status;
    expect(at(END - 5 * MIN)).toBe('ok');
    expect(at(END - 5 * MIN - 1)).toBe('triggered');
  });

  it('borda: 2 falhas seguidas não disparam, 3 disparam; parâmetro ajustável', () => {
    const two = { series: [series('db_collector_up', [1, 0, 0, 1], { labels: lbl, ...step })] };
    expect(run(two).status).toBe('ok');
    const three = {
      series: [series('db_collector_up', [1, 0, 0, 0, 1], { labels: lbl, ...step })],
    };
    expect(run(three).status).toBe('triggered');
    const r = evaluate(input(two), SET, {
      params: { 'DB-010': { minConsecutiveFailures: 2, minFailureMs: 2 * MIN } },
    });
    expect(r.findings[0]?.summary).toBe(`O coletor ${C} falhou em 2 coletas seguidas.`);
    expect(r.findings[0]?.params.minConsecutiveFailures).toEqual({ value: 2, provisional: false });
  });

  it('dados ausentes: coletor esperado sem nenhuma amostra na janela', () => {
    const r = run({ expectedCollectors: expected, series: [] });
    expect(r.status).toBe('triggered');
    expect(r.findings[0]?.summary).toBe(`O coletor ${C} não enviou dados em toda a janela de 4 h.`);
    expect(r.findings[0]?.evidence[0]?.values).toMatchObject({
      lastSeenAt: null,
      silenceCoversWholeWindow: true,
    });
  });

  it('dados ausentes: sem coletores esperados nem séries → insufficient_data', () => {
    expect(run({ series: [] }).status).toBe('insufficient_data');
  });

  it('dado fora da janela não conta como recente', () => {
    const r = run({
      expectedCollectors: expected,
      series: [series('db_collector_up', [1], { labels: lbl, end: END - 5 * 60 * MIN })],
    });
    expect(r.findings[0]?.evidence[0]?.values).toMatchObject({ lastSeenAt: null });
  });

  it('um finding por coletor, com dedupKey estável', () => {
    const other = { collector: 'sqlserver.waits' };
    const r = run({
      expectedCollectors: [...perMinute, { collector: 'sqlserver.waits', intervalMs: 5 * MIN }],
      series: [
        series('db_collector_up', [0, 0, 0], { labels: lbl, ...step }),
        series('db_collector_up', [1], { labels: other }),
      ],
    });
    expect(r.findings.map((f) => f.dedupKey)).toEqual([`DB-010:inst-1:${C}`]);
  });

  describe('com a DB-001 ativa no banco', () => {
    const failing = series('db_collector_up', [1, 0, 0, 0, 0], { labels: lbl, ...step });

    it('não abre falha explícita quando a DB-001 disparou na mesma avaliação', () => {
      const report = evaluate(
        input({
          expectedCollectors: perMinute,
          series: [failing, series('db_up', [1, 0, 0, 0, 0], step)],
        }),
        { version: 1, rules: [db001, db010] },
      );
      expect(report.results.map((r) => r.status)).toEqual(['triggered', 'not_applicable']);
      expect(report.results[1]).toMatchObject({
        reason: 'falha de coleta em 1 coletor(es) atribuída à DB-001 (banco indisponível)',
      });
    });

    it('não abre falha explícita quando há achado DB-001 aberto', () => {
      const r = evaluate(input({ expectedCollectors: perMinute, series: [failing] }), SET, {
        openFindings: [{ ruleId: 'DB-001', subject: 'instance' }],
      }).results[0]!;
      expect(r.status).toBe('not_applicable');
    });

    it('com o agente também mudo, o silêncio continua abrindo achado', () => {
      const r = evaluate(input({ expectedCollectors: perMinute, series: [] }), SET, {
        openFindings: [{ ruleId: 'DB-001', subject: 'instance' }],
      }).results[0]!;
      expect(r.findings[0]?.severity).toBe('HIGH');
    });
  });

  describe('uma causa, um achado (T-128)', () => {
    const list = ['a.x', 'a.y', 'a.z'];
    const slow = 'a.lento';
    const exp = (since?: number) => [
      ...list.map((collector) => ({ collector, intervalMs: MIN, cycle: 'fast' as const, since })),
      { collector: slow, intervalMs: 5 * MIN, cycle: 'slow' as const, since },
    ];
    const sent = (end: number, slowEnd = end) => [
      ...list.map((collector) =>
        series('db_collector_up', repeat(1, 10), { labels: { collector }, ...step, end }),
      ),
      series('db_collector_up', [1, 1, 1], {
        labels: { collector: slow },
        stepMs: 5 * MIN,
        end: slowEnd,
      }),
    ];
    const open = (...subjects: string[]) => ({
      openFindings: subjects.map((subject) => ({ ruleId: 'DB-010' as const, subject })),
    });

    it('agente parado: um achado só, mesmo depois do limite do ciclo lento', () => {
      for (const minutes of [6, 20, 180]) {
        const r = run({ expectedCollectors: exp(), series: sent(END - minutes * MIN) });
        expect(r.findings.map((f) => [f.subject, f.severity])).toEqual([['agente', 'HIGH']]);
      }
    });

    it('sem nenhuma amostra na janela também é um achado só', () => {
      const r = run({ expectedCollectors: exp(), series: [] });
      expect(r.findings.map((f) => f.subject)).toEqual(['agente']);
    });

    it('agente vivo (o ciclo lento segue mandando): abre por coletor', () => {
      const r = run({ expectedCollectors: exp(), series: sent(END - 30 * MIN, END) });
      expect(r.findings.map((f) => f.subject)).toEqual(list);
    });

    it('plataforma volta: na carência não abre nada e não fecha o que estava aberto', () => {
      const back = { expectedCollectors: exp(END - 3 * MIN), series: sent(END - 40 * MIN) };
      expect(run(back).status).toBe('ok');
      for (const subject of ['agente', 'a.x']) {
        const r = evaluate(input(back), SET, open(subject)).results[0]!;
        expect(r.status, subject).toBe('insufficient_data');
      }
    });

    it('os dados voltam: o achado do agente é liberado para fechar', () => {
      const r = evaluate(
        input({ expectedCollectors: exp(), series: sent(END) }),
        SET,
        open('agente'),
      );
      expect(r.results[0]!.status).toBe('ok');
    });
  });

  // E09-17: com o banco fora, o agente PostgreSQL só manda postgresql.instance com db_up = 0 e
  // db_collector_up = 0 (agent/internal/collectors/postgresql, TestDatabaseOutageAndRecovery);
  // os coletores rápidos ficam em silêncio até o banco voltar.
  describe('banco caído, como o agente reporta', () => {
    const pg = { instanceId: 'inst-1', engine: 'postgresql' as const, capabilities: [] };
    const inst = { collector: 'postgresql.instance' };
    const sess = { collector: 'postgresql.sessions' };
    const expectedPg = [
      { collector: inst.collector, intervalMs: MIN },
      { collector: sess.collector, intervalMs: MIN },
    ];
    const down = [...repeat(1, 4), ...repeat(0, 6)]; // seis coletas seguidas com o banco fora
    const outage = [
      series('db_up', down, step),
      series('db_collector_up', down, { labels: inst, ...step }),
      series('db_collector_up', repeat(1, 4), { labels: sess, ...step, end: END - 6 * MIN }),
    ];

    it('com a DB-001 e o agente mandando dados: um problema só, o do banco', () => {
      const report = evaluate(
        input({ instance: pg, expectedCollectors: expectedPg, series: outage }),
        {
          version: 1,
          rules: [db001, db010],
        },
      );
      expect(report.results.map((r) => r.status)).toEqual(['triggered', 'not_applicable']);
      expect(report.findings.map((f) => f.ruleId)).toEqual(['DB-001']);
    });

    it('sem a DB-001: a falha explícita da instância aparece, ainda em curso', () => {
      const r = evaluate(
        input({ instance: pg, expectedCollectors: expectedPg, series: outage }),
        SET,
      ).results[0]!;
      expect(r.findings.map((f) => [f.subject, f.severity])).toEqual([
        [inst.collector, 'MEDIUM'],
        [sess.collector, 'HIGH'],
      ]);
      expect(r.findings[0]!.evidence[0]?.values).toMatchObject({ failures: 6, ongoing: true });
    });

    it('o banco volta: a coleta retoma, o silêncio some e a falha deixa de estar em curso', () => {
      const back = [...repeat(1, 3), ...repeat(0, 5), 1, 1];
      const r = evaluate(
        input({
          instance: pg,
          expectedCollectors: expectedPg,
          series: [
            series('db_up', back, step),
            series('db_collector_up', back, { labels: inst, ...step }),
            series('db_collector_up', [1, 1, 1, ...repeat(null, 5), 1, 1], {
              labels: sess,
              ...step,
            }),
          ],
        }),
        SET,
      ).results[0]!;
      expect(r.findings.map((f) => f.subject)).toEqual([inst.collector]);
      expect(r.findings[0]!.summary).not.toContain('continua falhando');
      expect(r.findings[0]!.evidence[0]?.values).toMatchObject({ failures: 5, ongoing: false });
    });
  });

  describe('ciclo lento, jitter, carência e atraso de entrega (v3, T-110)', () => {
    const SLOW = 'postgresql.database_size';
    const FAST = 'postgresql.sessions';
    const HOUR = 60 * MIN;
    const exp = (since?: number) => [
      {
        collector: FAST,
        intervalMs: MIN,
        cycle: 'fast' as const,
        ...(since === undefined ? {} : { since }),
      },
      {
        collector: SLOW,
        intervalMs: 5 * MIN,
        cycle: 'slow' as const,
        ...(since === undefined ? {} : { since }),
      },
    ];
    /** Amostras como o agente gera: intervalo ± jitter (pior caso alternado) + duração da execução. */
    function agentSamples(
      collector: string,
      intervalMs: number,
      from: number,
      to: number,
      jitter = 0.1,
      runMs = 20 * SEC,
    ) {
      const samples = [];
      let i = 0;
      for (let t = from; t <= to; i++) {
        samples.push({ t, v: 1 });
        // Alterna o maior e o menor atraso possível; a cada 7 ciclos, o maior duas vezes seguidas.
        const sign = i % 7 === 0 || i % 2 === 0 ? 1 : -1;
        t += intervalMs + sign * intervalMs * jitter + runMs;
      }
      return { metric: 'db_collector_up' as const, labels: { collector }, samples };
    }

    it('24 h simuladas com ciclo lento e jitter de ±10% e ±50%: nenhum falso positivo', () => {
      const start = END - 28 * HOUR;
      for (const jitter of [0.1, 0.5]) {
        const all = [
          agentSamples(FAST, MIN, start, END, jitter),
          agentSamples(SLOW, 5 * MIN, start, END, jitter, 90 * SEC),
        ];
        let falsePositives = 0;
        // Avaliação a cada minuto nas últimas 24 h, como o worker.
        for (let windowEnd = END - 24 * HOUR; windowEnd <= END; windowEnd += MIN) {
          const r = evaluate(
            {
              instance: { instanceId: 'inst-1', engine: 'postgresql', capabilities: [] },
              windowEnd,
              expectedCollectors: exp(),
              series: all.map((s) => ({
                ...s,
                samples: s.samples.filter((p) => p.t <= windowEnd),
              })),
            },
            SET,
          ).results[0]!;
          if (r.status !== 'ok') falsePositives++;
        }
        expect({ jitter, falsePositives }).toEqual({ jitter, falsePositives: 0 });
      }
    }, 30_000); // simulação de 24 h: sob a carga do verify passa de 5 s

    it('o erro original: ciclo lento com o intervalo de 60 s da instância abria HIGH', () => {
      const lastSlow = END - 5.5 * MIN; // um ciclo lento com +10% de jitter
      const list = [series('db_collector_up', [1], { labels: { collector: SLOW }, end: lastSlow })];
      const wrong = run({
        expectedCollectors: [{ collector: SLOW, intervalMs: MIN }],
        series: list,
      });
      expect(wrong.status).toBe('triggered');
      const right = run({ expectedCollectors: [exp()[1]!], series: list });
      expect(right.status).toBe('ok');
    });

    it('silêncio real do coletor lento dispara: 3 ciclos (15 min) sem dado', () => {
      const at = (lastAt: number) =>
        run({
          expectedCollectors: [exp()[1]!],
          series: [
            series('db_collector_up', [1, 1], {
              labels: { collector: SLOW },
              stepMs: 5 * MIN,
              end: lastAt,
            }),
          ],
        });
      expect(at(END - 15 * MIN).status).toBe('ok');
      const r = at(END - 16 * MIN);
      expect(r.findings[0]).toMatchObject({ severity: 'HIGH', subject: SLOW });
      expect(r.findings[0]?.evidence[1]?.values).toMatchObject({
        cycle: 'slow',
        limitMs: 15 * MIN,
      });
      // Intervalo da instância de 1 h (máximo permitido): 3 h sem dado ainda é ok; 3 h e 1 min dispara.
      const hourly = (lastAt: number) =>
        run({
          expectedCollectors: [{ collector: SLOW, intervalMs: HOUR, cycle: 'slow' }],
          series: [series('db_collector_up', [1], { labels: { collector: SLOW }, end: lastAt })],
        }).status;
      expect(hourly(END - 3 * HOUR)).toBe('ok');
      expect(hourly(END - 3 * HOUR - MIN)).toBe('triggered');
      // Nada na janela de 4 h: dispara.
      expect(
        run({
          expectedCollectors: [{ collector: SLOW, intervalMs: HOUR, cycle: 'slow' }],
          series: [],
        }).status,
      ).toBe('triggered');
    });

    it('carência: banco novo ou agente recém-iniciado não abre "sem dados"; depois dela, abre', () => {
      // Esperado desde 4 min atrás, ainda sem amostra (heartbeat chegou antes do primeiro dado).
      expect(run({ expectedCollectors: exp(END - 4 * MIN), series: [] }).status).toBe('ok');
      // O lento tem 15 min de carência; o rápido, 5 min.
      const r = run({ expectedCollectors: exp(END - 10 * MIN), series: [] });
      expect(r.findings.map((f) => f.subject)).toEqual([FAST]);
      expect(r.findings[0]?.summary).toBe(
        `O coletor ${FAST} não enviou nenhum dado desde que passou a ser esperado, em ${new Date(END - 10 * MIN).toISOString()}.`,
      );
      expect(run({ expectedCollectors: exp(END - 16 * MIN), series: [] }).findings).toHaveLength(2);
    });

    it('volta de queda da plataforma: buffer em trânsito não abre; atraso já recuperado também não', () => {
      // Plataforma fora das 11:00 às 11:40; o agente ainda tem no buffer dados desde 11:00.
      const before = agentSamples(FAST, MIN, END - 3 * HOUR, END - 60 * MIN);
      const transit = evaluate(
        input({
          instance: { instanceId: 'inst-1', engine: 'postgresql', capabilities: [] },
          expectedCollectors: [exp()[0]!],
          agentBacklogFrom: END - 59 * MIN,
          series: [before],
        }),
        SET,
      ).results[0]!;
      expect(transit).toMatchObject({
        status: 'ok',
        reason:
          '1 coletor(es) enviando dados sem falha; 1 com dados ainda no buffer do agente (atraso de entrega)',
      });
      // Buffer que começa muito depois do último dado: o buraco antes dele é silêncio real.
      const gap = evaluate(
        input({
          instance: { instanceId: 'inst-1', engine: 'postgresql', capabilities: [] },
          expectedCollectors: [exp()[0]!],
          agentBacklogFrom: END - 10 * MIN,
          series: [before],
        }),
        SET,
      ).results[0]!;
      expect(gap.status).toBe('triggered');
      // Depois do reenvio, as amostras atrasadas chegam com o horário original: ok, sem buffer.
      const recovered = agentSamples(FAST, MIN, END - 3 * HOUR, END);
      expect(run({ expectedCollectors: [exp()[0]!], series: [recovered] }).status).toBe('ok');
    });
  });
});
