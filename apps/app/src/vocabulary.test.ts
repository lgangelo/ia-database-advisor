import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WIDGET_CATALOG } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';

/** Termos que as telas trocaram por palavras comuns (docs/GLOSSARIO.md, T-164). */
const OLD = /(?<![\w'-])(achados?|severidade|amostras?|telemetria)(?![\w'-])/i;

const files = readdirSync(__dirname, { recursive: true, encoding: 'utf8' }).filter(
  (f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f),
);
const withoutComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');

describe('vocabulário das telas (T-164)', () => {
  it('nenhum texto usa os nomes antigos', () => {
    expect(files.length).toBeGreaterThan(50);
    const found = files.flatMap((f) =>
      withoutComments(readFileSync(join(__dirname, f), 'utf8'))
        .split('\n')
        .filter((l) => OLD.test(l))
        .map((l) => `${f}: ${l.trim()}`),
    );
    expect(found).toEqual([]);
  });

  it('nem o catálogo de blocos dos painéis', () => {
    for (const w of Object.values(WIDGET_CATALOG)) {
      expect(`${w.title} ${w.description}`).not.toMatch(/achado|severidade|amostra|engine|widget/i);
    }
  });
});
