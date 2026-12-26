import type { InvitationPreview, MeResponse } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InstallCommand, ServerForm } from '@/components/agents/InstallCommand';
import { PasswordField } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { databaseHandoff, installHandoff } from '@/lib/handoff';
import { currentUser, inviteStep, inviteText } from '@/lib/invite';
import { bankLink } from '@/lib/onboarding';
import { expiringStorage } from '@/lib/link-token';

const invite: InvitationPreview = {
  organizationName: 'Empresa Exemplo',
  inviterName: 'Ana',
  email: 'bia@exemplo.test',
  role: 'viewer',
  expiresAt: '2027-01-02T12:00:00.000Z',
};
const me = (email: string, emailVerified: boolean) =>
  ({ user: { email, emailVerified }, memberships: [] }) as unknown as MeResponse;

describe('convite', () => {
  it('diz quem convidou, para onde e com que papel', () => {
    expect(inviteText(invite)).toBe('Ana convidou você para Empresa Exemplo com o papel Leitura.');
    expect(inviteText({ ...invite, inviterName: null })).toMatch(/^Você foi convidado/);
  });

  it('mostra o que falta para aceitar', () => {
    expect(inviteStep(invite, null)).toBe('choose');
    expect(inviteStep(invite, me('outra@exemplo.test', true))).toBe('wrong_account');
    expect(inviteStep(invite, me('bia@exemplo.test', false))).toBe('confirm_email');
    expect(inviteStep(invite, me('Bia@Exemplo.test', true))).toBe('accept');
  });

  it('sem sessão não é erro; plataforma fora do ar é', async () => {
    const failing = (status: number) => ({
      get: () => Promise.reject(new ApiError({ status, code: 'X' })),
    });
    await expect(currentUser(failing(401))).resolves.toBeNull();
    await expect(currentUser(failing(503))).rejects.toBeInstanceOf(ApiError);
  });

  it('o convite guardado vence em 24 horas e some do navegador', () => {
    const store = new Map<string, string>();
    let now = 0;
    const s = expiringStorage(
      {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => void store.set(k, v),
        removeItem: (k) => void store.delete(k),
      },
      () => now,
    );
    s.setItem('k', 'segredo');
    expect(s.getItem('k')).toBe('segredo');
    now = 24 * 60 * 60 * 1000;
    expect(s.getItem('k')).toBeNull();
    expect(store.size).toBe(0);
    store.set('k', 'não é json');
    expect(s.getItem('k')).toBeNull();
  });
});

describe('mensagem para quem cuida do servidor', () => {
  const text = installHandoff({
    server: 'ERP',
    os: 'linux',
    command: 'curl exemplo',
    expiresAt: '2026-12-27T12:00:00.000Z',
  });
  it('leva o comando, o que não sai do servidor, o prazo e o cuidado com o código', () => {
    expect(text).toContain('curl exemplo');
    expect(text).toContain('a menos que alguém ligue essa opção no próprio servidor');
    expect(text).toContain('vale uma vez');
    expect(text).toContain('não repasse');
  });
  it('a do banco não pede nem mostra senha', () => {
    const db = databaseHandoff({ database: 'ERP', command: 'advisor-agent db setup' });
    expect(db).toContain('advisor-agent db setup');
    expect(db).toContain('pede confirmação');
  });
});

describe('comando de instalação', () => {
  const issued = (available: boolean) =>
    ({
      agentName: 'ERP',
      os: 'linux',
      enrollment: {
        expiresAt: '2026-12-27T12:00:00.000Z',
        installCommands: { linux: 'curl exemplo', windows: 'irm exemplo' },
        installer: {
          available,
          message: 'x',
          platforms: {
            linux: { available, message: 'x' },
            windows: { available: false, message: 'x' },
          },
        },
      },
    }) as unknown as Parameters<typeof InstallCommand>[0]['issued'];
  const html = (available: boolean) =>
    renderToStaticMarkup(<InstallCommand issued={issued(available)} onClose={() => undefined} />);

  it('só oferece a mensagem quando o comando funciona', () => {
    expect(html(true)).toContain('Copiar mensagem para quem cuida do servidor');
    expect(html(false)).not.toContain('Copiar mensagem');
  });

  it('o formulário cadastra e gera o comando no mesmo lugar', () => {
    const form = renderToStaticMarkup(<ServerForm base="/orgs/o1" onIssued={() => undefined} />);
    expect(form).toContain('Nome do servidor');
    expect(form).toContain('Gerar comando');
  });
});

it('senha começa escondida e o botão não envia o formulário', () => {
  const html = renderToStaticMarkup(<PasswordField label="Senha" name="password" />);
  expect(html).toContain('type="password"');
  expect(html).toMatch(/<button type="button"[^>]*aria-pressed="false"[^>]*>Mostrar senha/);
});

describe('banco que nunca mandou dado', () => {
  const live = (x: object) =>
    ({
      agentName: 'ERP',
      agentStatus: 'online',
      firstCollectionAt: null,
      connection: { state: 'unknown', error: null },
      ...x,
    }) as unknown as Parameters<typeof bankLink>[0];

  it('diz o próximo passo certo para cada situação', () => {
    expect(bankLink(live({}))).toMatchObject({
      step: 'connect',
      title: 'Falta ligar o agente a este banco',
    });
    expect(bankLink(live({ agentStatus: 'pending_install' }))?.step).toBe('install');
    expect(bankLink(live({ agentStatus: 'offline' }))?.step).toBe('agent');
    const failed = bankLink(live({ connection: { state: 'failed', error: null } }));
    expect(failed?.title).toContain('não conseguiu entrar');
    expect(bankLink(live({ connection: { state: 'ok', error: null } }))?.title).toContain(
      'estão chegando',
    );
  });

  it('banco que já mandou dados não volta para o começo', () => {
    expect(bankLink(live({ firstCollectionAt: '2026-12-26T12:00:00.000Z' }))).toBeNull();
  });
});
