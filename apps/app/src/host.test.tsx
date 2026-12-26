import type {
  AgentSummary,
  CollectorStatus,
  FindingDetail,
  FindingSummary,
} from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HostFindings } from '@/app/orgs/[orgId]/servidores/agentes/[agentId]/HostDashboardView';
import { DEFAULT_THEME, NO_DATA, timeSeriesOption } from '@/lib/dashboard';
import { evidenceChart } from '@/lib/evidence-chart';
import {
  filesystemText,
  formatLoad,
  formatRate,
  hostCollectorRows,
  hostStatusText,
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
    const option = timeSeriesOption(kept, DEFAULT_THEME, { perSecond: true });
    expect(option.tooltip.formatter({ seriesName: 'eth0', value: [0, 2048] })).toContain('2 KB/s');
    expect(option.yAxis.axisLabel.formatter(0)).toBe('0 B/s');
  });

  it('coleta do servidor: motivo por coletor, na ordem da página, sem os coletores de banco', () => {
    const c = (over: Partial<CollectorStatus> & Pick<CollectorStatus, 'id'>): CollectorStatus => ({
      instanceRef: null,
      state: 'ok',
      lastSuccessAt: null,
      lastError: null,
      ...over,
    });
    const agent = {
      heartbeat: {
        uptimeSeconds: 1,
        bufferBytes: 0,
        bufferOldestAt: null,
        droppedBatches: 0,
        collectors: [
          c({
            id: 'host.network',
            state: 'disabled',
            lastError: { code: 'HOST_NOTHING_TO_READ', message: 'nada a medir neste servidor' },
          }),
          c({
            id: 'host.filesystem',
            lastError: { code: 'HOST_PARTIAL', message: '/mnt/nfs: sem permissão' },
            lastSuccessAt: '2026-12-25T12:00:00Z',
          }),
          c({
            id: 'host.disk',
            state: 'error',
            lastError: { code: 'HOST_READ_FAILED', message: 'linha com colunas de menos' },
          }),
          c({ id: 'host.cpu' }),
          c({ id: 'postgresql.instance', instanceRef: '00000000-0000-4000-8000-000000000001' }),
        ],
      },
    } as unknown as AgentSummary;
    const rows = hostCollectorRows(agent);
    expect(rows.map((r) => [r.label, r.tone])).toEqual([
      ['CPU e carga', 'ok'],
      ['Espaço nos discos (sistemas de arquivos)', 'partial'],
      ['Atividade dos discos', 'fail'],
      ['Rede', 'off'],
    ]);
    expect(rows[1]).toMatchObject({
      text: expect.stringContaining('em parte'),
      detail: '/mnt/nfs: sem permissão',
    });
    expect(rows[2]!.text).toBe('O agente não conseguiu ler');
    expect(rows[0]).toMatchObject({ text: 'Lendo normalmente', detail: null });
    // Agente sem heartbeat (ou versão sem a coleta): lista vazia, a tela explica.
    expect(hostCollectorRows({ heartbeat: null } as unknown as AgentSummary)).toEqual([]);
  });
});

describe('problemas do servidor na página dele (T-148)', () => {
  const f = {
    id: 'f1',
    ruleId: 'DB-014',
    title: 'Disco enchendo',
    summary: 'No servidor srv-01, o disco /dados tem 4 GiB livres.',
    subject: '/dados',
    severity: 'HIGH',
  } as FindingSummary;

  it('lista com link, some sem problema e avisa quando não carregou', () => {
    const html = renderToStaticMarkup(<HostFindings items={[f]} base="/orgs/o1" />);
    expect(html).toContain('O disco do servidor está enchendo');
    expect(html).toContain('/orgs/o1/diagnosticos/f1');
    expect(renderToStaticMarkup(<HostFindings items={[]} base="" />)).toBe('');
    expect(renderToStaticMarkup(<HostFindings items={null} base="" />)).toContain('Não deu');
  });

  it('gráfico da evidência com a linha do limite', () => {
    const chart = evidenceChart({
      ruleId: 'DB-014',
      params: {},
      evidence: [
        {
          ref: 'E1',
          role: 'detected',
          metric: null,
          points: [
            { t: 1, v: 0.94 },
            { t: 2, v: 0.96 },
          ],
          values: {},
          windowStart: 'a',
          windowEnd: 'b',
        },
        {
          ref: 'E2',
          role: 'detected',
          metric: null,
          points: null,
          values: { limitUsedRatio: 0.9, limitHighUsedRatio: 0.95 },
          windowStart: 'a',
          windowEnd: 'b',
        },
      ],
    } as unknown as FindingDetail);
    expect(chart?.options.limits).toEqual([
      { value: 0.9, label: 'Limite' },
      { value: 0.95, label: 'Alto' },
    ]);
  });
});
