import { describe, expect, it } from 'vitest';
import { splitVersion } from './lib/version';

describe('versão no rodapé', () => {
  it('mostra o número e guarda o commit à parte', () => {
    expect(splitVersion('0.1.0+3ee4da4')).toEqual({ number: '0.1.0', build: '3ee4da4' });
  });

  it('imagem de homologação, identificada só pelo commit, aparece como veio', () => {
    expect(splitVersion('3ee4da4c0ffe')).toEqual({ number: '3ee4da4c0ffe', build: null });
  });
});
