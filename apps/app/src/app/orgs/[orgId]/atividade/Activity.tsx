'use client';

import type { AuditLogEntry, Member, Page } from '@advisor/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Notice } from '@/components/ui';
import { allPages } from '@/lib/all-pages';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime } from '@/lib/device';
import { auditActionLabel } from '@/lib/workspace';

/** Histórico de auditoria da organização (proprietário e administrador). */
export function Activity() {
  const { org } = useWorkspace();
  const [items, setItems] = useState<AuditLogEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [names, setNames] = useState<Record<string, string> | null>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const base = org ? `/orgs/${encodeURIComponent(org.id)}` : '';

  const loadPage = useCallback(
    async (after: string | null) => {
      setLoading(true);
      try {
        const qs = new URLSearchParams({ limit: '50' });
        if (after) qs.set('cursor', after);
        const res = await api.get<Page<AuditLogEntry>>(`${base}/audit-logs?${qs.toString()}`);
        setItems((prev) => (after ? [...prev, ...res.items] : res.items));
        setCursor(res.nextCursor ?? null);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [base],
  );

  useEffect(() => {
    if (!base) return;
    void loadPage(null);
    // Nomes de quem fez cada ação (só membros atuais; os demais aparecem como "ex-membro").
    allPages<Member>(`${base}/members`)
      .then((all) => setNames(Object.fromEntries(all.map((m) => [m.user.id, m.user.name]))))
      .catch(() => setNames(null));
  }, [base, loadPage]);

  if (!org) return null;
  const canRead = org.role === 'owner' || org.role === 'admin';

  function actor(e: AuditLogEntry): string {
    if (e.actorType !== 'user' || !e.actorId) return 'Sistema';
    // Sem a lista não dá para saber quem é: não chama ninguém de ex-membro por falha de leitura.
    return names === null ? 'Pessoa da organização' : (names[e.actorId] ?? 'Ex-membro');
  }

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.name}</p>
          <h1>Atividade</h1>
          <p className="muted">
            Quem fez o quê na organização, do mais recente para o mais antigo.
          </p>
        </div>
      </div>
      {!canRead ? (
        <Notice>Só proprietários e administradores veem a atividade da organização.</Notice>
      ) : (
        <section className="panel" aria-label="Histórico">
          {error && <Notice kind="error">{error}</Notice>}
          {items.length === 0 && !loading ? (
            <p className="muted">Nenhuma atividade registrada.</p>
          ) : (
            <ol className="timeline">
              {items.map((e) => (
                <li key={e.id}>
                  <span className="timeline-dot" aria-hidden="true" />
                  <span className="timeline-body">
                    <span className="timeline-title">{auditActionLabel(e.action)}</span>
                    <span className="muted">
                      {actor(e)} · {formatDateTime(e.occurredAt)}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
          )}
          {cursor && (
            <button
              type="button"
              className="secondary"
              disabled={loading}
              onClick={() => void loadPage(cursor)}
            >
              {loading ? 'Carregando…' : 'Carregar mais'}
            </button>
          )}
        </section>
      )}
    </>
  );
}
