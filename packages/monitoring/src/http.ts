import type { Histogram, Counter, MetricsRegistry } from './registry';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** Rótulo usado quando nenhuma rota casou (404, varredura de caminhos): um valor só, sem o caminho. */
export const UNMATCHED_ROUTE = '(sem rota)';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC = /^\d+$/;
const LONG_TOKEN = /^[A-Za-z0-9_-]{24,}$/;

/**
 * Normaliza o rótulo de rota. Recebe o MODELO da rota (`/api/v1/orgs/:orgId/members`), nunca a
 * URL real. Como defesa extra, qualquer segmento que pareça identificador (UUID, número, token
 * longo) vira `:id` e a query string é descartada — assim um modelo mal informado não vira uma
 * série por organização ou usuário.
 */
export function normalizeRoute(route: string | undefined): string {
  if (!route) return UNMATCHED_ROUTE;
  const path = route.split('?')[0]!;
  const normalized = path
    .split('/')
    .map((seg) =>
      seg.startsWith(':') || !(UUID.test(seg) || NUMERIC.test(seg) || LONG_TOKEN.test(seg))
        ? seg
        : ':id',
    )
    .join('/');
  return normalized.length > 120 ? `${normalized.slice(0, 120)}…` : normalized || '/';
}

export function normalizeMethod(method: string): string {
  const m = method.toUpperCase();
  return METHODS.has(m) ? m : 'OTHER';
}

export function statusClass(status: number): string {
  return status >= 100 && status < 600 ? `${Math.floor(status / 100)}xx` : 'other';
}

export interface HttpObservation {
  method: string;
  /** Modelo da rota (ex.: `/api/v1/orgs/:orgId`), ou `undefined` quando nada casou. */
  route: string | undefined;
  status: number;
  durationSeconds: number;
}

/** Métricas HTTP da API: contagem por rota/status e latência por rota/classe de status. */
export class HttpMetrics {
  private readonly requests: Counter;
  private readonly duration: Histogram;

  constructor(registry: MetricsRegistry) {
    this.requests = registry.counter({
      name: 'advisor_http_requests_total',
      help: 'Requisições HTTP atendidas, por método, rota normalizada e status.',
      labelNames: ['method', 'route', 'status'],
    });
    this.duration = registry.histogram({
      name: 'advisor_http_request_duration_seconds',
      help: 'Latência das requisições HTTP (segundos), por método, rota normalizada e classe de status.',
      labelNames: ['method', 'route', 'status_class'],
    });
  }

  observe(o: HttpObservation): void {
    const method = normalizeMethod(o.method);
    const route = normalizeRoute(o.route);
    const status = o.status >= 100 && o.status < 600 ? String(o.status) : 'other';
    this.requests.inc({ method, route, status });
    this.duration.observe(o.durationSeconds, {
      method,
      route,
      status_class: statusClass(o.status),
    });
  }
}
