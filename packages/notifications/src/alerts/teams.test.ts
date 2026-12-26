import { randomBytes } from 'node:crypto';
import { AppError } from '@advisor/core';
import { describe, expect, it } from 'vitest';
import type { AlertItem, AlertMessage } from './plan';
import { renderTeams, TeamsWebhookClient } from './teams';
import { hashWebhook, isWebhookKey, webhookCipher } from './webhook-cipher';

const URL_OK =
  'https://prod-12.brazilsouth.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=segredo';
const ctx = { appUrl: 'https://app.exemplo.test', orgId: 'o1' };
const item = (over: Partial<AlertItem> = {}): AlertItem => ({
  findingId: 'f1',
  severity: 'CRITICAL',
  title: 'O banco está fora do ar',
  meaning: 'O agente não consegue conectar.',
  instanceName: 'ERP',
  ...over,
});
const message = (over: Partial<AlertMessage> = {}): AlertMessage => ({
  organizationName: 'ACME',
  opened: [item()],
  resolved: [],
  ...over,
});

describe('renderTeams', () => {
  it('monta o cartão adaptável que o gatilho aceita', () => {
    const card = renderTeams(message({ resolved: [item({ durationMs: 720_000 })] }), ctx);
    expect(card).toMatchObject({
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          content: {
            type: 'AdaptiveCard',
            actions: [
              { type: 'Action.OpenUrl', url: 'https://app.exemplo.test/orgs/o1/diagnosticos' },
            ],
          },
        },
      ],
    });
    const text = JSON.stringify(card);
    expect(text).toContain('Crítico: O banco está fora do ar');
    expect(text).toContain('[Ver detalhes](https://app.exemplo.test/orgs/o1/diagnosticos/f1)');
    expect(text).toContain('ficou aberto por 12 min');
  });

  it('nome de banco não vira link, título nem função do cartão', () => {
    const name = 'ERP [clique](https://exemplo.test)\n# {{DATE(2026)}}';
    const text = JSON.stringify(
      renderTeams(message({ opened: [item({ instanceName: name })] }), ctx),
    );
    expect(text).toContain('Banco: ERP (clique)(https://exemplo.test) # ((DATE(2026)))');
  });

  it('cabe no limite de 28 KB do Teams mesmo com muitos problemas e nomes longos', () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      item({ findingId: `f${i}`, instanceName: 'ç'.repeat(120), meaning: 'ã'.repeat(300) }),
    );
    const card = renderTeams(message({ opened: many, resolved: many }), ctx);
    expect(Buffer.byteLength(JSON.stringify(card))).toBeLessThan(28_000);
    expect(JSON.stringify(card)).toContain('E mais 34');
  });

  it('teste', () => {
    const card = renderTeams(message({ test: true, opened: [] }), ctx);
    expect(JSON.stringify(card)).toContain('os alertas estão chegando aqui');
  });
});

describe('TeamsWebhookClient', () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = (status: number, headers: Record<string, string> = {}) =>
    new TeamsWebhookClient((async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('corpo', { status, headers });
    }) as typeof fetch);
  const failure = async (p: Promise<void>): Promise<AppError> =>
    p.then(
      () => expect.unreachable('devia falhar'),
      (e: AppError) => e,
    );

  it('envia por POST, sem seguir redirecionamento', async () => {
    await client(202).send(URL_OK, { type: 'message' });
    expect(calls.at(-1)).toMatchObject({
      url: URL_OK,
      init: { method: 'POST', redirect: 'manual', body: '{"type":"message"}' },
    });
  });

  it('endereço fora da Microsoft não sai do servidor, mesmo gravado no banco', async () => {
    const before = calls.length;
    const err = await failure(client(200).send('https://169.254.169.254/workflows/?sig=x', {}));
    expect(err.code).toBe('teams_webhook_rejected');
    expect(calls).toHaveLength(before);
  });

  it.each([
    [302, 'forbidden', 'teams_webhook_rejected'],
    [401, 'forbidden', 'teams_webhook_rejected'],
    [404, 'forbidden', 'teams_webhook_rejected'],
    [408, 'unavailable', 'teams_failed'],
    [429, 'rate_limited', 'teams_rate_limited'],
    [503, 'unavailable', 'teams_failed'],
  ])('resposta %i vira %s', async (status, kind, code) => {
    const headers: Record<string, string> =
      status === 302 ? { location: 'http://127.0.0.1/' } : { 'retry-after': '90' };
    const err = await failure(client(status, headers).send(URL_OK, {}));
    expect(err).toMatchObject({ kind, code });
    if (status === 429) expect(err.details).toEqual({ retryAfterSec: 90 });
    expect(JSON.stringify([err.message, err.details, err.cause])).not.toContain('segredo');
  });

  it('falha de rede não leva o endereço no erro', async () => {
    const broken = new TeamsWebhookClient((async () => {
      throw new Error(`fetch failed ${URL_OK}`);
    }) as typeof fetch);
    const err = await failure(broken.send(URL_OK, {}));
    expect(err.code).toBe('teams_unreachable');
    expect(String(err.stack) + JSON.stringify(err.cause ?? null)).not.toContain('segredo');
  });
});

describe('WebhookCipher', () => {
  const key = () => randomBytes(32).toString('base64');
  const owner = { organizationId: 'o1', destinationId: 'd1' };

  it('ida e volta; o mesmo endereço nunca gera o mesmo texto cifrado', () => {
    const c = webhookCipher(key());
    const a = c.encrypt(URL_OK, owner);
    expect(c.decrypt(a, owner)).toBe(URL_OK);
    expect(a.equals(c.encrypt(URL_OK, owner))).toBe(false);
    expect(a.toString('latin1')).not.toContain('segredo');
    expect(hashWebhook(URL_OK)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('copiado para outra organização ou outro destino, ou alterado, não decifra', () => {
    const c = webhookCipher(key());
    const data = c.encrypt(URL_OK, owner);
    const broken = Buffer.from(data);
    broken[broken.length - 1]! ^= 1;
    for (const fn of [
      () => c.decrypt(data, { ...owner, organizationId: 'o2' }),
      () => c.decrypt(data, { ...owner, destinationId: 'd2' }),
      () => c.decrypt(broken, owner),
      () => c.decrypt(Buffer.from([1, 2, 3]), owner),
      () => webhookCipher(key()).decrypt(data, owner),
    ]) {
      expect(fn).toThrow(AppError);
    }
  });

  it('troca de chave: a nova cifra e a antiga ainda decifra', () => {
    const [old, next] = [key(), key()];
    const data = webhookCipher(old).encrypt(URL_OK, owner);
    const both = webhookCipher(`${next},${old}`);
    expect(both.decrypt(data, owner)).toBe(URL_OK);
    expect(webhookCipher(next).decrypt(both.encrypt(URL_OK, owner), owner)).toBe(URL_OK);
  });

  it('recusa chave com tamanho errado', () => {
    expect(isWebhookKey(key())).toBe(true);
    expect(isWebhookKey(`${key()},curta`)).toBe(false);
    expect(() => webhookCipher('curta')).toThrow(/32 bytes/);
  });
});
