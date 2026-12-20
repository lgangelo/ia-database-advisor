import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { METRICS_PUSHER } from './tokens';

/** O que o ciclo de vida usa do MetricsPusher (fake nos testes). */
export interface MetricsPusherLike {
  start(): void;
  stop(): Promise<void>;
}

/**
 * Liga o envio de métricas depois que os consumidores subiram e faz o último envio no
 * encerramento (contadores dos jobs concluídos durante o shutdown não se perdem).
 */
@Injectable()
export class MetricsLifecycle implements OnApplicationBootstrap, OnApplicationShutdown {
  constructor(@Inject(METRICS_PUSHER) private readonly pusher: MetricsPusherLike | null) {}

  onApplicationBootstrap(): void {
    this.pusher?.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pusher?.stop();
  }
}
