# ADR-0004 — Namespaces separados para usuário e agente

**Status:** aprovado em 2026-12-20. **Decisão:** `/api/v1` (usuário: cookie de sessão + CSRF) e `/agent/v1` (agente: credencial individual + HMAC + anti-replay; depois mTLS). O claim de enrollment passa a ser `POST /agent/v1/enroll`. **Consequência:** guards, rate limits e versionamento independentes; agente antigo continua funcionando quando a API de usuário evolui.

