'use client';

import type { DatabaseInstance } from '@advisor/contracts';
import { useEffect, useState } from 'react';
import { Notice } from '@/components/ui';
import { api, errorMessage } from '@/lib/api';
import type { PanelBank } from '@/lib/panels';

/** Bancos da organização para o seletor do painel. null = ainda carregando. */
export function usePanelBanks(orgId: string): {
  banks: DatabaseInstance[] | null;
  error: string | null;
} {
  const [banks, setBanks] = useState<DatabaseInstance[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!orgId) return;
    let current = true;
    api.get<{ items: DatabaseInstance[] }>(`/orgs/${encodeURIComponent(orgId)}/instances`).then(
      (r) => {
        if (!current) return;
        setBanks(r.items);
        setError(null);
      },
      (err) => {
        if (current) setError(errorMessage(err));
      },
    );
    return () => {
      current = false;
    };
  }, [orgId]);
  return { banks, error };
}

/** Diz de que banco são os widgets quando a escolha foi automática, ou por que não há nenhum. */
export function PanelBankNotice(props: {
  base: string;
  bank: PanelBank;
  banks: readonly DatabaseInstance[] | null;
  error: string | null;
}) {
  const { bank, banks, error } = props;
  if (error) return <Notice kind="error">Não foi possível listar os bancos: {error}</Notice>;
  if (!banks) return null;
  if (banks.length === 0)
    return (
      <Notice kind="info">
        Nenhum banco cadastrado ainda. <a href={`${props.base}/servidores`}>Conectar um banco →</a>
      </Notice>
    );
  if (!bank.id) return <Notice kind="info">Nenhum banco neste ambiente.</Notice>;
  if (bank.single || !bank.automatic || banks.length === 1) return null;
  return (
    <Notice kind="info">
      Os widgets de um banco só mostram <strong>{banks.find((b) => b.id === bank.id)?.name}</strong>
      . Para ver outro, escolha no filtro acima.
    </Notice>
  );
}
