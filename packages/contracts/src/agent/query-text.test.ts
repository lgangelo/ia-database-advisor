import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DatabaseEngine } from './common';
import { MAX_QUERY_TEXT_LENGTH, queryTextProblem } from './query-text';

const file = JSON.parse(
  readFileSync(
    join(__dirname, '..', '..', 'fixtures', 'agent', 'query-text', 'cases.json'),
    'utf8',
  ),
) as {
  cases: { engine: DatabaseEngine; note: string; raw: string; clean: string | null }[];
  checks: { engine: DatabaseEngine; note: string; text: string; ok: boolean }[];
};

describe('conferência do texto das consultas (D-25, T-177), casos compartilhados com o Go', () => {
  it('aceita tudo o que o agente limpa', () => {
    for (const c of file.cases) {
      if (c.clean !== null)
        expect(queryTextProblem(c.engine, c.clean), `${c.engine}: ${c.note}`).toBeNull();
    }
  });

  it('recusa o texto original de todo caso em que o agente tirou ou reteve algo', () => {
    for (const c of file.cases) {
      if (c.raw !== c.clean)
        expect(queryTextProblem(c.engine, c.raw), `${c.engine}: ${c.note}`).not.toBeNull();
    }
  });

  it('concorda com a conferência do agente', () => {
    for (const c of file.checks) {
      expect(queryTextProblem(c.engine, c.text) === null, `${c.engine}: ${c.note}`).toBe(c.ok);
    }
  });

  it('valor deixado em qualquer posição de um texto limpo é recusado', () => {
    const values = ["'joao'", '42', '3.14', '0xDEADBEEF', "N'joao'", "'2026-12-26'", 'TRUE'];
    for (const c of file.cases) {
      if (!c.clean?.includes('?')) continue;
      const parts = c.clean.split('?');
      for (let i = 1; i < parts.length; i++) {
        for (const v of values) {
          const leaked = parts.slice(0, i).join('?') + v + parts.slice(i).join('?');
          expect(queryTextProblem(c.engine, leaked), `${c.engine}: ${c.note} ${v}`).not.toBeNull();
        }
      }
    }
  });

  it('o motivo da recusa não traz nada do texto, e o tamanho tem limite', () => {
    expect(queryTextProblem('oracle', "SELECT 'segredo' FROM dual")).toBe('caractere');
    expect(queryTextProblem('oracle', 'SELECT 42 FROM dual')).toBe('valor');
    const long = `SELECT ${'coluna, '.repeat(600)}x FROM t`;
    expect(long.length).toBeGreaterThan(MAX_QUERY_TEXT_LENGTH);
    expect(queryTextProblem('oracle', long)).toBe('tamanho');
  });
});
