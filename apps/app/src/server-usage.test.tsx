import type { InstanceDashboard } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ServerCharts } from '@/components/widgets/ServerWidgets';
import { isCollected } from '@/lib/coverage';
import { formatLatency, latencyNote, logNote, volumeRows } from '@/lib/server-usage';

describe('disco, log e volumes (T-150)', () => {
  it('latência baixa não vira zero', () => {
    expect(formatLatency(0.04)).toBe('< 0,1 ms');
    expect(formatLatency(0.42)).toBe('0,4 ms');
    expect(formatLatency(250)).toBe('250 ms');
  });

  it('notas dizem o banco e o motivo, e se calam sem dado', () => {
    expect(latencyNote([{ database: 'app', readMs: 12, writeMs: null, waitMs: 9 }])).toContain(
      'app (leitura 12 ms).',
    );
    expect(latencyNote([])).not.toContain('Quem mais');
    expect(logNote([{ database: 'app', usedRatio: 0.9, reuseWait: 2 }])).toContain(
      'app, 90% (falta o backup do log).',
    );
    expect(logNote([{ database: 'app', usedRatio: 0.1, reuseWait: 0 }])).toContain('app, 10%.');
    expect(logNote([])).not.toContain('Mais cheio');
  });

  it('volume sem nome é marcado para a tela explicar', () => {
    const rows = volumeRows([
      { mount: 'D:\\', sizeBytes: 100, availableBytes: 25 },
      { mount: 'rede de 200 GiB', sizeBytes: 100, availableBytes: 100 },
    ]);
    expect(rows.map((r) => [r.used, r.unnamed])).toEqual([
      [0.75, false],
      [0, true],
    ]);
  });

  it('motor que não coleta não mostra cartão; o que coleta e não recebeu diz o motivo', () => {
    const d = {
      series: { batches: [], pageLife: [], ioLatency: [], logUsed: [], serverMemory: [] },
      ioByDatabase: [],
      logs: [],
      volumes: [],
    } as unknown as InstanceDashboard;
    const html = (engine: 'sqlserver' | 'postgresql') =>
      renderToStaticMarkup(
        <ServerCharts
          d={d}
          marks={[]}
          has={(m) => isCollected(engine, m)}
          none={() => 'motivo da falta'}
        />,
      );
    expect(html('postgresql')).toBe('');
    expect(html('sqlserver').split('motivo da falta')).toHaveLength(7);
  });
});
