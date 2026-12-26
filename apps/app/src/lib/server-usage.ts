import type { DatabaseLatency, DatabaseLogStatus, VolumeUsage } from '@advisor/contracts';
import { logReuseText } from '@advisor/contracts/dist/sqlserver-codes';
import { formatDurationMs, formatValue } from './dashboard';

/** Textos dos gráficos de disco, log e volumes (T-150): puros, testáveis sem navegador. */

const nf1 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });

/** Latência de SSD fica abaixo de 1 ms: arredondar para inteiro mostraria "0 ms". */
export const formatLatency = (ms: number) =>
  ms > 0 && ms < 0.1 ? '< 0,1 ms' : ms < 100 ? `${nf1.format(ms)} ms` : formatDurationMs(ms);

export function latencyNote(list: readonly DatabaseLatency[]): string {
  const lead = 'Espera média por operação, em todos os bancos.';
  if (!list.length) return lead;
  const one = (d: DatabaseLatency) => {
    const parts = [
      d.readMs === null ? null : `leitura ${formatLatency(d.readMs)}`,
      d.writeMs === null ? null : `escrita ${formatLatency(d.writeMs)}`,
    ].filter((x) => x !== null);
    return `${d.database} (${parts.join(', ')})`;
  };
  return `${lead} Quem mais esperou: ${list.map(one).join('; ')}.`;
}

export function logNote(list: readonly DatabaseLogStatus[]): string {
  const lead =
    'Parte usada do tamanho atual do log, que ainda pode crescer se estiver configurado.';
  const fullest = list[0];
  if (!fullest) return lead;
  const reason = fullest.reuseWait === null ? null : logReuseText(fullest.reuseWait);
  return `${lead} Mais cheio agora: ${fullest.database}, ${formatValue(fullest.usedRatio, 'ratio')}${reason ? ` (${reason})` : ''}.`;
}

export const volumeRows = (list: readonly VolumeUsage[]) =>
  list.map((v) => ({
    ...v,
    used: Math.min(1, Math.max(0, 1 - v.availableBytes / v.sizeBytes)),
    unnamed: /^(volume|rede) de /.test(v.mount),
  }));
