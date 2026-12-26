import type {
  MonthlyBackups,
  MonthlyBank,
  MonthlySummary,
  MonthlySummaryList,
} from '@advisor/contracts';
import { addMonths, MONTH_PATTERN, monthLabel } from '@advisor/contracts/dist/month';
import { formatBytes, formatUptime } from './dashboard';

/** Textos do resumo mensal (T-168). Faltou dado: diz que faltou, nunca "está tudo bem". */

export const shortDay = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** "Dezembro de 2026". */
export function monthTitle(month: string): string {
  const s = monthLabel(month);
  return s.charAt(0).toUpperCase() + s.slice(1);
}
const monthName = (month: string) => monthLabel(month).split(' ')[0]!;

/** Mês do endereço, se existir na lista; senão o último encerrado; sem nenhum, o atual. */
export function chooseMonth(list: MonthlySummaryList, asked: string | null): string {
  if (asked && MONTH_PATTERN.test(asked)) return asked;
  return (list.months.find((m) => m.closed) ?? list.months[0]!).month;
}

/** Mês sem resumo. O que acabou de terminar ainda pode sair. */
export const noSummary = (month: string) =>
  `Não há resumo de ${monthLabel(month)}. O resumo de cada mês fica pronto a partir do dia 2 do mês seguinte.`;

/** Nunca arredonda para cima: com qualquer queda, não aparece 100%. */
export function percent(ratio: number, digits = 2): string {
  const scale = 10 ** digits;
  const v = Math.floor(ratio * 100 * scale + 1e-6) / scale;
  const shown = ratio < 1 && v >= 100 ? 100 - 1 / scale : v;
  return `${new Intl.NumberFormat('pt-BR', { maximumFractionDigits: digits }).format(shown)}%`;
}

const conclusive = (b: MonthlyBank) =>
  b.coverage.level === 'good' || b.coverage.level === 'partial';
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const downText = (ms: number) => (ms >= 60_000 ? `${formatUptime(ms)} fora do ar` : 'sem quedas');
export const signedBytes = (n: number) =>
  n === 0 ? 'sem mudança' : `${n > 0 ? '+' : '−'}${formatBytes(Math.abs(n))}`;

export function headline(s: MonthlySummary): string {
  if (!s.banks.length) return 'Nenhum banco foi acompanhado neste mês.';
  const { totals: t } = s;
  const up =
    t.uptimeRatio === null || !s.banks.some(conclusive)
      ? 'Os dados deste mês não bastam para dizer quanto tempo os bancos ficaram no ar.'
      : t.downMs! < 60_000
        ? 'Nenhuma queda foi registrada no tempo acompanhado.'
        : `Os bancos ficaram no ar ${percent(t.uptimeRatio)} do tempo acompanhado.`;
  const when = s.closed ? 'no fim do mês' : 'agora';
  const open = t.openAtEnd
    ? `${count(t.openAtEnd, 'problema seguia aberto', 'problemas seguiam abertos')} ${when}.`
    : `Nenhum problema conhecido seguia aberto ${when}.`;
  return `${up} ${s.closed ? open : open.replace('seguiam', 'seguem').replace('seguia', 'segue')}`;
}

export interface SummaryNumber {
  label: string;
  value: string;
  note: string;
  /** "Em novembro: 99,8%". */
  before: string | null;
}

export function numbers(s: MonthlySummary): SummaryNumber[] {
  const { totals: t, previous: p } = s;
  const before = (text: string | null) =>
    p && text !== null ? `Em ${monthName(p.month)}: ${text}` : null;
  const up = t.uptimeRatio !== null && s.banks.some(conclusive);
  return [
    {
      label: 'Tempo no ar',
      value: up ? percent(t.uptimeRatio!) : 'Sem dados',
      note: up ? downText(t.downMs!) : 'a coleta do mês não basta para dizer',
      before: before(p && p.uptimeRatio !== null ? percent(p.uptimeRatio) : null),
    },
    {
      label: 'Problemas abertos no mês',
      value: String(t.opened),
      note: `${count(t.resolved, 'resolvido', 'resolvidos')}, ${count(t.openAtEnd, 'ainda aberto', 'ainda abertos')}`,
      before: before(p && `${count(p.opened, 'aberto', 'abertos')}, ${p.resolved} resolvidos`),
    },
    {
      label: 'Tempo médio até resolver',
      value: t.meanResolveMs === null ? '—' : formatUptime(t.meanResolveMs),
      note: t.meanResolveMs === null ? 'nenhum foi resolvido no mês' : 'dos resolvidos no mês',
      before: before(p && p.meanResolveMs !== null ? formatUptime(p.meanResolveMs) : null),
    },
    {
      label: 'Espaço usado',
      value: t.sizeBytes === null ? 'Sem dados' : formatBytes(t.sizeBytes),
      note:
        t.sizeBytes === null
          ? 'o tamanho dos bancos não chegou'
          : t.growthBytes === null
            ? 'sem medidas suficientes para dizer quanto cresceu'
            : `${signedBytes(t.growthBytes)} no mês`,
      before: before(p && p.sizeBytes !== null ? formatBytes(p.sizeBytes) : null),
    },
  ];
}

/** A comparação só é justa entre meses acompanhados por inteiro, com os mesmos bancos. */
export function comparisonNote(s: MonthlySummary): string | null {
  if (!s.closed) return null;
  if (!s.previous) {
    return `Não há resumo de ${monthLabel(addMonths(s.month, -1))} para comparar.`;
  }
  const { previous: p, totals: t } = s;
  if (p.complete && t.complete && p.banks === t.banks) return null;
  return `Compare com ${monthName(p.month)} com cuidado: ${
    p.banks !== t.banks
      ? `eram ${count(p.banks, 'banco', 'bancos')}, agora ${t.banks === 1 ? 'é' : 'são'} ${t.banks}`
      : 'nem todos os bancos foram acompanhados o mês inteiro'
  }.`;
}

export const uptimeCell = (b: MonthlyBank) =>
  !b.uptime || !conclusive(b)
    ? { value: 'Dados insuficientes', note: null }
    : { value: percent(b.uptime.ratio), note: downText(b.uptime.downMs) };

const BACKUP_STATE: Record<MonthlyBackups['worst'][number]['state'], string> = {
  ok: 'em dia',
  new: 'banco novo, no prazo',
  missing: 'sem backup',
  old: 'backup antigo',
  failed: 'a última execução falhou',
  late: 'atrasado',
  log: 'sem backup do log',
};

export function backupCell(b: MonthlyBank): { value: string; note: string | null; bad: boolean } {
  const k = b.backups;
  if (!k) return { value: 'Não verificado', note: null, bad: false };
  const bad = k.total - k.ok - k.fresh;
  const on = ` (${shortDay(k.day)})`;
  if (bad > 0) {
    const names = k.worst.map((w) => `${w.name}: ${BACKUP_STATE[w.state]}`).join('; ');
    const more = bad - k.worst.length;
    return {
      value: `${bad} de ${k.total} fora do prazo${on}`,
      note: more > 0 ? `${names}; e mais ${more}` : names,
      bad: true,
    };
  }
  return {
    value: k.ok ? `Em dia${on}` : `Banco novo, no prazo${on}`,
    note: k.daysBad ? `fora do prazo em ${count(k.daysBad, 'dia', 'dias')} do mês` : null,
    bad: false,
  };
}

export function sizeCell(b: MonthlyBank): { value: string; note: string | null } {
  if (!b.size) return { value: 'Sem medida', note: null };
  const { bytes, growthBytes, since } = b.size;
  return {
    value: formatBytes(bytes),
    note: growthBytes === null ? null : `${signedBytes(growthBytes)} desde ${shortDay(since)}`,
  };
}

const names = (list: readonly string[], max = 5) =>
  list.length > max
    ? `${list.slice(0, max).join(', ')} e mais ${list.length - max}`
    : list.join(', ');

/** Tudo o que o resumo não sabe, em frases. */
export function gaps(s: MonthlySummary): string[] {
  const out: string[] = [];
  for (const b of s.banks) {
    const { level, ratio, unreadDays, lastSampleAt } = b.coverage;
    const parts: string[] = [];
    if (b.addedOn) parts.push(`acompanhado desde ${shortDay(b.addedOn)}, quando foi cadastrado`);
    if (level === 'none') {
      parts.push(ratio === null ? 'ainda sem um dia completo de medida' : 'nenhum dado chegou');
    } else if (level !== 'good') {
      parts.push(`só ${percent(ratio!, 0)} do tempo teve dados`);
      if (lastSampleAt && Date.parse(lastSampleAt) < s.measuredUntilMs - 24 * 60 * 60_000) {
        const day = new Intl.DateTimeFormat('pt-BR', {
          timeZone: s.timeZone,
          day: '2-digit',
          month: '2-digit',
        }).format(new Date(lastSampleAt));
        parts.push(`o último chegou em ${day}`);
      }
    }
    if (unreadDays && level !== 'good') {
      parts.push(
        `${count(unreadDays, 'dia não foi lido', 'dias não foram lidos')} pela plataforma`,
      );
    }
    if (parts.length) out.push(`${b.name}: ${parts.join('; ')}.`);
  }
  const noBackup = s.banks.filter((b) => !b.backups).map((b) => b.name);
  if (noBackup.length) {
    out.push(`Backup não verificado: ${names(noBackup)}. Não quer dizer que não exista.`);
  }
  if (s.suppressed) {
    out.push(
      `${count(s.suppressed, 'problema silenciado pela equipe ficou', 'problemas silenciados pela equipe ficaram')} fora das contas.`,
    );
  }
  return out;
}
