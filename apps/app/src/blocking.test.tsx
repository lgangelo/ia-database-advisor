import type { BlockingResponse, BlockingSession } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WhoIsBlocking } from '@/app/orgs/[orgId]/diagnosticos/[findingId]/WhoIsBlocking';
import { sessionText, snapshotOf } from '@/lib/blocking';

const session: BlockingSession = {
  sessionId: '4242',
  user: 'app_vendas',
  program: 'Fechamento',
  transactionOpenMs: 540_000,
  idleInTransaction: true,
  blockedCount: 4,
};
const FROM = '2026-12-25T20:30:00Z';
const open = { firstSeenAt: FROM, resolvedAt: null };
const resolved = { firstSeenAt: FROM, resolvedAt: '2026-12-25T20:50:00Z' };
const at = (collectedAt: string, sessions = [session]) => ({ collectedAt, sessions });
const html = (blocking: BlockingResponse, finding: typeof open | typeof resolved = open) =>
  renderToStaticMarkup(<WhoIsBlocking finding={finding} blocking={blocking} />);

describe('quem está segurando (DB-002, T-123)', () => {
  it('só vale a foto tirada durante o achado', () => {
    expect(snapshotOf(open, at('2026-12-25T20:40:00Z'))).not.toBeNull();
    expect(snapshotOf(open, at('2026-12-25T20:29:59Z'))).toBeNull();
    expect(snapshotOf(resolved, at('2026-12-25T20:50:00Z'))).not.toBeNull();
    expect(snapshotOf(resolved, at('2026-12-25T21:00:00Z'))).toBeNull();
    expect(snapshotOf(open, null)).toBeNull();
    expect(snapshotOf(open, at('2026-12-25T20:40:00Z', []))).toBeNull();
  });

  it('frase em linguagem comum, sem inventar o que a engine não informou', () => {
    expect(sessionText(session)).toBe(
      'Estava parada, com uma transação aberta havia 9 min, sem executar nada. 4 sessões esperavam por ela.',
    );
    expect(sessionText({ ...session, idleInTransaction: false, blockedCount: 1 })).toBe(
      'Estava executando um comando, com uma transação aberta havia 9 min. 1 sessão esperava por ela.',
    );
    expect(sessionText({ ...session, idleInTransaction: null, transactionOpenMs: null })).toBe(
      '4 sessões esperavam por ela.',
    );
  });

  it('mostra sessão, usuário, programa e horário', () => {
    const out = html({ snapshot: at('2026-12-25T20:40:00Z') });
    for (const t of ['Sessão 4242', 'app_vendas', 'Fechamento', 'Situação às', 'havia 9 min'])
      expect(out).toContain(t);
    expect(html({ snapshot: at('2026-12-25T20:40:00Z') }, resolved)).toContain(
      'Quem estava segurando',
    );
  });

  it('nome de programa é só texto, e não há comando para encerrar a sessão', () => {
    const program = '<img src=x onerror=alert(1)>';
    const out = html({ snapshot: at('2026-12-25T20:40:00Z', [{ ...session, program }]) });
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;img');
    expect(out).not.toMatch(/pg_terminate|KILL|<button/i);
  });

  it('transação sem sessão', () => {
    const orphan = { ...session, sessionId: null, user: null, program: null };
    const out = html({ snapshot: at('2026-12-25T20:40:00Z', [orphan]) });
    expect(out).toContain('sem nenhuma sessão conectada');
    expect(out).not.toMatch(/null|usuário|programa/);
  });

  it('sem foto (agente antigo): diz que não há a informação', () => {
    const out = html({ snapshot: null });
    expect(out).toContain('Não há essa informação');
    expect(out).not.toContain('Sessão');
  });
});
