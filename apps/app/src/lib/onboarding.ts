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
    hint: 'Pré-cadastro do servidor onde o agente vai rodar; gera o comando de instalação.',
  },
  agent_installed: {
    title: 'Instalar o agente',
    hint: 'Rode o comando de instalação no servidor. Registrar não basta: falta a coleta.',
  },
  agent_online: {
    title: 'Agente online',
    hint: 'O agente envia sinal de vida a cada minuto, só por conexão de saída (HTTPS).',
  },
  instance_added: {
    title: 'Cadastrar o banco',
    hint: 'Diga qual banco o agente vai monitorar e escolha a versão para ver as permissões.',
  },
  first_collection: {
    title: 'Primeira coleta válida',
    hint: 'Rode no servidor o comando que a tela do banco mostra e aguarde a primeira coleta.',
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
