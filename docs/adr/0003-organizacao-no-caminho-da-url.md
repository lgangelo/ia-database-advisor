# ADR-0003 — Organização ativa no caminho da URL

**Status:** aprovado em 2026-12-20. **Decisão:** `/api/v1/orgs/:orgId/...`. O `orgId` é intenção; autoridade vem da membership verificada no servidor. Não-membro recebe 404. **Alternativas descartadas:** header `X-Organization-Id` (invisível em logs/caches, fácil de esquecer); org no token (troca de org exige reemissão de token). **Consequência:** muda a forma das rotas do §19 (tabela de mapeamento em API_CONTRACTS §1.3).

