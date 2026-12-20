import type { Logger } from '@advisor/core';
import type { MetricsRegistry } from './registry';

export const DEFAULT_PUSH_INTERVAL_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 5_000;

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

export interface MetricsPusherOptions {
  registry: MetricsRegistry;
  /** Base do VictoriaMetrics na rede interna, ex.: `http://victoriametrics:8428`. */
  url: string;
  /** Rótulo `job` (api, worker). */
  job: string;
  /** Rótulo `instance` (por padrão o hostname do contêiner). */
  instance: string;
  logger: Logger;
  intervalMs?: number;
  timeoutMs?: number;
  /** Substitui o fetch global (testes). */
  fetch?: FetchLike;
}

/** Monta a URL de importação, com `job` e `instance` como rótulos extras de todas as séries. */
export function importUrl(base: string, job: string, instance: string): string {
  const url = new URL('/api/v1/import/prometheus', base);
  url.searchParams.append('extra_label', `job=${job}`);
  url.searchParams.append('extra_label', `instance=${instance}`);
  return url.toString();
}

function describeError(err: unknown): { message: string; code?: string } {
  if (!(err instanceof Error)) return { message: String(err) };
  const cause = (err as { cause?: { code?: unknown } }).cause;
  return typeof cause?.code === 'string'
    ? { message: err.message, code: cause.code }
    : { message: err.message };
}

/**
 * Envia as métricas ao VictoriaMetrics em intervalos fixos (push — DECISIONS T-26).
 * Não abre porta nem endpoint: não há o que publicar por engano no Traefik ou no túnel.
 * Falhas de envio não derrubam o processo; o log avisa só na primeira falha e na recuperação
 * (e nunca inclui a URL, que poderia ter credenciais).
 */
export class MetricsPusher {
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<boolean> | undefined;
  private failing = false;
  private readonly target: string;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;
  private readonly logger: Logger;

  constructor(private readonly opts: MetricsPusherOptions) {
    this.target = importUrl(opts.url, opts.job, opts.instance);
    this.intervalMs = opts.intervalMs ?? DEFAULT_PUSH_INTERVAL_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = opts.fetch ?? (fetch as unknown as FetchLike);
    this.logger = opts.logger.child({ component: 'metrics' });
  }

  start(): void {
    if (this.timer) return;
    void this.push();
    this.timer = setInterval(() => void this.push(), this.intervalMs);
    this.timer.unref();
    this.logger.info(
      { intervalMs: this.intervalMs, job: this.opts.job },
      'envio de métricas ligado',
    );
  }

  /** Para o envio periódico e faz um último envio (os contadores finais não se perdem). */
  async stop(): Promise<void> {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
    await this.push();
  }

  /** Um envio. Devolve `true` se o VictoriaMetrics aceitou. Envios não se sobrepõem. */
  push(): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.doPush().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async doPush(): Promise<boolean> {
    try {
      const body = await this.opts.registry.collect((err) =>
        this.logger.warn({ err: describeError(err) }, 'falha em um coletor de métricas'),
      );
      const res = await this.fetchFn(this.target, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; version=0.0.4' },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`VictoriaMetrics respondeu ${res.status}`);
      if (this.failing) {
        this.failing = false;
        this.logger.info('envio de métricas restabelecido');
      }
      return true;
    } catch (err) {
      if (!this.failing) {
        this.failing = true;
        this.logger.warn({ err: describeError(err) }, 'falha ao enviar métricas; tentando de novo');
      }
      return false;
    }
  }
}
