'use client';

import type { MeResponse, OnboardingResponse, Role } from '@advisor/contracts';
import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { ConfirmProvider } from '@/components/ConfirmDialog';
import { api, errorMessage } from '@/lib/api';
import { rememberOnboardingDone, useOnboardingDone } from '@/lib/onboarding-nav';
import { PRODUCT_NAME } from '@/lib/product';
import { ROLE_LABELS } from '@/lib/roles';
import { softPath } from '@/lib/soft-nav';
import {
  activeNav,
  LAST_ORG_KEY,
  navGroups,
  orgNav,
  pickCurrentOrg,
  readableMemberships,
} from '@/lib/workspace';
import { billingPath } from '@/lib/billing';
import { splitVersion } from '@/lib/version';
import { AccessBanner } from './AccessBanner';
import { BrandMark } from './Brand';
import { LoadFailed, Notice } from './ui';

interface Workspace {
  me: MeResponse;
  /** Organização aberta (da URL) e o papel do usuário nela; null fora de uma organização. */
  org: { id: string; name: string; role: Role } | null;
  reload: () => Promise<void>;
}

const WorkspaceContext = createContext<Workspace | null>(null);

export function useWorkspace(): Workspace {
  const ws = useContext(WorkspaceContext);
  if (!ws) throw new Error('useWorkspace usado fora do AppShell');
  return ws;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return (
    (parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '')
  ).toUpperCase();
}

/**
 * Estrutura das telas autenticadas: barra lateral (organização, menu, conta) + conteúdo.
 * Com `orgId`, o conteúdo é de uma organização; sem ele (conta, lista de organizações), o menu
 * aponta para a última organização aberta.
 */
export function AppShell({ orgId, children }: { orgId?: string; children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<MeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  /** Versão no ar, escrita pelo servidor no <html> (layout.tsx). */
  const [version, setVersion] = useState<ReturnType<typeof splitVersion>>();
  useEffect(() => {
    const raw = document.documentElement.dataset.version;
    if (raw) setVersion(splitVersion(raw));
  }, []);
  const menuButton = useRef<HTMLButtonElement>(null);

  const reload = useCallback(async () => {
    try {
      setMe(await api.get<MeResponse>('/me'));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (orgId) window.localStorage.setItem(LAST_ORG_KEY, orgId);
  }, [orgId]);

  // Fecha o menu do celular ao navegar.
  useEffect(() => setMenuOpen(false), [pathname]);

  const urlMembership = orgId
    ? me?.memberships.find((m) => m.organization.id === orgId)
    : undefined;
  const current =
    urlMembership ??
    (orgId || !me
      ? null
      : pickCurrentOrg(
          me,
          typeof window === 'undefined' ? null : window.localStorage.getItem(LAST_ORG_KEY),
        ));
  // O papel Financeiro não lê a organização: das telas dela, só abre a assinatura.
  const financeOnly = urlMembership?.role === 'billing';
  const onBillingScreen = Boolean(orgId) && pathname === billingPath(orgId!);
  const navOrgId = current && current.role !== 'billing' ? current.organization.id : null;
  const onboardingDone = useOnboardingDone(navOrgId);
  useEffect(() => {
    if (!navOrgId) return;
    api.get<OnboardingResponse>(`/orgs/${encodeURIComponent(navOrgId)}/onboarding`).then(
      (r) => rememberOnboardingDone(navOrgId, r.completed),
      // Falha: o menu segue com o último estado conhecido.
      () => undefined,
    );
  }, [navOrgId]);

  /** Vale para todo link das telas: o menu fica no lugar e só o conteúdo troca (T-151). */
  function followLink(e: MouseEvent) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return;
    }
    const a = e.target instanceof Element ? e.target.closest('a') : null;
    if (!a?.href) return;
    const path = softPath(
      { href: a.href, target: a.target, download: a.hasAttribute('download') },
      window.location.href,
    );
    if (path === null) return;
    e.preventDefault();
    setMenuOpen(false);
    router.push(path);
  }

  async function logout() {
    setLeaving(true);
    try {
      await api.post('/auth/logout');
    } catch {
      // Sessão já inválida: segue para a tela de entrada de qualquer forma.
    }
    window.location.assign('/entrar');
  }

  // Com a pessoa já carregada, uma falha ao recarregar não derruba a tela.
  if (error && !me) {
    return (
      <main id="conteudo" className="narrow">
        <LoadFailed error={error} retry={reload} leave={logout} />
      </main>
    );
  }
  if (!me) {
    return (
      <main id="conteudo">
        <p className="loading">Carregando…</p>
      </main>
    );
  }

  const org = urlMembership
    ? {
        id: urlMembership.organization.id,
        name: urlMembership.organization.name,
        role: urlMembership.role,
      }
    : null;
  const others = readableMemberships(me).filter(
    (m) => m.organization.id !== current?.organization.id,
  );
  const nav = current ? orgNav(current.organization.id, current.role, onboardingDone) : [];
  const active = orgId ? activeNav(pathname, orgId) : null;

  return (
    <WorkspaceContext.Provider value={{ me, org, reload }}>
      <div
        className={menuOpen ? 'shell menu-open' : 'shell'}
        onClick={followLink}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || !menuOpen) return;
          setMenuOpen(false);
          // O item com foco some junto com o menu: o foco volta para o botão que o abriu.
          menuButton.current?.focus();
        }}
      >
        <aside className="sidebar" aria-label="Navegação">
          <div className="sidebar-top">
            <a className="brand" href="/">
              <BrandMark />
              {PRODUCT_NAME}
            </a>
            <button
              ref={menuButton}
              type="button"
              className="secondary menu-toggle"
              aria-expanded={menuOpen}
              aria-controls="menu-app"
              onClick={() => setMenuOpen((v) => !v)}
            >
              {menuOpen ? 'Fechar menu' : 'Menu'}
            </button>
          </div>

          <div id="menu-app" className="sidebar-body">
            {current && (
              <details className="org-switcher">
                <summary>
                  <span className="org-avatar" aria-hidden="true">
                    {initials(current.organization.name)}
                  </span>
                  <span className="org-switcher-text">
                    <span className="org-switcher-name">{current.organization.name}</span>
                    <span className="org-switcher-role">{ROLE_LABELS[current.role]}</span>
                  </span>
                  <span className="org-switcher-caret" aria-hidden="true">
                    ⌄
                  </span>
                </summary>
                <div className="org-switcher-menu">
                  {others.length > 0 && (
                    <ul aria-label="Trocar de organização">
                      {others.map((m) => (
                        <li key={m.organization.id}>
                          <a href={`/orgs/${m.organization.id}`}>
                            <span className="org-avatar small" aria-hidden="true">
                              {initials(m.organization.name)}
                            </span>
                            {m.organization.name}
                          </a>
                        </li>
                      ))}
                    </ul>
                  )}
                  <a href="/organizacoes">Todas as organizações</a>
                  <a href="/organizacoes#nova">+ Nova organização</a>
                </div>
              </details>
            )}

            {nav.length > 0 && (
              <nav aria-label="Organização" className="nav-groups">
                {navGroups(nav).map((g) => (
                  <div key={g.key} className="nav-group">
                    <h2 className="nav-group-title" id={`menu-${g.key}`}>
                      {g.label}
                    </h2>
                    <ul className="nav-list" aria-labelledby={`menu-${g.key}`}>
                      {g.items.map((item) => (
                        <li key={item.key}>
                          {item.href ? (
                            <a
                              className="nav-item"
                              href={item.href}
                              aria-current={active === item.key ? 'page' : undefined}
                            >
                              {item.label}
                            </a>
                          ) : (
                            <span className="nav-item is-soon" aria-disabled="true">
                              {item.label}
                              <span className="soon">em breve</span>
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </nav>
            )}

            <nav aria-label="Conta" className="sidebar-account">
              <ul className="nav-list">
                <li>
                  <a
                    className="nav-item"
                    href="/organizacoes"
                    aria-current={pathname === '/organizacoes' ? 'page' : undefined}
                  >
                    Organizações
                  </a>
                </li>
                <li>
                  <a
                    className="nav-item"
                    href="/conta/sessoes"
                    aria-current={pathname === '/conta/sessoes' ? 'page' : undefined}
                  >
                    Aparelhos conectados
                  </a>
                </li>
              </ul>
              <div className="user-card">
                <span className="user-avatar" aria-hidden="true">
                  {initials(me.user.name)}
                </span>
                <span className="user-text">
                  <span className="user-name">{me.user.name}</span>
                  <span className="user-email">{me.user.email}</span>
                </span>
                <button type="button" className="secondary" onClick={logout} disabled={leaving}>
                  Sair
                </button>
              </div>
              {version && (
                <p
                  className="app-version"
                  title={version.build ? `Código ${version.build}` : undefined}
                >
                  Versão {version.number}
                </p>
              )}
            </nav>
          </div>
        </aside>

        <main id="conteudo" className="shell-main">
          {orgId && !urlMembership ? (
            <Notice kind="error">
              Organização não encontrada ou sem acesso.{' '}
              <a href="/organizacoes">Ver suas organizações</a>
            </Notice>
          ) : financeOnly && !onBillingScreen ? (
            <Notice>
              O papel Financeiro dá acesso só à assinatura.{' '}
              <a href={billingPath(orgId!)}>Ver assinatura</a>
            </Notice>
          ) : (
            <>
              {org && !onBillingScreen && <AccessBanner orgId={org.id} role={org.role} />}
              {/* Endereço novo, tela nova: nada da tela anterior fica à mostra. */}
              <ConfirmProvider key={pathname}>{children}</ConfirmProvider>
            </>
          )}
        </main>
      </div>
    </WorkspaceContext.Provider>
  );
}
