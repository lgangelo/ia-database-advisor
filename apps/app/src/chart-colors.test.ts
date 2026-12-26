import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_THEME } from './lib/dashboard';

const css = readFileSync(new URL('./app/tokens.css', import.meta.url), 'utf8');
const token = (name: string) => new RegExp(`${name}:\\s*(#[0-9a-f]{6});`).exec(css)?.[1];

describe('cores dos gráficos (T-136)', () => {
  it('o tema padrão repete as cores de tokens.css', () => {
    expect(DEFAULT_THEME.series).toEqual([1, 2, 3, 4].map((n) => token(`--chart-${n}`)));
    expect(DEFAULT_THEME.heat).toEqual([token('--color-surface-2'), token('--chart-1')]);
    expect(DEFAULT_THEME.danger).toBe(token('--color-danger'));
    expect(DEFAULT_THEME.warning).toBe(token('--color-warning'));
    expect(DEFAULT_THEME.success).toBe(token('--color-success'));
  });

  it('nenhum dado usa a cor da marca', () => {
    const accent = token('--color-accent');
    expect(accent).toBeDefined();
    expect([...DEFAULT_THEME.series, ...DEFAULT_THEME.heat]).not.toContain(accent);
  });
});
