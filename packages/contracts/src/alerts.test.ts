import { describe, expect, it } from 'vitest';
import {
  createAlertDestinationRequestSchema,
  teamsWebhookUrl,
  updateAlertDestinationRequestSchema,
} from './index';

const PATH = '/workflows/abc/triggers/manual/paths/invoke?api-version=1&sv=1.0&sig=segredo';
const POWER = `https://default0a1b.2c.environment.api.powerplatform.com:443/powerautomate/automations/direct${PATH}`;
const LOGIC = `https://prod-12.brazilsouth.logic.azure.com:443${PATH}`;

describe('teamsWebhookUrl', () => {
  it('aceita os domínios oficiais da Microsoft e normaliza a porta', () => {
    expect(teamsWebhookUrl(`  ${POWER}\n`)).toBe(POWER.replace(':443', ''));
    expect(teamsWebhookUrl(LOGIC)).toBe(LOGIC.replace(':443', ''));
  });

  it.each([
    ['sem https', LOGIC.replace('https:', 'http:')],
    ['outro domínio', `https://exemplo.test${PATH}`],
    ['domínio que só termina parecido', `https://evil-logic.azure.com.exemplo.test${PATH}`],
    ['sufixo sem o ponto', `https://xlogic.azure.com${PATH}`],
    ['domínio da Microsoft sem subdomínio', `https://logic.azure.com${PATH}`],
    ['outro serviço no Azure', `https://conta.blob.core.windows.net${PATH}`],
    ['endereço interno', `https://127.0.0.1${PATH}`],
    ['metadados de nuvem', `https://169.254.169.254${PATH}`],
    ['IPv6', `https://[::1]${PATH}`],
    ['outra porta', LOGIC.replace(':443', ':8443')],
    ['usuário no endereço', LOGIC.replace('https://', 'https://logic.azure.com@')],
    ['domínio oficial como usuário', `https://prod.logic.azure.com@exemplo.test${PATH}`],
    ['barra invertida', `https://exemplo.test\\@prod.logic.azure.com${PATH}`],
    ['ponto no fim', `https://prod.logic.azure.com.${PATH}`],
    ['fragmento', `${LOGIC}#x`],
    ['quebra no meio', LOGIC.replace('/workflows', '/\n/workflows')],
    ['sem assinatura', LOGIC.replace('&sig=segredo', '')],
    ['assinatura vazia', LOGIC.replace('sig=segredo', 'sig=')],
    ['outro caminho', LOGIC.replace('/workflows/', '/outro/')],
    ['longo demais', `${LOGIC}&x=${'a'.repeat(2100)}`],
    ['não é endereço', 'segredo'],
  ])('recusa %s', (_nome, url) => {
    expect(teamsWebhookUrl(url)).toBeNull();
  });

  it('o erro de validação não repete o endereço', () => {
    const r = createAlertDestinationRequestSchema.safeParse({
      channel: 'teams',
      name: 'Plantão',
      webhookUrl: `https://exemplo.test${PATH}`,
    });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error)).not.toContain('segredo');
    expect(updateAlertDestinationRequestSchema.safeParse({ webhookUrl: 'http://x' }).success).toBe(
      false,
    );
    expect(updateAlertDestinationRequestSchema.parse({ webhookUrl: LOGIC }).webhookUrl).toBe(
      LOGIC.replace(':443', ''),
    );
  });
});
