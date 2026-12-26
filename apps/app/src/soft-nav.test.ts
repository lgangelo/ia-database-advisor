import type { FindingDetail } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import { rangeShowing, shareText } from '@/lib/finding-share';
import { softPath } from '@/lib/soft-nav';

const O = 'https://app.exemplo.test';
const go = (href: string, from = '/orgs/o1', over: object = {}) =>
  softPath({ href, target: '', download: false, ...over }, O + from);

describe('troca de tela sem recarregar (T-151)', () => {
  it('segue links internos, com a busca', () => {
    expect(go(`${O}/orgs/o1/diagnosticos`)).toBe('/orgs/o1/diagnosticos');
    expect(go('/orgs/o1/servidores/bancos/b?intervalo=6h')).toBe(
      '/orgs/o1/servidores/bancos/b?intervalo=6h',
    );
    expect(go('/orgs/o1/paineis')).toBe('/orgs/o1/paineis');
  });
  it('deixa com o navegador o que depende dele', () => {
    for (const h of [
      'https://outro.test/orgs/o1',
      'javascript:alert(1)',
      '/orgs/o1/membros#convidar',
      '/orgs/o1/servidores/bancos/b/laudo',
      '/entrar',
      '/orgs/o1/paineis/p1',
    ])
      expect(go(h)).toBeNull();
    expect(go('/orgs/o1', '/orgs/o1', { target: '_blank' })).toBeNull();
    expect(go('/orgs/o1', '/orgs/o1', { download: true })).toBeNull();
  });
  it('saindo de um painel em edição, o navegador avisa antes de perder a mudança', () => {
    expect(go('/orgs/o1/diagnosticos', '/orgs/o1/paineis/p1?editar=1')).toBeNull();
  });
});

describe('copiar resumo e abrir o banco no período (T-151)', () => {
  const T = '2026-12-26T12:00:00.000Z';
  const f = {
    ruleId: 'DB-002',
    instanceName: 'Produção',
    title: 'T',
    summary: 'usuário maria, programa planilha',
    subject: 'instance',
    severity: 'HIGH',
    status: 'ACKNOWLEDGED',
    statusChangedBy: 'Ana',
    firstSeenAt: T,
    lastSeenAt: T,
    resolvedAt: null,
    evidence: [],
  } as unknown as FindingDetail;
  const after = (min: number) => new Date(Date.parse(T) + min * 60_000);

  it('diz o problema, quem cuida e o link, sem dado de sessão', () => {
    const t = shareText(f, `${O}/x`, after(12));
    expect(t).toContain('Produção: Consultas travadas');
    expect(t).toContain('Ana está cuidando.');
    expect(t.endsWith(`${O}/x`)).toBe(true);
    expect(t).not.toMatch(/maria|planilha/);
  });
  it('escolhe o menor intervalo que mostra o começo', () => {
    expect(rangeShowing(f, after(5))).toBe('15m');
    expect(rangeShowing(f, after(14.5))).toBe('1h');
    expect(rangeShowing(f, after(60 * 30))).toBe('7d');
    expect(rangeShowing(f, after(60 * 24 * 40))).toBeNull();
  });
});
