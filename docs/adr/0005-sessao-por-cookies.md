# ADR-0005 — Sessão por cookies HttpOnly com refresh rotativo

**Status:** aprovado em 2026-12-20. **Decisão:** access JWT curto (10 min) + refresh opaco rotativo (30 dias) com detecção de reuso por família; cookies `HttpOnly; Secure; SameSite=Lax`; CSRF double submit; CORS restrito. Tokens nunca acessíveis ao JavaScript. **Alternativa descartada:** tokens em `localStorage` (exposição a XSS). **Consequência:** app e API precisam estar sob o mesmo domínio registrável (já previsto no §5).

