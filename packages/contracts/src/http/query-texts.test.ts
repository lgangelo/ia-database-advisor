import { describe, expect, it } from 'vitest';
import { MAX_QUERY_TEXT_IDS, queryTextsQuerySchema } from './query-texts';
import { QUERY_TEXT_MIN_AGENT_VERSION, queryTextCommand } from './onboarding';

describe('pedido do texto das consultas', () => {
  it('aceita os três formatos de identificador, sem repetição', () => {
    const ids = '0x8F3A21B7C04D55E1,-4839201123,7h35uxf5uhmm1,-4839201123';
    expect(queryTextsQuerySchema.parse({ ids }).ids).toHaveLength(3);
    expect(queryTextsQuerySchema.parse({}).ids).toEqual([]);
  });

  it('recusa formato estranho e pedido grande demais', () => {
    expect(queryTextsQuerySchema.safeParse({ ids: "1' OR 1=1" }).success).toBe(false);
    const many = Array.from({ length: MAX_QUERY_TEXT_IDS + 1 }, (_, i) => i).join(',');
    expect(queryTextsQuerySchema.safeParse({ ids: many }).success).toBe(false);
  });

  it('o comando só existe para agente que já o conhece', () => {
    const id = '0193f6c2-0000-7000-8000-000000000001';
    expect(queryTextCommand(id, 'linux', '0.4.0')).toBeNull();
    expect(queryTextCommand(id, 'linux', null)).toBeNull();
    expect(queryTextCommand(id, 'linux', QUERY_TEXT_MIN_AGENT_VERSION)).toContain(
      `db query-text on -instance-ref ${id}`,
    );
  });
});
