/**
 * Cliente da API (mesma origem: /api/v1). Sessão em cookies HttpOnly que o JS não lê;
 * o JS só lê o cookie de CSRF para mandar no cabeçalho X-CSRF-Token (double submit). Em HTTPS o
 * cookie é `__Host-adv_csrf`; em http (desenvolvimento), `adv_csrf`.
 * Em 401 por sessão expirada, tenta UMA renovação (refresh) e repete a chamada.
 */

export interface Problem {
  status: number;
  code: string;
  title?: string;
  detail?: string;
  errors?: { path: string; message: string }[];
  requestId?: string;
}

export class ApiError extends Error {
  constructor(readonly problem: Problem) {
    super(problem.detail ?? problem.title ?? problem.code);
  }
  get status() {
    return this.problem.status;
  }
  get code() {
    return this.problem.code;
  }
  /** Mensagem do campo, para exibir ao lado do input. */
  fieldError(path: string): string | undefined {
    return this.problem.errors?.find((e) => e.path === path)?.message;
  }
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Lê um cookie pelo nome (injetável nos testes). */
  readCookie?: (name: string) => string | undefined;
  /** Chamado quando a sessão acabou de vez (refresh recusado). */
  onSessionExpired?: () => void;
}

export function readBrowserCookie(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const match = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : undefined;
}

/** Nomes do cookie de CSRF, na ordem de preferência (o `__Host-` não pode ser plantado). */
export const CSRF_COOKIE_NAMES = ['__Host-adv_csrf', 'adv_csrf'] as const;

/** Sem resposta nesse tempo, a tela avisa em vez de esperar para sempre. Alteração e laudo demoram mais. */
const READ_TIMEOUT_MS = 30_000;
const SLOW_TIMEOUT_MS = 90_000;

const MUTATING = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
/** Rotas em que um 401 é resposta esperada (não adianta tentar refresh). */
const NO_REFRESH = [
  '/auth/login',
  '/auth/register',
  '/auth/verify-email',
  '/auth/refresh',
  '/auth/password/',
];

export class ApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly readCookie: (name: string) => string | undefined;
  private refreshing: Promise<'renewed' | 'concurrent' | 'expired'> | undefined;

  constructor(private readonly opts: ApiClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? '/api/v1';
    this.fetchImpl = opts.fetch ?? ((...args) => fetch(...args));
    this.readCookie = opts.readCookie ?? readBrowserCookie;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }
  post<T>(path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    return this.request<T>('POST', path, body, false, headers);
  }
  patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PATCH', path, body);
  }
  delete<T = void>(path: string): Promise<T> {
    return this.request<T>('DELETE', path);
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    retried = false,
    extra?: Record<string, string>,
  ): Promise<T> {
    const headers: Record<string, string> = { ...extra, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (MUTATING.has(method)) {
      const csrf = CSRF_COOKIE_NAMES.map((n) => this.readCookie(n)).find(Boolean);
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      signal: AbortSignal.timeout(
        MUTATING.has(method) || path.includes('/report') ? SLOW_TIMEOUT_MS : READ_TIMEOUT_MS,
      ),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (res.status === 401 && !retried && !NO_REFRESH.some((p) => path.startsWith(p))) {
      const outcome = await this.refresh();
      // 'concurrent': outra aba renovou primeiro e os cookies novos já valem; repete também.
      if (outcome !== 'expired') return this.request<T>(method, path, body, true, extra);
      this.opts.onSessionExpired?.();
    }
    if (!res.ok) throw new ApiError(await parseProblem(res));
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /** Uma renovação por vez, mesmo com várias chamadas recebendo 401 ao mesmo tempo. */
  private refresh(): Promise<'renewed' | 'concurrent' | 'expired'> {
    this.refreshing ??= this.request<void>('POST', '/auth/refresh', undefined, true)
      .then(
        () => 'renewed' as const,
        (err: unknown) => {
          if (err instanceof ApiError && err.code === 'AUTH_REFRESH_CONCURRENT') {
            return 'concurrent' as const;
          }
          // Só a recusa encerra a sessão. Plataforma fora do ar ou rede caída é falha passageira:
          // a tela mostra o erro e a pessoa continua onde estava.
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            return 'expired' as const;
          }
          throw err;
        },
      )
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }
}

async function parseProblem(res: Response): Promise<Problem> {
  try {
    const body = (await res.json()) as Partial<Problem>;
    return { ...body, status: res.status, code: body.code ?? 'UNKNOWN' };
  } catch {
    return { status: res.status, code: res.status >= 500 ? 'INTERNAL' : 'UNKNOWN' };
  }
}

/** Mensagens em português para os códigos que o usuário pode ver. */
const MESSAGES: Record<string, string> = {
  AUTH_INVALID_CREDENTIALS: 'E-mail ou senha inválidos.',
  AUTH_EMAIL_NOT_VERIFIED:
    'Confirme seu e-mail antes de continuar. Verifique sua caixa de entrada.',
  AUTH_UNAUTHENTICATED: 'Sua sessão expirou. Entre novamente.',
  AUTH_SESSION_REVOKED: 'Sua sessão foi encerrada. Entre novamente.',
  AUTH_TOKEN_INVALID: 'Link inválido ou expirado.',
  RATE_LIMITED: 'Muitas tentativas. Aguarde um pouco e tente de novo.',
  VALIDATION_FAILED: 'Confira os campos destacados.',
  ORG_SLUG_TAKEN: 'Este endereço já está em uso.',
  ORG_FORBIDDEN: 'Seu papel nesta organização não permite esta ação.',
  ORG_LAST_OWNER: 'A organização precisa de pelo menos um owner.',
  ORG_ALREADY_MEMBER: 'Esta pessoa já é membro da organização.',
  INVITATION_INVALID: 'Convite inválido, expirado ou já utilizado.',
  INVITATION_EMAIL_MISMATCH:
    'Este convite foi enviado para outro e-mail. Entre com a conta do e-mail convidado.',
  INVITATION_ALREADY_PENDING: 'Já existe um convite pendente para este e-mail.',
  CSRF_INVALID: 'A página ficou desatualizada. Recarregue e tente de novo.',
  NOT_FOUND: 'Não encontrado.',
  AGENT_NAME_TAKEN: 'Já existe um servidor com este nome.',
  AGENT_REVOKED: 'Este agente foi revogado.',
  FINDING_STATUS_INVALID: 'A situação deste problema mudou. Recarregue a página e tente de novo.',
  ENTITLEMENT_LIMIT_EXCEEDED: 'O limite do seu plano para este recurso foi atingido.',
  ENTITLEMENT_FEATURE_LOCKED: 'Este recurso não está liberado para a sua organização.',
  ENTITLEMENT_READ_ONLY:
    'A assinatura está suspensa ou encerrada: por enquanto, só é possível consultar.',
  BILLING_TRIAL_UNAVAILABLE: 'O período de teste está indisponível no momento. Tente mais tarde.',
  BILLING_PROVIDER_UNAVAILABLE:
    'O provedor de pagamento não respondeu. Tente de novo em instantes.',
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    return (
      MESSAGES[err.code] ??
      (err.status >= 500 ? 'Erro no servidor. Tente de novo em instantes.' : err.message)
    );
  }
  if (err instanceof Error && err.name === 'TimeoutError') {
    return 'O servidor demorou demais para responder. Tente de novo em instantes.';
  }
  return 'Não foi possível falar com o servidor. Verifique sua conexão.';
}

export const api = new ApiClient({
  onSessionExpired: () => {
    if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/entrar')) {
      const next = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.assign(`/entrar?proximo=${next}`);
    }
  },
});

/**
 * Só aceita caminhos internos como destino pós-login (evita open redirect). Resolve como o
 * navegador faria (que remove TAB/CR/LF e trata "\\" como "/") e exige a mesma origem.
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith('/')) return '/';
  const base = 'https://origem.invalid';
  try {
    const url = new URL(next, base);
    return url.origin === base ? url.pathname + url.search + url.hash : '/';
  } catch {
    return '/';
  }
}
