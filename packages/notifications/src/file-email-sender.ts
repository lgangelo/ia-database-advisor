import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { newId, systemClock, type Clock, type Logger } from '@advisor/core';
import type { EmailMessage, EmailSender } from './email-sender';

export interface FileEmailSenderOptions {
  /** Pasta onde cada e-mail vira um arquivo JSON (criada se não existir). */
  outboxDir: string;
  logger: Logger;
  clock?: Clock;
}

/** Conteúdo gravado no arquivo do outbox. */
export interface OutboxEmail extends EmailMessage {
  id: string;
  sentAt: string;
}

/**
 * Adapter de desenvolvimento (DECISIONS T-11): não entrega nada de verdade.
 * Grava a mensagem completa em `<outboxDir>/<id>.json` e registra no log só os metadados —
 * o corpo pode conter links assinados (verificação, convite), que não devem ir para o log.
 */
export class FileEmailSender implements EmailSender {
  private readonly clock: Clock;

  constructor(private readonly opts: FileEmailSenderOptions) {
    this.clock = opts.clock ?? systemClock;
  }

  async send(message: EmailMessage): Promise<void> {
    const now = this.clock.now();
    const id = newId(now.getTime());
    const file = join(this.opts.outboxDir, `${id}.json`);
    const content: OutboxEmail = { id, sentAt: now.toISOString(), ...message };

    await mkdir(this.opts.outboxDir, { recursive: true });
    // 'wx': nunca sobrescreve um arquivo existente; 0o600: só o dono do processo lê.
    await writeFile(file, `${JSON.stringify(content, null, 2)}\n`, { flag: 'wx', mode: 0o600 });

    this.opts.logger.info(
      { emailId: id, to: message.to, subject: message.subject, file },
      'e-mail gravado no outbox de desenvolvimento',
    );
  }
}
