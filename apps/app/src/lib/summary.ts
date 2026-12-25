import type {
  AgentSummary,
  FindingSummary,
  GlobalDashboard,
  GlobalDashboardInstance,
} from '@advisor/contracts';

/**
 * Regras da Visão geral depois dos primeiros passos: transformam o painel global e os achados em
 * "está tudo bem?", "o que olhar primeiro" e "como está cada banco", sem jargão. Só reorganiza o
 * que as regras de diagnóstico já concluíram; não cria limiar novo e nunca trata falta de dado
 * como saúde.
 */

export type Level = 'problem' | 'attention' | 'unknown' | 'ok';
const LEVEL_ORDER: Record<Level, number> = { problem: 0, attention: 1, unknown: 2, ok: 3 };

export interface FindingsList {
  items: FindingSummary[];
  total: number;
}

/** O que cada regra significa para quem não é DBA. Regra sem texto aqui usa o texto do achado. */
const PLAIN: Record<string, { title: string; meaning: string }> = {
  'DB-001': {
    title: 'O banco está fora do ar',
    meaning: 'O agente não consegue conectar. Os sistemas que dependem dele podem ter parado.',
  },
  'DB-002': {
    title: 'Consultas travadas',
    meaning: 'Uma operação está segurando outras. Quem usa o sistema pode sentir telas congeladas.',
  },
  'DB-003': {
    title: 'Operações canceladas por conflito',
    meaning:
      'Operações se travaram entre si e o banco cancelou uma delas. Alguém pode ter recebido um erro.',
  },
  'DB-004': {
    title: 'Conexões quase esgotadas',
    meaning: 'Se chegar ao limite, o banco passa a recusar novos acessos.',
  },
  'DB-005': {
    title: 'O banco está crescendo rápido',
    meaning: 'Vale descobrir o que está crescendo antes que falte espaço em disco.',
  },
  'DB-006': {
    title: 'O banco está esperando demais',
    meaning: 'As consultas passam muito tempo na fila. O sistema pode parecer lento.',
  },
  'DB-007': {
    title: 'Uma consulta ficou mais lenta',
    meaning: 'Ela está demorando bem mais do que costumava.',
  },
  'DB-008': {
    title: 'Um índice pode acelerar o banco',
    meaning: 'Tabelas estão sendo lidas por inteiro ou sem um índice que ajudaria as consultas.',
  },
  'DB-009': {
    title: 'Estatísticas desatualizadas',
    meaning: 'Com informação antiga sobre as tabelas, o banco pode escolher caminhos mais lentos.',
  },
  'DB-010': {
    title: 'Parte dos dados não está chegando',
    meaning: 'Enquanto a coleta falhar, outros problemas podem passar despercebidos.',
  },
  'DB-012': {
    title: 'Espaço quase cheio',
    meaning: 'Sem espaço, o banco pode parar de gravar.',
  },
};

/** A DB-008 também avisa do contrário: índice que existe e ninguém usa (assunto próprio da regra). */
const UNUSED_INDEX = {
  title: 'Há índice que ninguém usa',
  meaning: 'Ele ocupa espaço e deixa as gravações um pouco mais lentas, sem ajudar nas consultas.',
};

export function plainFinding(f: Pick<FindingSummary, 'ruleId' | 'title' | 'summary' | 'subject'>): {
  title: string;
  meaning: string;
} {
  if (f.ruleId === 'DB-008' && f.subject.endsWith(':indices-sem-uso')) return UNUSED_INDEX;
  return PLAIN[f.ruleId] ?? { title: f.title, meaning: f.summary };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** Silenciado pelo usuário não pede atenção; reconhecido ainda é problema. */
const isActive = (f: FindingSummary) => f.status !== 'SUPPRESSED' && f.status !== 'RESOLVED';
const isIssue = (f: FindingSummary) =>
  f.severity === 'CRITICAL' || f.severity === 'HIGH' || f.severity === 'MEDIUM';

export interface BankState {
  level: Level;
  label: string;
}

/** Lista de achados ausente ou cortada pela paginação: usa as contagens da API. */
export function bankState(row: GlobalDashboardInstance, findings: FindingsList | null): BankState {
  if (row.health === 'down') return { level: 'problem', label: 'Fora do ar' };
  const complete = findings !== null && findings.total <= findings.items.length;
  const own = complete
    ? findings.items.filter((f) => f.instanceId === row.instance.id && isActive(f))
    : null;
  const count = (s: 'CRITICAL' | 'HIGH' | 'MEDIUM') =>
    own ? own.filter((f) => f.severity === s).length : row.findings.bySeverity[s];
  if (count('CRITICAL') + count('HIGH') > 0) return { level: 'problem', label: 'Com problema' };
  if (row.health === 'no_data') return { level: 'attention', label: 'Sem dados' };
  if (count('MEDIUM') > 0 || row.collectorsFailing > 0) {
    return { level: 'attention', label: 'Atenção' };
  }
  if (row.health === 'unknown') return { level: 'unknown', label: 'Não dá para confirmar' };
  return { level: 'ok', label: 'Saudável' };
}

export interface AttentionItem {
  key: string;
  level: 'problem' | 'attention';
  title: string;
  meaning: string;
  /** Banco ou servidor. */
  where: string;
  /** Nome técnico, para quem conhece. */
  technical: string | null;
  since: string | null;
  /** Caminho a partir da organização. */
  href: string;
}

export interface OrgSummary {
  level: Level;
  headline: string;
  detail: string;
  banks: { row: GlobalDashboardInstance; state: BankState }[];
  healthy: number;
  items: AttentionItem[];
  /** Achados de severidade baixa ou informativa: melhoria, não problema. */
  suggestions: number;
  servers: { online: number; total: number } | null;
  /** null = não dá para contar com certeza. */
  last24h: { detected: number; resolved: number } | null;
}

const DAY_MS = 24 * 60 * 60_000;

export function summarize(
  data: GlobalDashboard,
  open: FindingsList | null,
  resolved: FindingsList | null,
  agents: AgentSummary[] | null,
  now: Date = new Date(),
): OrgSummary {
  const banks = data.instances
    .map((row) => ({ row, state: bankState(row, open) }))
    .sort(
      (a, b) =>
        LEVEL_ORDER[a.state.level] - LEVEL_ORDER[b.state.level] ||
        a.row.instance.name.localeCompare(b.row.instance.name, 'pt-BR'),
    );
  const active = (open?.items ?? []).filter(isActive);
  // A API já devolve por gravidade e depois pelo mais recente.
  const items: AttentionItem[] = active.filter(isIssue).map((f) => ({
    key: f.id,
    level: f.severity === 'MEDIUM' ? 'attention' : 'problem',
    ...plainFinding(f),
    where: f.instanceName,
    technical: `${f.ruleId} · ${f.title}`,
    since: f.firstSeenAt,
    href: `/diagnosticos/${f.id}`,
  }));
  for (const { row } of banks) {
    const { id, name } = row.instance;
    const explained = active.some(
      (f) => f.instanceId === id && (f.ruleId === 'DB-001' || f.ruleId === 'DB-010'),
    );
    if (explained || (row.health !== 'down' && row.health !== 'no_data')) continue;
    const down = row.health === 'down';
    items.push({
      key: `banco-${id}`,
      level: down ? 'problem' : 'attention',
      ...(down
        ? PLAIN['DB-001']!
        : {
            title: 'Não estamos recebendo dados',
            meaning: 'Sem dados não dá para saber se este banco está bem. Confira o agente.',
          }),
      where: name,
      technical: null,
      since: null,
      href: `/servidores/bancos/${id}`,
    });
  }
  const connected = agents?.filter((a) => a.status === 'online' || a.status === 'offline') ?? null;
  for (const a of connected ?? []) {
    if (a.status !== 'offline') continue;
    items.push({
      key: `servidor-${a.id}`,
      level: 'attention',
      title: 'Servidor sem sinal',
      meaning: 'O agente parou de responder. Os bancos dele não estão sendo acompanhados.',
      where: a.name,
      technical: null,
      since: a.lastHeartbeatAt,
      href: '/servidores',
    });
  }
  items.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);

  const at = (level: Level) => banks.filter((b) => b.state.level === level).length;
  const offline = connected?.filter((a) => a.status === 'offline').length ?? 0;
  const [problem, attention, unknown] = [at('problem'), at('attention'), at('unknown')];
  let level: Level = 'ok';
  let headline =
    banks.length === 1
      ? 'Tudo certo com o seu banco'
      : `Tudo certo com os seus ${banks.length} bancos`;
  let detail = 'Nenhum problema aberto no que estamos acompanhando.';
  if (problem > 0) {
    level = 'problem';
    headline = plural(problem, 'banco precisa de você agora', 'bancos precisam de você agora');
    detail = 'Comece pelo primeiro item da lista: é o mais grave.';
  } else if (attention > 0) {
    level = 'attention';
    headline = plural(attention, 'banco merece atenção', 'bancos merecem atenção');
    detail = 'Nada crítico, mas vale olhar antes que vire problema.';
  } else if (offline > 0) {
    level = 'attention';
    headline = plural(offline, 'servidor está sem sinal', 'servidores estão sem sinal');
    detail = 'Os bancos desses servidores não estão sendo acompanhados agora.';
  } else if (unknown > 0 || !data.metricsAvailable || open === null) {
    level = 'unknown';
    headline = 'Não dá para confirmar se está tudo bem';
    detail = 'Parte das informações não carregou. Tentamos de novo em 30 segundos.';
  }

  const complete = (l: FindingsList | null): l is FindingsList =>
    l !== null && l.total <= l.items.length;
  const recent = (iso: string | null) => iso !== null && now.getTime() - Date.parse(iso) <= DAY_MS;
  const last24h =
    complete(open) && complete(resolved)
      ? {
          detected: [...open.items, ...resolved.items].filter(
            (f) => isIssue(f) && recent(f.firstSeenAt),
          ).length,
          resolved: resolved.items.filter((f) => isIssue(f) && recent(f.resolvedAt)).length,
        }
      : null;

  return {
    level,
    headline,
    detail,
    banks,
    healthy: at('ok'),
    items,
    suggestions: active.filter((f) => !isIssue(f)).length,
    servers: connected && {
      online: connected.filter((a) => a.status === 'online').length,
      total: connected.length,
    },
    last24h,
  };
}
