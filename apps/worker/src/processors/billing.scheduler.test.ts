import { Writable } from 'node:stream';
import { createLogger } from '@advisor/core';
import { describe, expect, it } from 'vitest';
import { runBillingRound } from './billing.scheduler';

const logger = createLogger({
  name: 'teste',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

describe('rodada de cobrança', () => {
  it('aplica pagamentos antes dos vencimentos e isola falhas', async () => {
    const calls: string[] = [];
    await runBillingRound(
      {
        events: async () => {
          calls.push('pagamentos');
          throw new Error('banco fora');
        },
        dueOrganizations: async () => ['a', 'b'],
        advance: async (org) => {
          calls.push(org);
          if (org === 'a') throw new Error('falhou');
          return ['trial_end'];
        },
        notices: async () => {
          calls.push('avisos');
          return 1;
        },
      },
      logger,
    );
    expect(calls).toEqual(['pagamentos', 'a', 'b', 'avisos']);
  });
});
