import { describe, expect, it } from 'vitest';
import { ipRateLimitKey } from './ip';

describe('ipRateLimitKey', () => {
  it('IPv4 fica como está', () => {
    expect(ipRateLimitKey('203.0.113.7')).toBe('203.0.113.7');
  });

  it('IPv6 vira o prefixo /64, em qualquer grafia', () => {
    const k = '2001:db8:aa:bb::/64';
    expect(ipRateLimitKey('2001:db8:aa:bb::1')).toBe(k);
    expect(ipRateLimitKey('2001:0db8:00aa:00bb:ffff:ffff:ffff:ffff')).toBe(k);
    expect(ipRateLimitKey('2001:DB8:AA:BB:1:2:3:4')).toBe(k);
    expect(ipRateLimitKey('2001:db8:aa:bc::1')).not.toBe(k);
    expect(ipRateLimitKey('::1')).toBe('0:0:0:0::/64');
    expect(ipRateLimitKey('fe80::1:2:3:4')).toBe('fe80:0:0:0::/64');
  });

  it('IPv4 mapeado em IPv6 volta a ser IPv4', () => {
    expect(ipRateLimitKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipRateLimitKey('::ffff:cb00:7107')).toBe('203.0.113.7');
  });

  it('o que não é IP volta sem mudança', () => {
    expect(ipRateLimitKey('unknown')).toBe('unknown');
    expect(ipRateLimitKey('')).toBe('');
  });
});
