'use client';

import type { ActiveSession, ListSessionsResponse } from '@advisor/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useConfirm } from '@/components/ConfirmDialog';
import { Notice } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import { deviceLabel, formatDateTime } from '@/lib/device';

export function Sessions() {
  const confirm = useConfirm();
  const [items, setItems] = useState<ActiveSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setItems((await api.get<ListSessionsResponse>('/me/sessions')).items);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function revoke(s: ActiveSession) {
    const ok = await confirm({
      title: s.current
        ? 'Sair deste navegador?'
        : `Encerrar o acesso de ${deviceLabel(s.userAgent)}?`,
      effect: s.current
        ? 'Você sai da conta aqui e volta para a tela de entrada.'
        : 'A conta é desconectada nesse aparelho na hora.',
      undo: 'Sim. Basta entrar de novo com e-mail e senha.',
      affected: s.current ? 'Só você, neste navegador.' : 'Só quem usa a sua conta nesse aparelho.',
      action: s.current ? 'Sair daqui' : 'Encerrar acesso',
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.delete(`/me/sessions/${encodeURIComponent(s.id)}`);
      if (s.current) {
        window.location.assign('/entrar');
        return;
      }
      setNotice(`Acesso encerrado: ${deviceLabel(s.userAgent)}.`);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function revokeOthers(count: number) {
    const ok = await confirm({
      title: 'Sair dos outros aparelhos?',
      effect: `A conta é desconectada na hora em ${count === 1 ? '1 aparelho' : `${count} aparelhos`}. Este navegador continua conectado.`,
      undo: 'Sim. Basta entrar de novo com e-mail e senha em cada um.',
      affected: 'Só quem usa a sua conta nos outros aparelhos.',
      action: 'Sair dos outros',
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { revoked } = await api.post<{ revoked: number }>('/me/sessions/revoke-others');
      setNotice(
        revoked === 0
          ? 'Não havia outros aparelhos conectados.'
          : revoked === 1
            ? 'Acesso encerrado em 1 aparelho.'
            : `Acesso encerrado em ${revoked} aparelhos.`,
      );
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (error && !items) return <Notice kind="error">{error}</Notice>;
  if (!items) return <p className="loading">Carregando…</p>;
  const others = items.filter((s) => !s.current).length;

  return (
    <>
      <nav aria-label="Trilha" className="breadcrumb">
        <ol>
          <li>
            <a href="/">Organizações</a>
          </li>
          <li aria-current="page">Aparelhos conectados</li>
        </ol>
      </nav>
      <div className="page-head">
        <div>
          <h1>Aparelhos conectados</h1>
          <p className="muted">
            Aparelhos e navegadores com a sua conta aberta (sessões ativas). Se não reconhecer
            algum, encerre o acesso dele e troque a senha.
          </p>
        </div>
        {others > 0 && (
          <button className="secondary" onClick={() => void revokeOthers(others)} disabled={busy}>
            Sair dos outros aparelhos
          </button>
        )}
      </div>
      {notice && <Notice>{notice}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}

      <section className="panel" aria-labelledby="sessoes">
        <h2 id="sessoes">{items.length === 1 ? '1 aparelho' : `${items.length} aparelhos`}</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Aparelho</th>
                <th scope="col">IP</th>
                <th scope="col">Entrou em</th>
                <th scope="col">Última atividade</th>
                <th scope="col">Ações</th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr key={s.id}>
                  <td>
                    {deviceLabel(s.userAgent)}
                    {s.current && <span className="role-chip current-chip">este navegador</span>}
                  </td>
                  <td data-label="IP" className="mono">
                    {s.ip ?? '—'}
                  </td>
                  <td data-label="Entrou em">{formatDateTime(s.createdAt)}</td>
                  <td data-label="Última atividade">{formatDateTime(s.lastSeenAt)}</td>
                  <td data-label="Ações">
                    <button className="danger" onClick={() => revoke(s)} disabled={busy}>
                      Encerrar
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
