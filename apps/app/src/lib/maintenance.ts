import type { FindingSummary, MaintenanceSchedule } from '@advisor/contracts';

export const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'] as const;
export const WEEKDAY_NAMES = [
  'Domingo',
  'Segunda',
  'Terça',
  'Quarta',
  'Quinta',
  'Sexta',
  'Sábado',
] as const;

/** Fusos do Brasil; o do navegador e o já gravado entram na lista quando são outros. */
const ZONES: Record<string, string> = {
  'America/Sao_Paulo': 'Brasília',
  'America/Manaus': 'Manaus',
  'America/Cuiaba': 'Cuiabá',
  'America/Rio_Branco': 'Rio Branco',
  'America/Noronha': 'Fernando de Noronha',
  UTC: 'UTC',
};
export const zoneLabel = (tz: string): string => ZONES[tz] ?? tz.replaceAll('_', ' ');

export function zoneOptions(...extra: (string | undefined)[]): string[] {
  return [...new Set([...Object.keys(ZONES), ...extra.filter((z) => z !== undefined)])];
}

/** Lista em português: "sáb", "sáb e dom", "seg, ter e qua". */
function joined(items: string[]): string {
  return items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} e ${items.at(-1)}`;
}

const localText = (local: string) => {
  const [date, time] = local.split('T') as [string, string];
  return { date: date.split('-').reverse().join('/'), time };
};

/** Horário em uma frase, sempre no fuso em que a pessoa cadastrou. */
export function scheduleText(s: MaintenanceSchedule): string {
  const zone = `(${zoneLabel(s.timezone)})`;
  if (s.kind === 'once') {
    const [from, to] = [localText(s.start), localText(s.end)];
    return from.date === to.date
      ? `${from.date}, das ${from.time} às ${to.time} ${zone}`
      : `De ${from.date} às ${from.time} até ${to.date} às ${to.time} ${zone}`;
  }
  const days =
    s.weekdays.length === 7
      ? 'Todo dia'
      : `Toda semana: ${joined(s.weekdays.map((d) => WEEKDAYS[d]!))}`;
  const next = s.endTime < s.startTime ? ' do dia seguinte' : '';
  return `${days}, das ${s.startTime} às ${s.endTime}${next} ${zone}`;
}

/** "02:00" se acaba hoje; senão, com a data. No fuso de quem está olhando. */
export function untilText(iso: string, now: Date = new Date()): string {
  const end = new Date(iso);
  const time = end.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return end.toDateString() === now.toDateString()
    ? time
    : `${end.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} às ${time}`;
}

/** Marca do problema em manutenção; null fora da janela. */
export function maintenanceText(
  f: Pick<FindingSummary, 'maintenanceUntil'>,
  now: Date = new Date(),
): string | null {
  return f.maintenanceUntil ? `Em manutenção até ${untilText(f.maintenanceUntil, now)}` : null;
}
