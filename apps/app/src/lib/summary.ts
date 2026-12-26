import type {
  AgentSummary,
  FindingSummary,
  GlobalDashboard,
  GlobalDashboardInstance,
} from '@advisor/contracts';
import { PLAIN_FINDINGS, plainFinding } from '@advisor/contracts/dist/plain-findings';
import { groupFindings } from './finding-group';
import { maintenanceText } from './maintenance';

/**
 * Regras da Visão geral depois dos primeiros passos: transformam o painel global e os achados em
 * "está tudo bem?", "o que olhar primeiro" e "como está cada banco", sem jargão. Só reorganiza o
 * que as regras de diagnóstico já concluíram; não cria limiar novo e nunca trata falta de dado
 * como saúde.
 */

export { plainFinding };

export type Level = 'problem' | 'attention' | 'unknown' | 'ok';
export const LEVEL_ORDER: Record<Level, number> = { problem: 0, attention: 1, unknown: 2, ok: 3 };

export interface FindingsList {
  items: FindingSummary[];
  total: number;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** Silenciado pelo usuário não pede atenção; reconhecido ainda é problema. */
const isActive = (f: FindingSummary) => f.status !== 'SUPPRESSED' && f.status !== 'RESOLVED';
const isIssue = (f: FindingSummary) =>
  f.severity === 'CRITICAL' || f.severity === 'HIGH' || f.severity === 'MEDIUM';

/** Problema do servidor é dele e de todos os bancos; os outros são de um banco (T-148). */
export const whereOf = (f: Pick<FindingSummary, 'server' | 'instanceName'>): string =>
  f.server ? `Servidor ${f.server.name}` : f.instanceName;

export interface BankState {
  level: Level;
  label: string;
}

/** Lista de achados ausente ou cortada pela paginação: usa as contagens da API. */
export function bankState(row: GlobalDashboardInstance, findings: FindingsList | null): BankState {
  if (row.health === 'down') return { level: 'problem', label: 'Fora do ar' };
  const complete = findings !== null && findings.total <= findings.items.length;
  const own = complete
    ? findings.items.filter((f) => f.instanceId === row.instance.id && !f.server && isActive(f))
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
  /** Efeito que deve passar junto com este problema. */
  also: string | null;
  since: string | null;
  /** "Em manutenção até…", quando o alerta está esperando (T-158). */
  maintenance?: string | null;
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

/** A DB-006 lista as classes de espera da maior para a menor. */
const WAITS_ON_LOCK = /principais classes de espera: lock \(/;

const DAY_MS = 24 * 60 * 60_000;

/** O que dizer do backup quando está tudo certo: só conta como verificado o que o agente leu. */
function backupNote(banks: OrgSummary['banks'], agents: AgentSummary[] | null): string {
  const checked = new Set(
    (agents ?? []).flatMap((a) =>
      (a.heartbeat?.collectors ?? [])
        .filter((c) => c.id.endsWith('.backups') && c.state === 'ok')
        .map((c) => c.instanceRef),
    ),
  );
  const without = banks.filter((b) => !checked.has(b.row.instance.id)).length;
  if (without === 0) return 'O backup também está em dia nos bancos verificados.';
  return without === banks.length
    ? 'O backup ainda não é verificado aqui.'
    : `O backup ainda não é verificado em ${plural(without, 'banco', 'bancos')}.`;
}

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
  // Uma causa, um problema (T-151): a espera por bloqueio entra no bloqueio que a provoca.
  const effects = new Map<string, FindingSummary>();
  for (const f of active) {
    if (f.ruleId !== 'DB-006' || !WAITS_ON_LOCK.test(f.summary)) continue;
    const cause = active.find(
      (c) => c.ruleId === 'DB-002' && c.instanceId === f.instanceId && isIssue(c),
    );
    if (cause) effects.set(cause.id, f);
  }
  const merged = new Set([...effects.values()].map((f) => f.id));
  const shown = active.filter((f) => isIssue(f) && !merged.has(f.id));
  const items: AttentionItem[] = groupFindings(shown).map(({ first: f, ...g }) => ({
    key: g.key,
    level: f.severity === 'MEDIUM' ? 'attention' : 'problem',
    title: g.title,
    meaning: g.names ? `${plainFinding(f).meaning} São eles: ${g.names}.` : plainFinding(f).meaning,
    where: whereOf(f),
    technical: `${f.ruleId} · ${f.title}`,
    also: effects.has(f.id) ? plainFinding(effects.get(f.id)!).title : null,
    since: f.firstSeenAt,
    maintenance: maintenanceText(f, now),
    href: g.href,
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
        ? PLAIN_FINDINGS['DB-001']!
        : {
            title: 'Não estamos recebendo dados',
            meaning: 'Sem dados não dá para saber se este banco está bem. Confira o agente.',
          }),
      where: name,
      technical: null,
      also: null,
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
      also: null,
      since: a.lastHeartbeatAt,
      href: '/servidores',
    });
  }
  items.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);

  const at = (level: Level) => banks.filter((b) => b.state.level === level).length;
  const offline = connected?.filter((a) => a.status === 'offline').length ?? 0;
  const serversWith = (level: AttentionItem['level']) =>
    new Set(
      active
        .filter(
          (f) => f.server && isIssue(f) && (f.severity === 'MEDIUM') === (level === 'attention'),
        )
        .map((f) => f.server!.agentId),
    ).size;
  const serverProblem = serversWith('problem');
  const serverAttention = serversWith('attention');
  const [problem, attention, unknown] = [at('problem'), at('attention'), at('unknown')];
  let level: Level = 'ok';
  let headline =
    banks.length === 1
      ? 'Tudo certo com o seu banco'
      : `Tudo certo com os seus ${banks.length} bancos`;
  let detail = `Nenhum problema aberto no que estamos acompanhando. ${backupNote(banks, agents)}`;
  if (problem > 0) {
    level = 'problem';
    headline = plural(problem, 'banco precisa de você agora', 'bancos precisam de você agora');
    detail = 'Comece pelo primeiro item da lista: é o mais grave.';
  } else if (serverProblem > 0) {
    level = 'problem';
    headline = plural(
      serverProblem,
      'servidor precisa de você agora',
      'servidores precisam de você agora',
    );
    detail = 'O problema é da máquina e pode afetar todos os bancos dela.';
  } else if (attention > 0) {
    level = 'attention';
    headline = plural(attention, 'banco merece atenção', 'bancos merecem atenção');
    detail = 'Nada crítico, mas vale olhar antes que vire problema.';
  } else if (serverAttention > 0) {
    level = 'attention';
    headline = plural(serverAttention, 'servidor merece atenção', 'servidores merecem atenção');
    detail = 'Nada crítico, mas vale olhar antes que afete os bancos dele.';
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
