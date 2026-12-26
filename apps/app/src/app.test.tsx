import { describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError, errorMessage, safeNext } from '@/lib/api';
import { deviceLabel } from '@/lib/device';
import type { AgentSummary, MeResponse, Role } from '@advisor/contracts';
import { assignableRoles, canManageMembers } from '@/lib/roles';
import {
  activeNav,
  auditActionLabel,
  inviteSkippedKey,
  inviteStepState,
  navGroups,
  orgNav,
  pickCurrentOrg,
} from '@/lib/workspace';
import { AGENT_STATUS_LABELS, canManageAgents, timeAgo } from '@/lib/agents';
import {
  canUpdateFindings,
  findingsNote,
  formatEvidenceValue,
  formatParam,
  SEVERITY_LABELS,
  statusActions,
} from '@/lib/findings';

function jsonResponse(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': body === undefined ? 'text/plain' : 'application/json' },
  });
}

describe('ApiClient', () => {
  it('manda X-CSRF-Token só em métodos que alteram estado, e mesma origem', async () => {
    const calls: [string, RequestInit][] = [];
    const client = new ApiClient({
      readCookie: () => 'csrf-123',
      fetch: async (url, init) => (
        calls.push([String(url), init!]),
        jsonResponse(200, { ok: true })
      ),
    });
    await client.get('/me');
    await client.post('/orgs', { name: 'Acme' });
    const getHeaders = calls[0]![1].headers as Record<string, string>;
    const postHeaders = calls[1]![1].headers as Record<string, string>;
    expect(calls[0]![0]).toBe('/api/v1/me');
    expect(getHeaders['X-CSRF-Token']).toBeUndefined();
    expect(postHeaders['X-CSRF-Token']).toBe('csrf-123');
    expect(calls[1]![1].credentials).toBe('same-origin');
    expect(calls[1]![1].body).toBe('{"name":"Acme"}');
  });

  it('CSRF: prefere __Host-adv_csrf (HTTPS) e usa adv_csrf em http', async () => {
    const sentToken = async (jar: Record<string, string>) => {
      let header: string | undefined;
      const client = new ApiClient({
        readCookie: (n) => jar[n],
        fetch: async (_url, init) => {
          header = (init!.headers as Record<string, string>)['X-CSRF-Token'];
          return jsonResponse(204);
        },
      });
      await client.post('/auth/logout');
      return header;
    };
    expect(await sentToken({ '__Host-adv_csrf': 'seguro', adv_csrf: 'plantado' })).toBe('seguro');
    expect(await sentToken({ adv_csrf: 'dev' })).toBe('dev');
    expect(await sentToken({})).toBeUndefined();
  });

  it('em 401 renova a sessão uma vez e repete a chamada', async () => {
    const paths: string[] = [];
    let first = true;
    const client = new ApiClient({
      readCookie: () => undefined,
      fetch: async (url) => {
        const path = String(url);
        paths.push(path);
        if (path.endsWith('/auth/refresh')) return jsonResponse(204);
        if (first) {
          first = false;
          return jsonResponse(401, { code: 'AUTH_UNAUTHENTICATED' });
        }
        return jsonResponse(200, { user: 'ana' });
      },
    });
    expect(await client.get('/me')).toEqual({ user: 'ana' });
    expect(paths).toEqual(['/api/v1/me', '/api/v1/auth/refresh', '/api/v1/me']);
  });

  it('refresh recusado: avisa que a sessão acabou e lança o 401', async () => {
    const expired = vi.fn();
    const client = new ApiClient({
      onSessionExpired: expired,
      fetch: async (url) =>
        String(url).endsWith('/auth/refresh')
          ? jsonResponse(401, { code: 'AUTH_SESSION_REVOKED' })
          : jsonResponse(401, { code: 'AUTH_UNAUTHENTICATED' }),
    });
    await expect(client.get('/me')).rejects.toMatchObject({ code: 'AUTH_UNAUTHENTICATED' });
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('outra aba renovou primeiro (409): repete a chamada com os cookies novos, sem deslogar', async () => {
    const expired = vi.fn();
    let calls = 0;
    const client = new ApiClient({
      onSessionExpired: expired,
      fetch: async (url) => {
        if (String(url).endsWith('/auth/refresh')) {
          return jsonResponse(409, { code: 'AUTH_REFRESH_CONCURRENT' });
        }
        return ++calls === 1
          ? jsonResponse(401, { code: 'AUTH_UNAUTHENTICATED' })
          : jsonResponse(200, { user: 'ana' });
      },
    });
    expect(await client.get('/me')).toEqual({ user: 'ana' });
    expect(expired).not.toHaveBeenCalled();
  });

  it('login com senha errada não tenta refresh', async () => {
    const paths: string[] = [];
    const client = new ApiClient({
      fetch: async (url) => (
        paths.push(String(url)),
        jsonResponse(401, { code: 'AUTH_INVALID_CREDENTIALS' })
      ),
    });
    await expect(client.post('/auth/login', {})).rejects.toBeInstanceOf(ApiError);
    expect(paths).toEqual(['/api/v1/auth/login']);
  });

  it('rotas de senha (pública, sem sessão) também não tentam refresh', async () => {
    const paths: string[] = [];
    const client = new ApiClient({
      fetch: async (url) => (
        paths.push(String(url)),
        jsonResponse(401, { code: 'AUTH_UNAUTHENTICATED' })
      ),
    });
    await expect(client.post('/auth/password/reset', {})).rejects.toBeInstanceOf(ApiError);
    await expect(client.post('/auth/password/forgot', {})).rejects.toBeInstanceOf(ApiError);
    expect(paths).toEqual(['/api/v1/auth/password/reset', '/api/v1/auth/password/forgot']);
  });

  it('várias chamadas com 401 ao mesmo tempo fazem um só refresh', async () => {
    let refreshes = 0;
    const seen = new Set<string>();
    const client = new ApiClient({
      fetch: async (url) => {
        const p = String(url);
        if (p.endsWith('/auth/refresh')) {
          refreshes++;
          await new Promise((r) => setTimeout(r, 10));
          return jsonResponse(204);
        }
        if (!seen.has(p)) {
          seen.add(p);
          return jsonResponse(401, { code: 'AUTH_UNAUTHENTICATED' });
        }
        return jsonResponse(200, {});
      },
    });
    await Promise.all([client.get('/a'), client.get('/b'), client.get('/c')]);
    expect(refreshes).toBe(1);
  });

  it('erros viram mensagens em português e erros de campo ficam acessíveis', async () => {
    const client = new ApiClient({
      fetch: async () =>
        jsonResponse(400, {
          code: 'VALIDATION_FAILED',
          errors: [{ path: 'password', message: 'mínimo de 12 caracteres' }],
        }),
    });
    const err = (await client.post('/auth/register', {}).catch((e: unknown) => e)) as ApiError;
    expect(err.fieldError('password')).toBe('mínimo de 12 caracteres');
    expect(errorMessage(err)).toBe('Confira os campos destacados.');
    expect(errorMessage(new TypeError('Failed to fetch'))).toMatch(/servidor/);
    expect(errorMessage(new ApiError({ status: 502, code: 'X' }))).toMatch(/servidor/);
  });
});

describe('safeNext (sem open redirect)', () => {
  it.each([
    ['/orgs/1', '/orgs/1'],
    ['https://malicioso.example', '/'],
    ['//malicioso.example', '/'],
    ['/\\malicioso.example', '/'],
    ['/\t/malicioso.example', '/'],
    ['/\n/malicioso.example', '/'],
    ['/\r/malicioso.example', '/'],
    ['/orgs/1?aba=membros#convites', '/orgs/1?aba=membros#convites'],
    [null, '/'],
  ])('%s → %s', (input, expected) => {
    expect(safeNext(input)).toBe(expected);
  });
});

describe('papéis na interface', () => {
  it('espelha a regra do servidor', () => {
    expect(canManageMembers('owner')).toBe(true);
    expect(canManageMembers('viewer')).toBe(false);
    expect(assignableRoles('admin')).not.toContain('owner');
    expect(assignableRoles('owner')).toContain('owner');
    expect(assignableRoles('member')).toEqual([]);
  });
});

describe('rótulo do aparelho nas sessões', () => {
  it('reconhece navegador e sistema comuns', () => {
    expect(
      deviceLabel(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0',
      ),
    ).toBe('Edge no Windows');
    expect(
      deviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari no iOS');
    expect(
      deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'),
    ).toBe('Firefox no Linux');
    expect(deviceLabel('curl/8.11.0')).toBe('curl');
    expect(deviceLabel(null)).toBe('Aparelho desconhecido');
  });
});

describe('navegação do app', () => {
  const ORG_A = '0190f000-0000-7000-8000-0000000000a1';
  const ORG_B = '0190f000-0000-7000-8000-0000000000a2';
  const me = (roles: [string, Role][]): MeResponse => ({
    user: { id: 'u', name: 'Ana', email: 'ana@exemplo.test', emailVerified: true },
    memberships: roles.map(([id, role]) => ({
      organization: { id, name: id, slug: id, status: 'active' },
      role,
    })),
  });

  it('abre a última organização se ainda houver acesso; senão a primeira; Financeiro não conta', () => {
    const m = me([
      [ORG_A, 'billing'],
      [ORG_B, 'viewer'],
    ]);
    expect(pickCurrentOrg(m, ORG_B)?.organization.id).toBe(ORG_B);
    expect(pickCurrentOrg(m, ORG_A)?.organization.id).toBe(ORG_B);
    expect(pickCurrentOrg(m, null)?.organization.id).toBe(ORG_B);
    expect(pickCurrentOrg(me([[ORG_A, 'billing']]), null)).toBeNull();
  });

  it('todas as áreas têm link (nenhum "em breve"); Atividade só para owner e admin', () => {
    const owner = orgNav(ORG_A, 'owner', false);
    expect(owner.filter((i) => i.href === null)).toEqual([]);
    expect(owner.find((i) => i.key === 'diagnosticos')?.href).toBe(`/orgs/${ORG_A}/diagnosticos`);
    expect(owner.find((i) => i.key === 'servidores')?.href).toBe(`/orgs/${ORG_A}/servidores`);
    expect(owner.map((i) => i.key)).toContain('atividade');
    expect(orgNav(ORG_A, 'member', false).map((i) => i.key)).not.toContain('atividade');
    expect(orgNav(ORG_A, 'viewer', false).map((i) => i.key)).toContain('configuracoes');
  });

  it('menu em três grupos, com Painel geral e Meus painéis separados', () => {
    const groups = navGroups(orgNav(ORG_A, 'owner', false));
    expect(groups.map((g) => [g.label, g.items.map((i) => i.label)])).toEqual([
      ['Acompanhar', expect.arrayContaining(['Visão geral', 'Painel geral', 'Meus painéis'])],
      ['Problemas', ['Diagnósticos', 'Alertas']],
      ['Administrar', ['Servidores e agentes', 'Membros', 'Atividade', 'Configurações']],
    ]);
    // Nenhum item se perde ao agrupar, e grupo vazio não aparece.
    expect(groups.flatMap((g) => g.items)).toHaveLength(orgNav(ORG_A, 'owner', false).length);
    expect(navGroups(orgNav(ORG_A, 'billing', null)).map((g) => g.key)).toEqual(['administrar']);
  });

  it('marca o item ativo pelo caminho', () => {
    expect(activeNav(`/orgs/${ORG_A}`, ORG_A)).toBe('visao-geral');
    expect(activeNav(`/orgs/${ORG_A}/membros`, ORG_A)).toBe('membros');
    expect(activeNav(`/orgs/${ORG_A}/servidores`, ORG_A)).toBe('servidores');
    expect(activeNav(`/orgs/${ORG_A}/diagnosticos/abc`, ORG_A)).toBe('diagnosticos');
    expect(activeNav(`/orgs/${ORG_A}/configuracoes`, ORG_A)).toBe('configuracoes');
    expect(activeNav(`/orgs/${ORG_A}/outra`, ORG_A)).toBeNull();
  });

  it('ações da auditoria em português; desconhecida aparece como veio', () => {
    expect(auditActionLabel('organization.created')).toBe('Organização criada');
    expect(auditActionLabel('x.y')).toBe('x.y');
  });
});

describe('passo "Convidar a equipe"', () => {
  it('não bloqueia: pode ficar para depois e conta como feito com mais de um membro', () => {
    expect(inviteStepState(1, false)).toBe('pending');
    expect(inviteStepState(1, true)).toBe('skipped');
    expect(inviteStepState(null, true)).toBe('skipped');
    expect(inviteStepState(2, true)).toBe('done');
    expect(inviteSkippedKey('org-1')).not.toBe(inviteSkippedKey('org-2'));
  });
});

describe('servidores e agentes', () => {
  it('gerenciar agentes: owner, admin e membro; leitura e financeiro não', () => {
    expect(
      (['owner', 'admin', 'member', 'viewer', 'billing'] as Role[]).map(canManageAgents),
    ).toEqual([true, true, true, false, false]);
  });

  it('status em português, inclusive "Aguardando instalação"', () => {
    expect(AGENT_STATUS_LABELS.pending_install).toBe('Aguardando instalação');
    expect(AGENT_STATUS_LABELS.offline).toBe('Sem sinal');
  });

  it('último sinal relativo; sem heartbeat → nunca', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    expect(timeAgo(null, now)).toBe('nunca');
    expect(timeAgo('2026-12-20T11:59:30Z', now)).toBe('agora há pouco');
    expect(timeAgo('2026-12-20T11:55:00Z', now)).toBe('há 5 min');
    expect(timeAgo('2026-12-20T09:00:00Z', now)).toBe('há 3 h');
    expect(timeAgo('2026-12-15T12:00:00Z', now)).toBe('há 5 dias');
  });

  it('erros do gateway com mensagem em português', () => {
    const err = new ApiError({ status: 409, code: 'AGENT_NAME_TAKEN' });
    expect(errorMessage(err)).toBe('Já existe um servidor com este nome.');
    expect(auditActionLabel('agent.enrollment_reused')).toBe(
      'Tentativa de reusar comando de instalação',
    );
  });
});

describe('diagnósticos', () => {
  it('mudar situação: owner, admin e membro; leitura e financeiro não', () => {
    expect(
      ['owner', 'admin', 'member', 'viewer', 'billing'].map((r) => canUpdateFindings(r as Role)),
    ).toEqual([true, true, true, false, false]);
  });

  it('ações manuais seguem a tabela do servidor; resolvido não tem ação (só com evidência)', () => {
    expect(statusActions('NEW').map((a) => a.to)).toEqual(['ACKNOWLEDGED', 'SUPPRESSED']);
    expect(statusActions('ACKNOWLEDGED').map((a) => a.to)).toEqual(['OPEN', 'SUPPRESSED']);
    expect(statusActions('SUPPRESSED').map((a) => a.to)).toEqual(['OPEN', 'ACKNOWLEDGED']);
    expect(statusActions('RESOLVED')).toEqual([]);
    expect(SEVERITY_LABELS.CRITICAL).toBe('Crítico');
  });

  it('parâmetros e valores legíveis', () => {
    expect(formatParam('minDownMs', 60_000)).toBe('1 min');
    expect(formatParam('lagMs', 30_000)).toBe('30 s');
    expect(formatParam('ratio', 0.9)).toBe('0,9');
    expect(formatEvidenceValue(null)).toBe('—');
    expect(formatEvidenceValue(1234.567)).toBe('1.234,57');
    expect(formatEvidenceValue(true)).toBe('sim');
  });

  it('card "Achados abertos": sem agente conectado não promete número', () => {
    const counts = (open: number, critical = 0) => ({
      open,
      bySeverity: { CRITICAL: critical, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: open - critical },
      lastSeenAt: open ? '2026-12-20T12:00:00Z' : null,
    });
    const agent = { lastHeartbeatAt: '2026-12-20T12:00:00Z' } as AgentSummary;
    expect(findingsNote(null, null)).toBe('Ver diagnósticos →');
    expect(findingsNote(counts(0), [])).toBe('Aparecem depois do primeiro agente.');
    expect(findingsNote(counts(0), [agent])).toBe('Nenhum problema detectado · ver diagnósticos →');
    expect(findingsNote(counts(3, 2), [agent])).toBe('2 crítico(s) · ver diagnósticos →');
  });

  it('erro de transição concorrente em português', () => {
    expect(errorMessage(new ApiError({ status: 409, code: 'FINDING_STATUS_INVALID' }))).toContain(
      'Recarregue',
    );
  });
});

describe('Content-Security-Policy', () => {
  it('produção: só scripts com o nonce, sem inline nem eval, sem frames nem plugins', async () => {
    const { buildCsp } = await import('@/lib/csp');
    const csp = buildCsp('abc123', false);
    expect(csp).toContain("script-src 'self' 'nonce-abc123' 'strict-dynamic'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain('upgrade-insecure-requests');
  });

  it('dev: libera eval do React e não força https em localhost', async () => {
    const { buildCsp } = await import('@/lib/csp');
    const csp = buildCsp('n', true);
    expect(csp).toContain("'unsafe-eval'");
    expect(csp).not.toContain('upgrade-insecure-requests');
  });

  it('nonce novo a cada chamada', async () => {
    const { newNonce } = await import('@/lib/csp');
    const a = newNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(newNonce()).not.toBe(a);
  });
});
