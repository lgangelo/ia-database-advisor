import {
  type DatabaseEngine,
  type DatabaseInstance,
  type GlobalDashboardInstance,
  type InstanceHealth,
  type InstanceLiveStatus,
  type OnboardingResponse,
  type OnboardingStepKey,
  type SeverityCounts,
  SUPPORTED_ENGINES,
  supportedEngine,
} from '@advisor/contracts';
import { SEVERITY_LABELS, SEVERITY_ORDER } from '@/lib/findings';

/**
 * Onboarding (E08-01, E08-02, E08-04, E08-05) e painel global (E10-04): textos e regras de tela.
 * O estado vem pronto da API, derivado do que existe; aqui nada é marcado à mão.
 */

export const STEP_TEXT: Record<OnboardingStepKey, { title: string; hint: string }> = {
  organization: { title: 'Organização criada', hint: 'O espaço da sua empresa está pronto.' },
  server_registered: {
    title: 'Cadastrar o servidor',
    hint: 'Dê um nome ao servidor e receba o comando de instalação.',
  },
  agent_installed: {
    title: 'Instalar o agente',
    hint: 'Rode o comando no servidor, ou envie para quem cuida dele.',
  },
  agent_online: {
    title: 'Agente conectado',
    hint: 'O agente se apresenta sozinho, só por conexão de saída (HTTPS).',
  },
  instance_added: {
    title: 'Cadastrar o banco',
    hint: 'Diga qual banco o agente vai acompanhar.',
  },
  first_collection: {
    title: 'Receber os primeiros dados',
    hint: 'Dê ao agente acesso de leitura ao banco e aguarde a primeira coleta.',
  },
};

/** "3 de 6 passos" para a barra de progresso. */
export function progressOf(o: OnboardingResponse): { done: number; total: number } {
  return { done: o.steps.filter((s) => s.done).length, total: o.steps.length };
}

/** Estado visual de cada passo: feito, o atual (onde retoma) ou ainda por vir. */
export function stepState(
  o: OnboardingResponse,
  key: OnboardingStepKey,
): 'done' | 'current' | 'pending' {
  const s = o.steps.find((x) => x.key === key);
  if (s?.done) return 'done';
  return o.current === key ? 'current' : 'pending';
}

/** Engines que o formulário oferece: sem coletor aparece desabilitada; coletor em prévia, marcado. */
export const ENGINE_OPTIONS = SUPPORTED_ENGINES.map((e) => ({
  engine: e.engine,
  label: !e.collectorAvailable
    ? `${e.label} (coletor ainda não disponível)`
    : e.preview
      ? `${e.label} (prévia)`
      : e.label,
  disabled: !e.collectorAvailable,
}));

/** Versão escolhida por banco, lembrada no navegador para retomar a tela (E08-05). */
export function versionKey(instanceId: string): string {
  return `adv:versao-banco:${instanceId}`;
}

export function pickVersion(engine: DatabaseEngine, stored: string | null): string {
  const e = supportedEngine(engine);
  return e.versions.some((v) => v.version === stored) ? stored! : e.defaultVersion;
}

/** Texto da conexão no status ao vivo (E08-04). */
export function connectionText(s: InstanceLiveStatus): string {
  if (s.connection.state === 'failed') {
    return `Falha: ${s.connection.error?.message ?? s.connection.error?.code ?? 'erro do agente'}`;
  }
  if (s.connection.state === 'ok') return 'Conectado';
  if (s.agentStatus === 'pending_install') return 'Agente ainda não instalado';
  if (s.agentStatus === 'revoked') return 'Agente revogado';
  return 'Sem relato do agente ainda (rode no servidor o comando de conexão do banco)';
}

export const HEALTH_LABELS: Record<InstanceHealth, string> = {
  up: 'No ar',
  down: 'Fora do ar',
  no_data: 'Sem dado',
  unknown: 'Métricas indisponíveis',
};

/** Linhas do top N de achados por severidade (só as que têm achado, na ordem de gravidade). */
export function severityRows(by: SeverityCounts): { label: string; value: number }[] {
  return SEVERITY_ORDER.filter((s) => by[s] > 0).map((s) => ({
    label: SEVERITY_LABELS[s],
    value: by[s],
  }));
}

/** Top 5 bancos por uso de conexões; banco sem limite (0) ou sem dado não entra. */
export function capacityRows(
  rows: readonly GlobalDashboardInstance[],
): { label: string; value: number }[] {
  return rows
    .filter((r) => r.stats.connectionUsage.current !== null)
    .map((r) => ({ label: r.instance.name, value: r.stats.connectionUsage.current! }))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label))
    .slice(0, 5);
}

export const ENVIRONMENT_LABELS: Record<DatabaseInstance['environment'], string> = {
  production: 'Produção',
  staging: 'Homologação',
  development: 'Desenvolvimento',
  other: 'Outro',
};

/** O que falta para um banco que nunca mandou dado. */
export interface BankLink {
  step: 'install' | 'agent' | 'connect';
  title: string;
  text: string;
}

/** null: o banco já mandou dados algum dia, então a falta de agora é outra coisa. */
export function bankLink(live: OnboardingResponse['instances'][number]): BankLink | null {
  if (live.firstCollectionAt) return null;
  if (live.agentStatus === 'pending_install') {
    return {
      step: 'install',
      title: 'Falta instalar o agente',
      text: `O servidor ${live.agentName} está cadastrado, mas o agente ainda não foi instalado nele. É ele que lê o banco.`,
    };
  }
  if (live.agentStatus !== 'online') {
    return {
      step: 'agent',
      title: 'O agente está sem sinal',
      text: `O agente do servidor ${live.agentName} não está respondendo, então este banco ainda não mandou dados.`,
    };
  }
  if (live.connection.state === 'failed') {
    return {
      step: 'connect',
      title: 'O agente não conseguiu entrar no banco',
      text: 'O agente está no ar, mas o banco recusou a conexão. Confira os passos abaixo no servidor do agente.',
    };
  }
  if (live.connection.state === 'ok') {
    return {
      step: 'agent',
      title: 'Os primeiros dados estão chegando',
      text: 'O agente já entrou no banco. Os dados aparecem aqui em 1 a 2 minutos.',
    };
  }
  return {
    step: 'connect',
    title: 'Falta ligar o agente a este banco',
    text: 'O agente está no ar, mas ainda não tem acesso de leitura ao banco. Siga os passos abaixo no servidor do agente. Os dados aparecem aqui em 1 a 2 minutos.',
  };
}
