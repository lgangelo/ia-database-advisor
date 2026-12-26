import type { FindingDetail, FindingSummary } from '@advisor/contracts';
import { formatBytes, formatDurationMs } from './dashboard';
import { formatEvidenceValue } from './findings';

/**
 * Deixa legível o que as regras gravam para máquina: horário ISO em UTC, "sessão(ões)" e nomes
 * internos (`minDurationMs`). Só muda a apresentação; o texto e a evidência gravados não mudam.
 */

type FormatDate = (iso: string) => string;

const ISO = /\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
const localDate: FormatDate = (iso) =>
  new Date(iso).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

/** "4 sessão(ões)" → "4 sessões"; "1 coleta(s)" → "1 coleta". Sem número antes, plural. */
function plurals(text: string): string {
  let one = false;
  return text.replace(
    /(\d[\d.,]*)(?![\p{L}\d])|(\p{L}+)\((s|es|ns|is|ões)\)/gu,
    (all, number: string | undefined, word: string | undefined, suffix: string) => {
      if (number !== undefined) {
        one = /^1(,0+)?[.,]?$/.test(number);
        return all;
      }
      if (one) return word!;
      if (suffix === 'ões') return word!.replace(/ão$/, 'ões');
      if (suffix === 'ns') return word!.replace(/m$/, 'ns');
      if (suffix === 'is') return word!.replace(/l$/, 'is');
      return word! + suffix;
    },
  );
}

export function readableText(text: string, date: FormatDate = localDate): string {
  return plurals(text).replace(ISO, (iso) => date(iso));
}

/** Nomes dos valores de evidência e dos parâmetros das regras. */
const LABELS: Record<string, string> = {
  from: 'Início',
  to: 'Fim',
  peak: 'Pico',
  peakAt: 'Horário do pico',
  peakRatio: 'Pico de uso',
  peakPerMinute: 'Pico por minuto',
  average: 'Média',
  ongoing: 'Continuava na última coleta',
  durationMs: 'Duração',
  downMs: 'Tempo fora do ar',
  recoveredAt: 'Voltou em',
  samples: 'Coletas',
  transitions: 'Oscilações',
  transitionsAt: 'Horários das oscilações',
  reason: 'Motivo',
  criticalMs: 'Tempo em nível crítico',
  highByDuration: 'Alto pela duração',
  highBySessions: 'Alto pela quantidade de sessões',
  sustainedHighSamples: 'Coletas seguidas em nível alto',
  sizeFromBytes: 'Tamanho no início',
  sizeToBytes: 'Tamanho no fim',
  growthBytes: 'Crescimento',
  growthRatio: 'Crescimento relativo',
  bytesPerDay: 'Crescimento por dia',
  effectiveMinGrowthBytes: 'Crescimento mínimo aplicado',
  effectiveMinWaitingTasks: 'Tarefas esperando: mínimo aplicado',
  effectiveHighWaitingTasks: 'Tarefas esperando: limite aplicado para alto',
  fixedThreshold: 'Limite fixo',
  effectiveThreshold: 'Limite aplicado',
  baselineAvailable: 'Tem histórico para comparar',
  baselineMs: 'Tempo habitual',
  windowMedianMs: 'Tempo mediano no período',
  recentMs: 'Tempo recente',
  recentFrom: 'Recente a partir de',
  ratio: 'Quantas vezes mais',
  baselineSamples: 'Coletas usadas na comparação',
  logicalReadsBaseline: 'Leituras habituais',
  logicalReadsRecent: 'Leituras recentes',
  cpuMsBaseline: 'CPU habitual',
  cpuMsRecent: 'CPU recente',
  executionsLast: 'Execuções na última coleta',
  lastSampleAt: 'Última coleta',
  lastSeenAt: 'Último dado recebido',
  silenceMs: 'Tempo sem dados',
  silenceCoversWholeWindow: 'Sem dados em todo o período',
  expectedSince: 'Esperado desde',
  agentBacklogFrom: 'Dados atrasados no agente desde',
  cycle: 'Ciclo de coleta',
  limitMs: 'Tempo sem dados tolerado',
  failures: 'Falhas seguidas',
  failingMs: 'Tempo em falha',
  last: 'Último valor',
  lastAt: 'Horário do último valor',
  sustained: 'Mantido por várias coletas',
  heldByHysteresis: 'Aberto até cair abaixo do limite de resolução',
  intervalMs: 'Intervalo entre coletas',
  windowMs: 'Período analisado',
  maxGapMs: 'Maior intervalo sem coleta aceito',
  minDurationMs: 'Duração mínima',
  minDownMs: 'Tempo mínimo fora do ar',
  minDownSamples: 'Falhas seguidas mínimas',
  flapWindowMs: 'Período para contar oscilações',
  flapMinTransitions: 'Oscilações mínimas',
  minBlockedSessions: 'Sessões bloqueadas: mínimo',
  highBlockedSessions: 'Sessões bloqueadas: alto',
  highMinSamples: 'Coletas seguidas para alto',
  highDurationMs: 'Duração para alto',
  minIntervalsWithDeadlock: 'Coletas com conflito (deadlock): mínimo',
  highPerMinute: 'Conflitos (deadlocks) por minuto: alto',
  saturationRatio: 'Uso considerado saturado',
  criticalRatio: 'Uso crítico',
  criticalMinDurationMs: 'Duração mínima em uso crítico',
  resolveBelowRatio: 'Resolve com uso abaixo de',
  minCoverageMs: 'Histórico mínimo para medir',
  minGrowthBytes: 'Crescimento mínimo',
  minGrowthRatio: 'Crescimento relativo mínimo',
  highGrowthRatio: 'Crescimento relativo: alto',
  baselineFactor: 'Vezes acima do habitual',
  maxBaselineRaise: 'Aumento máximo do limite pelo histórico (vezes)',
  baselineQuantile: 'Nível habitual (quantil)',
  minBaselineSamples: 'Coletas mínimas do histórico',
  minHistorySamples: 'Coletas mínimas por período do histórico',
  minWaitingTasks: 'Tarefas esperando: mínimo',
  highWaitingTasks: 'Tarefas esperando: alto',
  recentSamples: 'Coletas recentes comparadas',
  minSlowdownRatio: 'Lentidão mínima (vezes)',
  highSlowdownRatio: 'Lentidão para alto (vezes)',
  minDeltaMs: 'Piora mínima por execução',
  minExecutions: 'Execuções mínimas',
  maxRecentAgeMs: 'Idade máxima da última coleta',
  minSeqScans: 'Leituras completas da tabela: mínimo',
  minRowsPerScan: 'Linhas por leitura: mínimo',
  minSeqShare: 'Parcela de leituras completas: mínimo',
  minMissingIndexUses: 'Usos possíveis do índice: mínimo',
  minImpactRatio: 'Ganho estimado mínimo',
  highImpactRatio: 'Ganho estimado: alto',
  minModifiedRatio: 'Linhas modificadas: mínimo',
  minModifiedRows: 'Quantidade mínima de linhas modificadas',
  highModifiedRatio: 'Linhas modificadas: alto',
  minPersistMs: 'Tempo mínimo nessa situação',
  failureWindowMs: 'Período analisado para falhas',
  missedIntervals: 'Coletas perdidas toleradas',
  minSilenceMs: 'Tempo mínimo sem dados',
  minConsecutiveFailures: 'Falhas seguidas mínimas',
  minFailureMs: 'Tempo mínimo em falha',
  backupRecorded: 'Tem backup no histórico',
  lastBackupAt: 'Último backup',
  logAgeMs: 'Tempo desde o backup do log',
  expectedEveryMs: 'Intervalo esperado entre execuções',
  lastRunOk: 'Última execução deu certo',
  slackMs: 'Atraso tolerado',
  highAgeMs: 'Sem backup completo: alto',
  maxLossMs: 'Sem backup de nenhum tipo: máximo',
  maxLogAgeMs: 'Sem backup do log: máximo',
  minUsedRatio: 'Uso mínimo',
  highUsedRatio: 'Uso alto',
  minSamples: 'Coletas seguidas mínimas',
  highIfFullWithinMs: 'Alto se encher em menos de',
  mediumIfFullWithinMs: 'Médio se encher em menos de',
  freeBytes: 'Espaço livre',
  sizeBytes: 'Tamanho do disco',
  freeRatio: 'Parte livre',
  fullInMs: 'Enche em cerca de',
  usualLowBytes: 'Menor espaço livre dos dias anteriores',
  limitUsedRatio: 'Ocupação: limite neste disco',
  limitHighUsedRatio: 'Ocupação: alto neste disco',
  lowFreeRatio: 'Parte livre: mínimo',
  lowFreeBytes: 'Espaço livre: mínimo',
  highFreeRatio: 'Parte livre: alto abaixo de',
  highFreeBytes: 'Espaço livre: alto abaixo de',
  criticalFreeRatio: 'Parte livre: crítico abaixo de',
  criticalFreeBytes: 'Espaço livre: crítico abaixo de',
  forecastMaxFreeRatio: 'Previsão só com parte livre abaixo de',
  forecastNoHistoryFreeRatio: 'Previsão sem histórico: parte livre abaixo de',
  forecastSpanMs: 'Período usado na previsão',
  belowUsualRatio: 'Parte do menor espaço livre habitual',
  resolveMargin: 'Folga para resolver (vezes)',
  memoryUsed: 'Memória em uso',
  swapUsed: 'Memória em disco (swap) em uso',
  cpuUsed: 'CPU em uso',
  loadPerCpuNow: 'Tarefas por CPU',
  limitRatio: 'Limite de uso',
  memoryUsedRatio: 'Memória em uso: limite',
  swapUsedRatio: 'Memória em disco (swap) em uso: limite',
  cpuUsedRatio: 'CPU em uso: limite',
  loadPerCpu: 'Tarefas por CPU: limite',
  state: 'Situação do banco',
  lagMs: 'Defasagem',
  appliedUntil: 'Dados aplicados até',
  plannedDelayMs: 'Atraso combinado',
  destinationOk: 'Envio funcionando',
  lagLimitMs: 'Defasagem tolerada',
  highLimitMs: 'Limite para alto',
  cycles: 'Vezes o ritmo observado',
  minLagMs: 'Defasagem mínima para avisar',
  maxLagMs: 'Defasagem máxima tolerada',
  highFactor: 'Vezes o limite para alto',
  logCycles: 'Backup do log: vezes o ritmo observado',
  lastRunAt: 'Última execução',
  failures24h: 'Falhas em 24 h',
  delayMs: 'Atraso',
  lateLimitMs: 'Atraso tolerado para esta rotina',
  lateShare: 'Parte do intervalo que pode atrasar',
  minLateMs: 'Atraso mínimo para avisar',
  maxLateMs: 'Atraso máximo tolerado',
  veryLateMs: 'Atraso grave',
  frequentMs: 'Rotina frequente: intervalo menor que',
  recoveringMs: 'Tempo em recuperação para avisar',
  restoringMs: 'Tempo em restauração para avisar',
};

/** Nome sem tradução (nome de banco, classe de espera, regra nova) aparece como veio. */
export const valueLabel = (key: string): string =>
  Object.hasOwn(LABELS, key) ? LABELS[key]! : key;

/** Proporções de 0 a 1. Outros "Ratio" são multiplicadores ("3 vezes mais lenta"). */
const PERCENT =
  /^(saturation|critical|resolveBelow|peak|growth|minGrowth|highGrowth|minImpact|highImpact|minModified|highModified|minUsed|highUsed|free|limitUsed|limitHighUsed|lowFree|highFree|criticalFree|forecastMaxFree|forecastNoHistoryFree|belowUsual|memoryUsed|swapUsed|cpuUsed|limit)Ratio$|^(minSeq|late)Share$|^(memory|swap|cpu)Used$/;

function duration(ms: number): string {
  if (ms < 60_000 || ms >= 3_600_000) return formatDurationMs(ms);
  const s = Math.round(ms / 1000);
  return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
}

export function readableValue(
  key: string,
  v: number | string | boolean | null,
  date: FormatDate = localDate,
): string {
  if (typeof v === 'string') return readableText(v, date);
  if (typeof v !== 'number' || !Object.hasOwn(LABELS, key)) return formatEvidenceValue(v);
  if (/Ms$|Ms(Baseline|Recent)$/.test(key)) return duration(v);
  if (/Bytes$|^bytesPerDay$/.test(key)) return formatBytes(v);
  if (PERCENT.test(key)) return `${formatEvidenceValue(v * 100)}%`;
  return formatEvidenceValue(v);
}

/**
 * DB-006 com espera dominada por lock é o efeito do bloqueio que a DB-002 mostra. Devolve o
 * achado de bloqueio aberto no mesmo banco, para a tela dizer por onde começar.
 */
export function blockingCause(
  finding: FindingDetail,
  open: readonly FindingSummary[],
): FindingSummary | null {
  if (finding.ruleId !== 'DB-006' || finding.status === 'RESOLVED') return null;
  const byClass = finding.evidence.findLast((e) => typeof e.values?.lock === 'number')?.values;
  if (!byClass) return null;
  const lock = byClass.lock as number;
  const others = Object.entries(byClass).filter(([k]) => k !== 'lock');
  if (lock <= 0 || others.some(([, v]) => typeof v === 'number' && v >= lock)) return null;
  return (
    open.find(
      (f) =>
        f.ruleId === 'DB-002' && f.instanceId === finding.instanceId && f.status !== 'RESOLVED',
    ) ?? null
  );
}
