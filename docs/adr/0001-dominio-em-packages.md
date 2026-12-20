# ADR-0001 — Domínio em `packages/*`, HTTP em `apps/api`, filas em `apps/worker`

**Status:** aprovado em 2026-12-20. **Contexto:** API e worker compartilham regras (billing, diagnostics). **Decisão:** cada domínio é um módulo NestJS sem controllers em `packages/<domínio>`; `apps/api` adiciona controllers/guards; `apps/worker` adiciona processors BullMQ. Fronteiras verificadas por lint. **Consequência:** uma única implementação por regra; continua sendo monólito modular (dois processos, um código).

