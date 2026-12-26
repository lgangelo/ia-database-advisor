import { SUMMARY_TIME_ZONE } from '@advisor/contracts';

/** Dias e meses do relógio de um fuso (T-167). `AAAA-MM-DD` e `AAAA-MM`; instantes em ms UTC. */

const formatters = new Map<string, Intl.DateTimeFormat>();
function parts(ms: number, timeZone: string): Record<string, number> {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return Object.fromEntries(f.formatToParts(ms).map((p) => [p.type, Number(p.value)]));
}

/** Quanto o relógio local está à frente do UTC nesse instante. */
function offsetMs(ms: number, timeZone: string): number {
  const p = parts(ms, timeZone);
  const local = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  return local - Math.floor(ms / 1000) * 1000;
}

export function dayOf(ms: number, timeZone = SUMMARY_TIME_ZONE): string {
  const p = parts(ms, timeZone);
  return new Date(Date.UTC(p.year!, p.month! - 1, p.day!)).toISOString().slice(0, 10);
}

export const monthOf = (ms: number, timeZone = SUMMARY_TIME_ZONE) =>
  dayOf(ms, timeZone).slice(0, 7);

/**
 * Primeiro instante do dia. Na virada do horário de verão a meia-noite pode não existir ou o dia ter
 * 23 ou 25 horas: por isso o fim de um dia é sempre o começo do seguinte, nunca "mais 24 h".
 */
export function dayStart(day: string, timeZone = SUMMARY_TIME_ZONE): number {
  const utc = Date.parse(`${day}T00:00:00Z`);
  const first = utc - offsetMs(utc, timeZone);
  return Math.max(first, utc - offsetMs(first, timeZone));
}

export const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 24 * 60 * 60_000).toISOString().slice(0, 10);

/** Dias de `from` até antes de `until`. */
export function daysBetween(from: string, until: string): string[] {
  const out: string[] = [];
  for (let d = from; d < until; d = nextDay(d)) out.push(d);
  return out;
}

export const monthStart = (month: string, timeZone = SUMMARY_TIME_ZONE) =>
  dayStart(`${month}-01`, timeZone);
