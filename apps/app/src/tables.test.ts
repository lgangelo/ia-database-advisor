import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(join(__dirname, f), 'utf8');
const screens = readdirSync(__dirname, { recursive: true, encoding: 'utf8' }).filter(
  (f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx') && read(f).includes('<table'),
);

describe('tabelas no celular (T-165)', () => {
  it.each(screens)('%s: toda célula depois da primeira leva o nome da coluna', (f) => {
    const rows = read(f)
      .split(/<tr[\s>]/)
      .slice(1)
      .map((r) => r.split('</tr>')[0]!.match(/<td\b[^>]*>/g) ?? []);
    expect(rows.some((cells) => cells.length > 1)).toBe(true);
    for (const cells of rows) {
      for (const cell of cells.slice(1)) expect(cell).toContain('data-label=');
    }
  });
});

describe('contraste da borda dos campos (T-165)', () => {
  const tokens = read('app/tokens.css');
  const color = (name: string) => {
    const hex = new RegExp(`--${name}: #([0-9a-f]{6});`).exec(tokens)?.[1];
    if (!hex) throw new Error(`token --${name} sem cor hexadecimal`);
    return hex;
  };
  const luminance = (hex: string) => {
    const [r, g, b] = [0, 2, 4].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };

  it.each(['color-bg', 'color-bg-soft', 'color-surface', 'color-surface-2'])(
    'pelo menos 3:1 sobre --%s',
    (bg) => {
      expect(contrast(color('color-field-border'), color(bg))).toBeGreaterThanOrEqual(3);
    },
  );

  it('campos usam essa borda', () => {
    expect(read('app/globals.css')).toMatch(
      /input,\s*select \{[^}]*border: 1px solid var\(--color-field-border\)/,
    );
  });
});
