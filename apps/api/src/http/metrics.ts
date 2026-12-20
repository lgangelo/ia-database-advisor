import type { HttpMetrics } from '@advisor/monitoring';
import type { NextFunction, Request, Response } from 'express';

/**
 * Modelo da rota que atendeu a requisição (`/api/v1/orgs/:orgId/members`), nunca a URL real:
 * ids de organização, usuário ou convite não viram rótulo. Sem rota casada → `undefined`.
 */
export function routeTemplate(req: Pick<Request, 'baseUrl' | 'route'>): string | undefined {
  const path: unknown = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof path !== 'string') return undefined;
  return `${req.baseUrl ?? ''}${path}`;
}

/** Registra contagem e latência de cada requisição (E01-24). */
export function httpMetrics(metrics: HttpMetrics) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const start = process.hrtime.bigint();
    let done = false;
    const record = () => {
      if (done) return;
      done = true;
      metrics.observe({
        method: req.method,
        route: routeTemplate(req),
        // Conexão fechada antes da resposta: o status ainda é o padrão (200); marcamos 499.
        status: res.writableFinished ? res.statusCode : 499,
        durationSeconds: Number(process.hrtime.bigint() - start) / 1e9,
      });
    };
    res.once('finish', record);
    res.once('close', record);
    next();
  };
}
