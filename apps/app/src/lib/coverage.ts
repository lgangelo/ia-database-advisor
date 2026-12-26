import {
  type AgentSummary,
  COLLECTOR_CYCLES,
  collectorIntervalMs,
  type DatabaseInstance,
  type InstanceDashboard,
  metricSource,
  type MetricName,
} from '@advisor/contracts';
import { ENGINE_LABELS } from '@/lib/dashboard';

export type CollectorState = NonNullable<AgentSummary['heartbeat']>['collectors'][number];

/** Estado dos coletores deste banco no último heartbeat; null = o agente ainda não relatou. */
export function collectorStates(
  agents: readonly AgentSummary[],
  instance: Pick<DatabaseInstance, 'id' | 'agentId'>,
): CollectorState[] | null {
  const hb = agents.find((a) => a.id === instance.agentId)?.heartbeat;
  return hb ? hb.collectors.filter((c) => c.instanceRef === instance.id) : null;
}

export interface MissingGroup {
  reason: string;
  metrics: MetricName[];
}

const PGSS_IMPACT =
  'É opcional. Se ela ainda não estiver carregada no servidor, carregar exige reiniciar o banco, o que derruba as conexões: combine antes com quem cuida dele.';

/**
 * Por que cada métrica prevista não chegou, agrupada por motivo. O motivo vem do relato do agente
 * (heartbeat); sem relato, a tela diz que não sabe. Nenhum texto manda instalar extensão ou
 * reiniciar o banco sem dizer o impacto.
 */
export function missingReasons(
  d: Pick<InstanceDashboard, 'instance' | 'coverage'>,
  states: readonly CollectorState[] | null,
): MissingGroup[] {
  const groups = new Map<string, MetricName[]>();
  for (const m of d.coverage.missing) {
    const reason = reasonFor(m, d.instance, states);
    groups.set(reason, [...(groups.get(reason) ?? []), m]);
  }
  return [...groups].map(([reason, metrics]) => ({ reason, metrics }));
}

/** Motivo de uma métrica não ter chegado; null quando chegou. */
export function missingReason(
  d: Pick<InstanceDashboard, 'instance' | 'coverage'>,
  states: readonly CollectorState[] | null,
  metric: MetricName,
): string | null {
  return d.coverage.missing.includes(metric) ? reasonFor(metric, d.instance, states) : null;
}

/** O agente sabe coletar esta métrica nesta engine? Se não, a tela nem mostra o gráfico. */
export const isCollected = (engine: DatabaseInstance['engine'], metric: MetricName) =>
  Boolean(metricSource(engine, metric));

/** Coletores que agentes já instalados não têm (T-171). */
const NEW_IN_AGENT: ReadonlySet<string> = new Set([
  'oracle.rman',
  'oracle.standby',
  'oracle.routines',
]);

function reasonFor(
  metric: MetricName,
  instance: InstanceDashboard['instance'],
  states: readonly CollectorState[] | null,
): string {
  const collector = metricSource(instance.engine, metric);
  if (metric !== 'db_collector_up' && !collector) {
    return `O agente não coleta no ${ENGINE_LABELS[instance.engine]}.`;
  }
  const s = states?.find((c) => c.id === collector);
  // Uma permissão pedida ou um comando já termina com pontuação.
  const sentence = (m: string) => (/[.;…]$/.test(m) ? m : `${m}.`);
  if (!s && states?.length && NEW_IN_AGENT.has(collector ?? '')) {
    return 'O agente instalado é de uma versão que ainda não lê isto. Atualize o agente.';
  }
  if (!collector || !s) return 'O agente ainda não informou o motivo.';
  const message = s.lastError?.message;
  switch (s.state) {
    case 'disabled':
      if (collector === 'postgresql.statements' || collector === 'postgresql.query_stats') {
        // Sem erro, o agente só desliga estes dois quando a extensão não existe no banco.
        if (!s.lastError) {
          return `A extensão pg_stat_statements não está instalada no banco da conexão (o agente não instala nada). ${PGSS_IMPACT}`;
        }
        if (message?.includes('shared_preload_libraries')) {
          return `A extensão pg_stat_statements está instalada, mas não carregada. ${PGSS_IMPACT}`;
        }
      }
      return message ? sentence(`Coleta desligada: ${message}`) : 'Coleta desligada no agente.';
    case 'error':
      return s.lastError?.code === 'PERMISSION_DENIED'
        ? 'Falta permissão ao login do agente; os passos estão em Servidores e agentes.'
        : sentence(`A última coleta falhou${message ? `: ${message}` : ''}`);
    case 'starting': {
      const slow = COLLECTOR_CYCLES[collector] === 'slow';
      const min = Math.round(collectorIntervalMs(collector, 60).intervalMs / 60_000);
      return slow
        ? `Aguardando a primeira coleta; esta roda a cada ${min} minutos ou mais.`
        : 'Aguardando a primeira coleta.';
    }
    default:
      if (metric === 'db_table_stats_age_ms') {
        return 'O coletor funcionou, mas nenhuma tabela medida teve as estatísticas atualizadas desde o último reset.';
      }
      if (metric === 'db_query_duration_ms' || metric.startsWith('db_statement_')) {
        return 'O coletor funcionou, mas não houve valor: precisa de duas coletas seguidas e de consultas executadas entre elas.';
      }
      return 'O coletor funcionou, mas não enviou valor neste intervalo (por exemplo, não havia o que medir).';
  }
}
