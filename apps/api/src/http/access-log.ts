import type { Logger } from '@advisor/core';
import type { NextFunction, Request, Response } from 'express';

/** Log estruturado de cada requisição (sem corpo, cookies ou cabeçalhos sensíveis). */
export function accessLog(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      logger[level](
        {
          requestId: req.requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Math.round(ms),
          ip: req.clientIp,
        },
        'http',
      );
    });
    next();
  };
}
