/**
 * Mês do resumo para gestores (T-167). Sem dependências: o app, o e-mail e o worker usam o mesmo
 * nome de mês e a mesma conta.
 */

/** Um fuso só, o dos clientes de hoje, até a organização poder escolher o dela (P-68). */
export const SUMMARY_TIME_ZONE = 'America/Sao_Paulo';

/** `AAAA-MM`. */
export const MONTH_PATTERN = /^20\d{2}-(0[1-9]|1[0-2])$/;

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** "dezembro de 2026". */
export function monthLabel(month: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'UTC',
    month: 'long',
    year: 'numeric',
  }).format(new Date(`${month}-01T00:00:00Z`));
}
