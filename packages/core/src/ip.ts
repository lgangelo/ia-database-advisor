import { isIP } from 'node:net';

/** Expande um IPv6 (sem zona) para 8 grupos de 16 bits; undefined se não for IPv6 válido. */
function ipv6Groups(ip: string): number[] | undefined {
  if (isIP(ip) !== 6) return undefined;
  let text = ip;
  // Sufixo IPv4 embutido (ex.: ::ffff:1.2.3.4 ou 64:ff9b::1.2.3.4) vira dois grupos.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;
  if (tail === undefined && missing !== 0) return undefined;
  const groups = [...left, ...Array<string>(Math.max(missing, 0)).fill('0'), ...right];
  return groups.length === 8 ? groups.map((g) => parseInt(g, 16)) : undefined;
}

/**
 * Chave de IP para limites de taxa e bloqueios. Um cliente IPv6 costuma controlar um /64 inteiro
 * (2^64 endereços), então contar por endereço exato não limita nada: IPv6 vira o prefixo /64.
 * IPv4 (inclusive IPv4 mapeado em IPv6, `::ffff:a.b.c.d`) fica como está; o que não for IP volta
 * sem mudança.
 */
export function ipRateLimitKey(ip: string): string {
  const groups = ipv6Groups(ip.trim());
  if (!groups) return ip;
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}
