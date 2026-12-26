/** Separa a versão instalada ("0.1.0+3ee4da4") no número que a pessoa vê e no commit, para suporte. */
export function splitVersion(raw: string): { number: string; build: string | null } {
  const [number = '', build] = raw.split('+', 2);
  return { number, build: build || null };
}
