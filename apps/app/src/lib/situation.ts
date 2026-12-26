import type {
  AgentSummary,
  FindingSummary,
  GlobalDashboard,
  InstanceDashboard,
} from '@advisor/contracts';
import { timeAgo } from './agents';
import { groupFindings } from './finding-group';
import { maintenanceText } from './maintenance';
import { bankState, type BankState, type FindingsList, type Level } from './summary';

/**
 * Situação de um banco ou de um servidor em uma frase, no topo da página dele (T-147). Usa os
 * mesmos níveis da Visão geral e só reorganiza o que as regras já concluíram. Falta de dado nunca
 * vira "tudo certo".
 */
export interface Situation {
  level: Level;
  headline: string;
  detail: string;
  /** Os primeiros problemas, do mais grave ao menos grave. Caminho a partir da organização. */
  problems: { key: string; title: string; note: string; href: string }[];
}

/** Mesma janela da Visão geral: verificação mais antiga que isso não diz como o banco está agora. */
const FRESH_MS = 15 * 60_000;
const SHOWN = 3;

const active = (f: FindingSummary) => f.status !== 'SUPPRESSED' && f.status !== 'RESOLVED';
const grave = (f: FindingSummary) => f.severity === 'CRITICAL' || f.severity === 'HIGH';
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function bankSituation(
  data: Pick<InstanceDashboard, 'availability' | 'generatedAt'>,
  /** null = a lista não carregou. */
  findings: readonly FindingSummary[] | null,
): Situation {
  const now = new Date(data.generatedAt);
  const issues = (findings ?? []).filter((f) => active(f) && (grave(f) || f.severity === 'MEDIUM'));
  const groups = groupFindings(issues);
  const problems = groups.slice(0, SHOWN).map(({ first: f, ...g }) => ({
    key: g.key,
    title: g.title,
    note: `${g.names ? `${g.names} · ` : ''}${f.server ? 'no servidor · ' : ''}detectado ${timeAgo(f.firstSeenAt, now)}${f.status === 'ACKNOWLEDGED' ? ' · em tratamento' : ''}${f.maintenanceUntil ? ` · ${maintenanceText(f, now)!.toLowerCase()}` : ''}`,
    href: g.href,
  }));
  const more =
    groups.length > SHOWN ? ` Mostrando os ${SHOWN} mais graves de ${groups.length}.` : '';
  const { up, lastSampleAt } = data.availability;
  const fresh = lastSampleAt !== null && now.getTime() - Date.parse(lastSampleAt) <= FRESH_MS;

  if (up === null || !fresh) {
    return {
      level: issues.some(grave) ? 'problem' : 'attention',
      headline: 'Não estamos recebendo dados deste banco',
      detail: lastSampleAt
        ? `A última verificação foi ${timeAgo(lastSampleAt, now)}. Sem dados novos, não dá para saber se ele está bem. Confira o agente.${more}`
        : `Sem dados, não dá para saber se ele está bem. Confira o agente.${more}`,
      problems,
    };
  }
  if (!up) {
    return {
      level: 'problem',
      headline: 'Este banco está fora do ar',
      detail: `O agente não consegue conectar. Os sistemas que dependem dele podem ter parado.${more}`,
      problems,
    };
  }
  if (issues.length) {
    const serious = issues.some(grave);
    return {
      level: serious ? 'problem' : 'attention',
      headline: serious ? 'Este banco precisa de você agora' : 'Este banco merece atenção',
      detail: `${plural(issues.length, 'problema aberto', 'problemas abertos')}. Comece pelo primeiro.${more}`,
      problems,
    };
  }
  if (findings === null) {
    return {
      level: 'unknown',
      headline: 'Não dá para confirmar se está tudo bem',
      detail: 'O banco responde, mas a lista de problemas não carregou.',
      problems: [],
    };
  }
  return {
    level: 'ok',
    headline: 'Tudo certo com este banco',
    detail: 'Ele responde e não há problema aberto no que estamos acompanhando.',
    problems: [],
  };
}

export interface ServerBank {
  id: string;
  name: string;
  state: BankState;
}

/** Bancos acompanhados pelo agente deste servidor, do pior para o melhor. */
export function serverBanks(
  agentId: string,
  data: Pick<GlobalDashboard, 'instances'>,
  open: FindingsList | null,
): ServerBank[] {
  const order: Record<Level, number> = { problem: 0, attention: 1, unknown: 2, ok: 3 };
  return data.instances
    .filter((r) => r.instance.agentId === agentId)
    .map((r) => ({ id: r.instance.id, name: r.instance.name, state: bankState(r, open) }))
    .sort(
      (a, b) =>
        order[a.state.level] - order[b.state.level] || a.name.localeCompare(b.name, 'pt-BR'),
    );
}

export function serverSituation(
  agent: Pick<AgentSummary, 'status' | 'lastHeartbeatAt'>,
  /** null = não carregou. */
  banks: readonly ServerBank[] | null,
  /** Problemas da própria máquina (disco, memória, CPU); null = não carregou. */
  own: readonly FindingSummary[] | null,
  now: Date = new Date(),
): Situation {
  const none = { problems: [] };
  if (agent.status === 'revoked') {
    return {
      level: 'unknown',
      headline: 'Este servidor não é mais acompanhado',
      detail: 'O acesso do agente foi revogado.',
      ...none,
    };
  }
  if (agent.status === 'pending_install') {
    return {
      level: 'unknown',
      headline: 'Falta instalar o agente',
      detail: 'O servidor aparece aqui assim que o agente enviar o primeiro sinal.',
      ...none,
    };
  }
  if (agent.status === 'offline') {
    return {
      level: 'attention',
      headline: 'Servidor sem sinal',
      detail: `O último sinal do agente foi ${timeAgo(agent.lastHeartbeatAt, now)}. O servidor e os bancos dele não estão sendo acompanhados.`,
      ...none,
    };
  }
  const issues = (own ?? []).filter((f) => active(f) && (grave(f) || f.severity === 'MEDIUM'));
  if (issues.some(grave)) {
    return {
      level: 'problem',
      headline: 'Este servidor precisa de você agora',
      detail:
        'O problema é na máquina e pode afetar todos os bancos dela. Comece pelo primeiro da lista.',
      ...none,
    };
  }
  const bad = (banks ?? []).filter((b) => b.state.level === 'problem').length;
  const warn = (banks ?? []).filter((b) => b.state.level === 'attention').length;
  if (bad > 0) {
    return {
      level: 'problem',
      headline: `${plural(bad, 'banco precisa', 'bancos precisam')} de você agora`,
      detail: 'O agente está enviando dados. Comece pelo primeiro banco da lista abaixo.',
      ...none,
    };
  }
  if (issues.length > 0) {
    return {
      level: 'attention',
      headline: 'Este servidor merece atenção',
      detail: 'Nada crítico, mas vale olhar antes que afete os bancos daqui.',
      ...none,
    };
  }
  if (warn > 0) {
    return {
      level: 'attention',
      headline: `${plural(warn, 'banco merece', 'bancos merecem')} atenção`,
      detail: 'O agente está enviando dados. Nada crítico nos bancos deste servidor.',
      ...none,
    };
  }
  if (own === null || banks === null || banks.some((b) => b.state.level === 'unknown')) {
    return {
      level: 'unknown',
      headline: 'Não dá para confirmar se está tudo bem',
      detail: 'O agente está enviando dados, mas parte da situação não carregou.',
      ...none,
    };
  }
  return {
    level: 'ok',
    headline: banks.length ? 'Tudo certo com este servidor' : 'Servidor enviando dados',
    detail: banks.length
      ? 'O agente está enviando dados e não há problema aberto na máquina nem nos bancos dela.'
      : 'O agente está no ar. Nenhum banco foi adicionado a este servidor ainda.',
    ...none,
  };
}
