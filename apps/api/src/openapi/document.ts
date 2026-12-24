import { problemSchema } from '@advisor/contracts';
import { RequestMethod, type Type } from '@nestjs/common';
import {
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { z } from 'zod';
import { PUBLIC_KEY, SKIP_CSRF_KEY } from '../auth/guards';
import { RATE_LIMIT_KEY, type RateLimitRule } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { CAN_KEY } from '../orgs/tenant.guard';
import { OPERATION_DOCS, type OperationDoc } from './operations';

/**
 * Documento OpenAPI 3.1 gerado em tempo de execução (T-116), sem segunda fonte de verdade:
 * - rotas, métodos, status e parâmetros de caminho: metadados dos decorators do Nest;
 * - corpo e query: o schema do `ZodPipe` da própria rota (o mesmo que valida a requisição);
 * - autenticação, CSRF, permissão (`@Can`) e limite de taxa: decorators;
 * - resposta: schemas de `@advisor/contracts` indicados em `OPERATION_DOCS`.
 * JSON Schema via `z.toJSONSchema` do zod 4 (draft 2020-12, que é o dialeto do OpenAPI 3.1).
 */

type JsonSchema = Record<string, unknown>;

const HTTP_METHODS: Partial<Record<RequestMethod, string>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.DELETE]: 'delete',
  [RequestMethod.PATCH]: 'patch',
};

const STATE_CHANGING = new Set(['post', 'put', 'patch', 'delete']);

/** Uma rota como o Express a registra: `GET /api/v1/orgs/:orgId`. */
export interface DiscoveredRoute {
  method: string;
  path: string;
  key: string;
  controller: Type;
  handler: string;
}

function joinPath(...parts: (string | undefined)[]): string {
  const segs = parts
    .flatMap((p) => (p ?? '').split('/'))
    .map((s) => s.trim())
    .filter(Boolean);
  return `/${segs.join('/')}`;
}

function firstPath(value: unknown): string | undefined {
  return Array.isArray(value) ? (value[0] as string | undefined) : (value as string | undefined);
}

/** Rotas declaradas nos controllers (o teste compara com as que o Express registrou). */
export function discoverRoutes(controllers: readonly Type[]): DiscoveredRoute[] {
  const out: DiscoveredRoute[] = [];
  for (const controller of controllers) {
    const base = firstPath(Reflect.getMetadata(PATH_METADATA, controller));
    const proto = controller.prototype as Record<string, unknown>;
    for (const handler of Object.getOwnPropertyNames(proto)) {
      if (handler === 'constructor') continue;
      const fn = proto[handler];
      if (typeof fn !== 'function') continue;
      const methodId = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod | undefined;
      if (methodId === undefined) continue;
      const method = HTTP_METHODS[methodId];
      if (!method)
        throw new Error(`Método HTTP sem suporte no OpenAPI: ${controller.name}.${handler}`);
      const path = joinPath(base, firstPath(Reflect.getMetadata(PATH_METADATA, fn)));
      out.push({ method, path, key: `${method.toUpperCase()} ${path}`, controller, handler });
    }
  }
  return out;
}

function toJsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const json = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io,
    // Transformações e refinamentos não têm forma em JSON Schema: o servidor continua validando.
    unrepresentable: 'any',
  }) as JsonSchema;
  delete json.$schema;
  return json;
}

function meta<T>(key: string, route: DiscoveredRoute): T | undefined {
  const fn = (route.controller.prototype as Record<string, unknown>)[route.handler] as object;
  return (Reflect.getMetadata(key, fn) ?? Reflect.getMetadata(key, route.controller)) as
    T | undefined;
}

/** Schemas dos `ZodPipe` de corpo e de query declarados nos parâmetros da rota. */
function pipeSchemas(route: DiscoveredRoute): { body?: z.ZodType; query?: z.ZodType } {
  const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, route.controller, route.handler) ??
    {}) as Record<string, { pipes?: unknown[] }>;
  const found: { body?: z.ZodType; query?: z.ZodType } = {};
  for (const [key, arg] of Object.entries(args)) {
    const type = Number(key.split(':')[0]);
    const pipe = arg.pipes?.find((p): p is ZodPipe<z.ZodType> => p instanceof ZodPipe);
    if (!pipe) continue;
    if (type === RouteParamtypes.BODY) found.body = pipe.schema;
    if (type === RouteParamtypes.QUERY) found.query = pipe.schema;
  }
  return found;
}

function successStatus(route: DiscoveredRoute): number {
  const code = meta<number>(HTTP_CODE_METADATA, route);
  return code ?? (route.method === 'post' ? 201 : 200);
}

function security(route: DiscoveredRoute): Record<string, string[]>[] {
  if (route.path.startsWith('/agent/v1/') && route.path !== '/agent/v1/enroll') {
    return [{ agentHmac: [] }];
  }
  if (meta<boolean>(PUBLIC_KEY, route)) return [];
  const csrf = STATE_CHANGING.has(route.method) && !meta<boolean>(SKIP_CSRF_KEY, route);
  return [csrf ? { sessionCookie: [], csrfHeader: [] } : { sessionCookie: [] }];
}

function operation(route: DiscoveredRoute, doc: OperationDoc): JsonSchema {
  const { body: pipeBody, query } = pipeSchemas(route);
  const body = doc.body ?? pipeBody;
  const parameters: JsonSchema[] = [];
  for (const m of route.path.matchAll(/:(\w+)/g)) {
    parameters.push({ name: m[1], in: 'path', required: true, schema: { type: 'string' } });
  }
  if (query) {
    const json = toJsonSchema(query, 'input');
    const props = (json.properties ?? {}) as Record<string, JsonSchema>;
    const required = new Set((json.required as string[] | undefined) ?? []);
    for (const [name, schema] of Object.entries(props)) {
      parameters.push({ name, in: 'query', required: required.has(name), schema });
    }
  }

  const status = String(successStatus(route));
  const success: JsonSchema = { description: status === '204' ? 'Sem conteúdo' : 'Sucesso' };
  if (doc.response) {
    success.content = { 'application/json': { schema: toJsonSchema(doc.response, 'output') } };
  } else if (doc.responseContentType) {
    success.content = { [doc.responseContentType]: { schema: { type: 'string' } } };
  }
  const responses: JsonSchema = { [status]: success };
  for (const [code, description] of Object.entries(doc.extraResponses ?? {})) {
    responses[code] = { description };
  }
  responses.default = { $ref: '#/components/responses/Problem' };

  const op: JsonSchema = {
    operationId: `${route.controller.name}.${route.handler}`,
    summary: doc.summary,
    tags: [doc.tag],
    security: security(route),
    responses,
  };
  if (parameters.length) op.parameters = parameters;
  if (body) {
    op.requestBody = {
      required: true,
      content: { 'application/json': { schema: toJsonSchema(body, 'input') } },
    };
  }
  const permission = meta<string>(CAN_KEY, route);
  if (permission) op['x-advisor-permission'] = permission;
  const rate = meta<RateLimitRule>(RATE_LIMIT_KEY, route);
  if (rate) op['x-advisor-rate-limit'] = { limit: rate.limit, windowSec: rate.windowSec };
  return op;
}

export interface OpenApiOptions {
  version: string;
  /** URL pública (APP_URL): o documento é servido na mesma origem do app. */
  serverUrl: string;
}

export function buildOpenApiDocument(
  controllers: readonly Type[],
  opts: OpenApiOptions,
): JsonSchema {
  const paths: Record<string, Record<string, JsonSchema>> = {};
  const missing: string[] = [];
  for (const route of discoverRoutes(controllers)) {
    const doc = OPERATION_DOCS[route.key];
    if (!doc) {
      missing.push(route.key);
      continue;
    }
    const openapiPath = route.path.replace(/:(\w+)/g, '{$1}');
    (paths[openapiPath] ??= {})[route.method] = operation(route, doc);
  }
  if (missing.length) {
    throw new Error(
      `Rotas sem entrada em OPERATION_DOCS (openapi/operations.ts): ${missing.join(', ')}`,
    );
  }
  return {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    info: {
      title: 'AI Database Advisor — API',
      version: opts.version,
      description:
        'Gerado dos schemas zod de @advisor/contracts e dos decorators dos controllers (T-116). ' +
        'Usuário: cookies HttpOnly + X-CSRF-Token nas escritas. Agente: ADV1-HMAC-SHA256 (T-31).',
    },
    servers: [{ url: opts.serverUrl }],
    paths,
    components: {
      securitySchemes: {
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: '__Host-adv_access',
          description: 'Sessão (em http de desenvolvimento o nome é adv_access).',
        },
        csrfHeader: {
          type: 'apiKey',
          in: 'header',
          name: 'X-CSRF-Token',
          description: 'Igual ao cookie __Host-adv_csrf (double submit).',
        },
        agentHmac: {
          type: 'apiKey',
          in: 'header',
          name: 'Authorization',
          description:
            '`Agent <agentId>.<assinatura>` com X-Agent-Timestamp e X-Agent-Nonce (ADV1-HMAC-SHA256, T-31).',
        },
      },
      responses: {
        Problem: {
          description: 'Erro (RFC 9457)',
          content: {
            'application/problem+json': { schema: toJsonSchema(problemSchema, 'output') },
          },
        },
      },
    },
  };
}
