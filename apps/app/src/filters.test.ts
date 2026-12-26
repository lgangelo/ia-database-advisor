import { describe, expect, it } from 'vitest';
import { filtersToSearch, globalDashboardQuery, parseFilters } from '@/lib/filters';

const ID = '0193F6A0-1111-7222-8333-000000000001';

describe('filtros globais na URL (E10-09)', () => {
  it('lê banco, ambiente e intervalo; valores inválidos voltam ao padrão', () => {
    expect(parseFilters(`?banco=${ID}&ambiente=staging&intervalo=6h`, '15m')).toEqual({
      instanceId: ID.toLowerCase(),
      environment: 'staging',
      range: '6h',
    });
    expect(parseFilters('?banco=1%20OR%201=1&ambiente=prod&intervalo=90d', '1h')).toEqual({
      instanceId: null,
      environment: null,
      range: '1h',
    });
    expect(parseFilters('', '15m')).toEqual({ instanceId: null, environment: null, range: '15m' });
  });

  it('grava sem perder outros parâmetros; padrão e vazio somem da URL', () => {
    expect(filtersToSearch('?x=1', { range: '6h', environment: 'production' }, '15m')).toBe(
      '?x=1&ambiente=production&intervalo=6h',
    );
    expect(
      filtersToSearch(
        '?ambiente=production&intervalo=6h',
        { range: '15m', environment: null },
        '15m',
      ),
    ).toBe('');
    // Ida e volta: o que foi gravado é lido igual.
    const s = filtersToSearch('', { instanceId: ID.toLowerCase(), range: '24h' }, '1h');
    expect(parseFilters(s, '1h')).toEqual({
      instanceId: ID.toLowerCase(),
      environment: null,
      range: '24h',
    });
  });

  it('monta a query da API só com o que foi escolhido', () => {
    expect(globalDashboardQuery({ instanceId: null, environment: null, range: '15m' })).toBe(
      'range=15m',
    );
    expect(globalDashboardQuery({ instanceId: ID, environment: 'other', range: '1h' })).toBe(
      `range=1h&instanceId=${ID}&environment=other`,
    );
  });
});
