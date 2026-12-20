import type { EmailOutbox } from '@advisor/auth';
import type { EmailJob } from '@advisor/contracts';
import { type EmailQueue, enqueueEmail } from '@advisor/notifications';

/** Envia e-mails pela fila notifications.email (o worker entrega). */
export class QueueEmailOutbox implements EmailOutbox {
  constructor(private readonly queue: EmailQueue) {}

  async enqueue(job: EmailJob): Promise<void> {
    await enqueueEmail(this.queue, job);
  }
}
