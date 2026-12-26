import type { BlockingResponse, FindingDetail, FindingEvidence } from '@advisor/contracts';
import { snapshotOf } from './blocking';
import { formatBytes, waitClassLabel } from './dashboard';
import { formatEvidenceValue } from './findings';
import { readableText, readableValue } from './finding-text';

/**
 * "O que fazer" de cada problema (T-147): até 3 passos, na ordem, escritos a partir da evidência
 * gravada. É regra fixa, sem IA. Quando a evidência não sustenta um passo específico, devolve null e
 * a tela mostra a orientação geral da regra; nada é suposto. Nenhum passo encerra sessão nem altera
 * o banco sozinho.
 */
export function nextSteps(
  finding: FindingDetail,
  blocking: BlockingResponse | null = null,
): string[] | null {
  return STEPS[finding.ruleId]?.(finding, blocking) ?? null;
}

type Values = NonNullable<FindingEvidence['values']>;
type Steps = (f: FindingDetail, blocking: BlockingResponse | null) => string[] | null;

/** Evidência mais nova que tem todos os valores pedidos (a resolução não conta). */
function evidenceWith(
  f: FindingDetail,
  ...keys: string[]
): (FindingEvidence & { values: Values }) | null {
  const found = f.evidence.findLast(
    (e) => e.role !== 'resolved' && e.values && keys.every((k) => Object.hasOwn(e.values!, k)),
  );
  return found ? (found as FindingEvidence & { values: Values }) : null;
}
const num = (v: Values[string] | undefined): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const at = (v: Values[string] | undefined): string | null =>
  typeof v === 'string' ? readableText(v) : null;

const ENGINE_SERVICE: Record<FindingDetail['engine'], string> = {
  sqlserver: 'SQL Server',
  postgresql: 'PostgreSQL',
  oracle: 'Oracle',
};

/** Passo por tipo de espera dominante. Classe fora da lista fica com a orientação geral. */
const WAIT_STEP: Record<string, string> = {
  lock: 'Veja quais operações estão travando outras: transação aberta sem concluir é a causa mais comum.',
  buffer_io:
    'Olhe as consultas mais lentas no painel do banco: leitura de tabela inteira ou falta de índice faz o banco ir ao disco à toa.',
  tran_log_io:
    'Veja o disco onde fica o log de transações: ele está demorando para gravar. Muitas gravações pequenas, uma por vez, pioram essa fila.',
  cpu: 'Olhe as consultas mais lentas no painel do banco: poucas consultas caras costumam ocupar o processador.',
  worker_thread:
    'Veja se há bloqueio ou muitas consultas ao mesmo tempo: o banco ficou sem trabalhadores livres.',
  network_io:
    'Confira a aplicação antes do banco: em geral é ela que demora a receber o resultado, por buscar linhas demais de uma vez.',
  memory:
    'Procure consultas que ordenam ou agrupam muitas linhas: elas esperam por memória para rodar.',
};

const STEPS: Record<string, Steps> = {
  'DB-001': (f) => {
    const name = ENGINE_SERVICE[f.engine];
    if (f.subject === 'flapping') {
      const n = num(evidenceWith(f, 'transitions')?.values.transitions);
      if (n === null) return null;
      return [
        `O banco caiu e voltou: foram ${n} mudanças de estado. Veja se o serviço do ${name} está reiniciando sozinho ou se é a rede entre o agente e o banco que falha.`,
        'Compare os horários das oscilações, nos detalhes técnicos, com o log de erros do banco.',
        'Se o serviço está reiniciando, confira a memória e o espaço em disco do servidor.',
      ];
    }
    const from = at(evidenceWith(f, 'from', 'downMs')?.values.from);
    if (!from) return null;
    return [
      `No servidor do banco, veja se o serviço do ${name} está em execução. Se estiver parado, inicie-o.`,
      'Se ele está em execução, confira se o servidor do agente alcança o banco: rede, firewall e porta.',
      `Procure a causa no log de erros do banco, a partir de ${from}.`,
    ];
  },

  'DB-002': (f, blocking) => {
    const session = snapshotOf(f, blocking?.snapshot ?? null)?.sessions[0];
    if (!session) return null;
    const who = session.sessionId === null ? 'a transação' : `a sessão ${session.sessionId}`;
    const first =
      session.sessionId === null
        ? 'Procure quem deixou a transação aberta: ela segura as outras mesmo sem ninguém conectado.'
        : `Procure quem usa ${who}, mostrada acima: é ela que segura as outras.`;
    const second =
      session.idleInTransaction === true
        ? 'Peça para concluir ou desfazer a transação: ela está aberta, mas parada, sem executar nada.'
        : session.idleInTransaction === false
          ? 'Pergunte se o comando em execução pode terminar ou deve ser cancelado por quem o iniciou.'
          : 'Peça para concluir ou desfazer o que ela começou.';
    return [
      first,
      second,
      `Só encerre ${who} com o acordo do responsável: o que ela fez e ainda não confirmou será desfeito.`,
    ];
  },

  'DB-003': (f) => {
    const count = num(evidenceWith(f, 'count', 'intervals')?.values.count);
    if (count === null) return null;
    const where: Record<FindingDetail['engine'], string> = {
      sqlserver: 'na sessão system_health do Extended Events',
      postgresql: 'no log do servidor do PostgreSQL',
      oracle: 'no alert log do Oracle e no arquivo de trace que ele indica',
    };
    return [
      `Veja quais operações se travaram: ${count === 1 ? 'o registro do conflito está' : `os registros dos ${formatEvidenceValue(count)} conflitos estão`} ${where[f.engine]}.`,
      'Peça a quem cuida da aplicação para acessar as tabelas sempre na mesma ordem nessas operações.',
      'Enquanto isso, a aplicação pode repetir a operação cancelada: ela costuma funcionar na segunda tentativa.',
    ];
  },

  'DB-004': (f) => {
    const usage = evidenceWith(f, 'peakRatio', 'peakAt');
    const limit = num(evidenceWith(f, 'limitAtPeak')?.values.limitAtPeak);
    const ratio = num(usage?.values.peakRatio);
    const when = at(usage?.values.peakAt);
    if (limit === null || ratio === null || !when) return null;
    return [
      `Descubra quem abriu as conexões: em ${when} havia ${formatEvidenceValue(Math.round(ratio * limit))} de ${formatEvidenceValue(limit)} em uso.`,
      'Se muitas estão ociosas, a aplicação não está devolvendo as conexões. Corrija isso ou reduza o tamanho do pool dela.',
      'Só aumente o limite depois disso, e se a memória do servidor comportar.',
    ];
  },

  'DB-005': (f) => {
    const v = evidenceWith(f, 'growthBytes', 'bytesPerDay')?.values;
    const perDay = num(v?.bytesPerDay);
    if (perDay === null || perDay <= 0) return null;
    return [
      `Confira o espaço livre no disco: nesse ritmo, ${f.subject} cresce ${formatBytes(perDay)} por dia.`,
      'Veja o que cresceu: tabelas, índices ou log de transações.',
      'Confira se houve carga em lote ou se uma rotina de limpeza ou de backup do log parou.',
    ];
  },

  'DB-006': (f) => {
    const e = f.evidence.findLast(
      (x) =>
        x.role !== 'resolved' &&
        x.metric === 'db_wait_duration_ms' &&
        x.values &&
        !Object.hasOwn(x.values, 'average'),
    );
    const ranked = Object.entries(e?.values ?? {})
      .flatMap(([k, v]) => (typeof v === 'number' && v > 0 ? [[k, v] as const] : []))
      .sort((a, b) => b[1] - a[1]);
    const top = ranked[0];
    const step = top && Object.hasOwn(WAIT_STEP, top[0]) ? WAIT_STEP[top[0]] : undefined;
    if (!top || !step) return null;
    const total = ranked.reduce((a, [, v]) => a + v, 0);
    return [
      step,
      `Não disperse: ${Math.round((top[1] / total) * 100)}% da espera é de um tipo só, "${waitClassLabel(top[0])}".`,
      'Compare com um período normal no painel do banco antes de mudar qualquer configuração.',
    ];
  },

  'DB-007': (f) => {
    const d = evidenceWith(f, 'baselineMs', 'recentMs')?.values;
    const [before, now] = [num(d?.baselineMs), num(d?.recentMs)];
    if (before === null || now === null) return null;
    const r = evidenceWith(f, 'logicalReadsBaseline', 'logicalReadsRecent')?.values;
    const min = f.params.minSlowdownRatio?.value ?? null;
    const grew = (a: Values[string] | undefined, b: Values[string] | undefined): boolean | null => {
      const [x, y] = [num(a), num(b)];
      return x === null || y === null || x <= 0 || min === null ? null : y / x >= min;
    };
    const reads = grew(r?.logicalReadsBaseline, r?.logicalReadsRecent);
    const cpu = grew(r?.cpuMsBaseline, r?.cpuMsRecent);
    const why =
      reads === true
        ? 'Compare o plano de execução atual com o anterior: a consulta passou a ler muito mais dados, sinal de que mudou de caminho.'
        : cpu === true
          ? 'Compare o plano de execução atual com o anterior: a consulta passou a usar muito mais processador.'
          : reads === false && cpu === false
            ? 'Procure espera, e não a consulta em si: ela lê o mesmo e usa o mesmo processador de antes. Bloqueio e disco lento são os suspeitos.'
            : 'Compare o plano de execução atual com o anterior.';
    return [
      `Ache a consulta pelo identificador, nos detalhes técnicos: foi de ${readableValue('baselineMs', before)} para ${readableValue('recentMs', now)} por execução.`,
      why,
      'Veja o que mudou perto do início: índice removido, carga de dados ou versão nova da aplicação.',
    ];
  },

  'DB-009': (f) => {
    const worst = Object.entries(
      f.evidence.findLast(
        (e) => e.role !== 'resolved' && e.metric === 'db_table_stats_modified_rows' && e.values,
      )?.values ?? {},
    )
      .flatMap(([k, v]) => (typeof v === 'number' ? [[k, v] as const] : []))
      .sort((a, b) => b[1] - a[1])[0];
    if (!worst) return null;
    return [
      `Atualize as estatísticas com ANALYZE, começando por ${worst[0]}: ${formatEvidenceValue(worst[1] * 100)}% das linhas mudaram.`,
      'Confira se o autovacuum está ligado: ele deveria fazer isso sozinho.',
      'Se a tabela é grande ou muda muito, ajuste o autovacuum_analyze_scale_factor só dela.',
    ];
  },
};
