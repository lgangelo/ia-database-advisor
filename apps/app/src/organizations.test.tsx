import { describe, expect, it } from 'vitest';
import { ORG_STATUS_LABELS } from '@/lib/roles';

describe('UI-02: status da organização', () => {
  it('rótulos em pt-BR para todos os status do contrato', () => {
    expect(ORG_STATUS_LABELS).toEqual({
      active: 'Ativa',
      suspended: 'Suspensa',
      closed: 'Encerrada',
    });
  });
});
