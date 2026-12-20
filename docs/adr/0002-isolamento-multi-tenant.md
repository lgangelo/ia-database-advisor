# ADR-0002 — Isolamento multi-tenant em três camadas

**Status:** aprovado em 2026-12-20. **Decisão:** `TenantGuard` (membership) → repositórios exigem `TenantContext` → RLS PostgreSQL com `SET LOCAL app.org_id` e papel sem `BYPASSRLS`. VictoriaMetrics só acessível pelo `MetricsQueryService` com injeção de `organization_id`. Redis com prefixo por org. **Consequência:** cada request com acesso a dados de tenant abre uma transação; custo aceitável.

