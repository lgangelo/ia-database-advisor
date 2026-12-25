import { describe, expect, it } from 'vitest';
import { DEFAULT_THEME, NO_DATA } from '@/lib/dashboard';
import {
  filesystemText,
  formatLoad,
  formatRate,
  hostStatusText,
  rateSeriesOption,
  withData,
} from '@/lib/host';

describe('página do servidor (E09-25, T-121)', () => {
  it('cada motivo sem dado tem explicação; com dado, nenhuma', () => {
    expect(hostStatusText('ok')).toBeNull();
    expect(hostStatusText('os_not_supported')!.body).toContain('Linux');
    expect(hostStatusText('feature_disabled')!.title).toContain('não estão liberadas');
    expect(hostStatusText('no_data')!.body).toContain('atualizado');
  });

  it('sem dado nunca vira zero', () => {
    expect(formatLoad(null)).toBe(NO_DATA);
    expect(formatRate(null)).toBe(NO_DATA);
    const fs = filesystemText({
      mount: '/',
      sizeBytes: null,
      availableBytes: null,
      usedRatio: null,
      lastSampleAt: null,
    });
    expect(fs).toEqual({ used: NO_DATA, free: NO_DATA, size: NO_DATA });
  });

  it('formata carga com duas casas e taxa com /s', () => {
    expect(formatLoad(1.5)).toBe('1,50');
    expect(formatRate(1024 * 1024)).toBe('1 MB/s');
    expect(
      filesystemText({
        mount: '/',
        sizeBytes: 100 * 1024 ** 3,
        availableBytes: 10 * 1024 ** 3,
        usedRatio: 0.9,
        lastSampleAt: null,
      }),
    ).toEqual({ used: '90%', free: '10 GB', size: '100 GB' });
  });

  it('disco ou interface sem ponto não vira linha zerada; gráfico de taxa usa /s', () => {
    const series = [
      {
        key: 'rx:eth0',
        label: 'eth0 · recebidos',
        unit: 'bytes' as const,
        points: [[0, 2048]] as [number, number | null][],
      },
      {
        key: 'rx:lo',
        label: 'lo · recebidos',
        unit: 'bytes' as const,
        points: [[0, null]] as [number, number | null][],
      },
    ];
    const kept = withData(series);
    expect(kept.map((s) => s.key)).toEqual(['rx:eth0']);
    const option = rateSeriesOption(kept, DEFAULT_THEME);
    expect(option.tooltip.valueFormatter(2048)).toBe('2 KB/s');
    expect(option.yAxis.axisLabel.formatter(0)).toBe('0 B/s');
  });
});
