import type { Type } from '@nestjs/common';
import { Controller, Get, Header } from '@nestjs/common';
import { Public } from '../auth/guards';
import type { ApiConfig } from '../config';
import { buildOpenApiDocument } from './document';

/**
 * `GET /api/v1/openapi.json` (T-116). Só é registrado quando `openApiEnabled(config)`: em
 * produção fica desligado por padrão (`OPENAPI_ENABLED=true` liga de propósito). Gerado uma vez,
 * na primeira chamada, a partir dos mesmos controllers que a API registra.
 */
export function openApiController(controllers: readonly Type[], config: ApiConfig): Type {
  let cached: Record<string, unknown> | undefined;

  @Controller('api/v1')
  @Public()
  class OpenApiController {
    @Get('openapi.json')
    @Header('Cache-Control', 'no-store')
    document() {
      cached ??= buildOpenApiDocument([...controllers, OpenApiController], {
        version: process.env.ADVISOR_VERSION ?? '0.0.0-dev',
        serverUrl: config.APP_URL,
      });
      return cached;
    }
  }
  return OpenApiController;
}
