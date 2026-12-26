import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { AppError } from '@advisor/core';

const FORMAT_V1 = 0x01;
const IV_LEN = 12;
const TAG_LEN = 16;

const parseKeys = (csv: string) => csv.split(',').map((k) => Buffer.from(k.trim(), 'base64'));

/** Uma ou mais chaves de 32 bytes em base64, separadas por vírgula. */
export const isWebhookKey = (csv: string): boolean => parseKeys(csv).every((k) => k.length === 32);

export interface WebhookOwner {
  organizationId: string;
  destinationId: string;
}

/** Dono como dado associado: um endereço copiado para outra linha do banco não decifra. */
const aad = (o: WebhookOwner) =>
  Buffer.from(`advisor.alert-webhook.v1|${o.organizationId}|${o.destinationId}`, 'utf8');

/**
 * Endereço de webhook em repouso (AES-256-GCM, T-161): quem tem o endereço escreve no canal. A
 * chave (`ALERT_WEBHOOK_KEY`) fica fora do banco; a primeira cifra e as outras só decifram, para a
 * troca não derrubar os canais já cadastrados. Formato: 0x01 | iv(12) | tag(16) | texto cifrado.
 */
export class WebhookCipher {
  private readonly keys: Buffer[];

  constructor(csv: string) {
    if (!isWebhookKey(csv)) throw new Error('ALERT_WEBHOOK_KEY precisa ter 32 bytes em base64');
    this.keys = parseKeys(csv);
  }

  encrypt(url: string, owner: WebhookOwner): Buffer {
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv('aes-256-gcm', this.keys[0]!, iv);
    cipher.setAAD(aad(owner));
    const text = Buffer.concat([cipher.update(url, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([FORMAT_V1]), iv, cipher.getAuthTag(), text]);
  }

  decrypt(data: Buffer, owner: WebhookOwner): string {
    if (data[0] === FORMAT_V1 && data.length > 1 + IV_LEN + TAG_LEN) {
      const iv = data.subarray(1, 1 + IV_LEN);
      const tag = data.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN);
      const text = data.subarray(1 + IV_LEN + TAG_LEN);
      for (const key of this.keys) {
        try {
          const d = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
          d.setAAD(aad(owner));
          d.setAuthTag(tag);
          return Buffer.concat([d.update(text), d.final()]).toString('utf8');
        } catch {
          // Chave errada: tenta a próxima.
        }
      }
    }
    throw new AppError('unavailable', 'alert_webhook_unreadable', 'Endereço do canal ilegível');
  }
}

export const webhookCipher = (csv: string): WebhookCipher => new WebhookCipher(csv);

/** Só para não cadastrar o mesmo canal duas vezes; a assinatura no endereço é aleatória e longa. */
export const hashWebhook = (url: string): string => createHash('sha256').update(url).digest('hex');
