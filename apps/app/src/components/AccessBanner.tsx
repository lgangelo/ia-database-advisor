'use client';

import type { BillingAccess, Role } from '@advisor/contracts';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { accessBanner, billingPath, canManageBilling } from '@/lib/billing';
import { Notice } from './ui';

/** Avisa em todas as telas da organização quando o acesso mudou ou vai mudar. */
export function AccessBanner({ orgId, role }: { orgId: string; role: Role }) {
  const [access, setAccess] = useState<BillingAccess | null>(null);
  useEffect(() => {
    api.get<BillingAccess>(`/orgs/${encodeURIComponent(orgId)}/billing/access`).then(
      setAccess,
      // Falha: a tela segue sem a faixa; o servidor continua aplicando a regra.
      () => undefined,
    );
  }, [orgId]);
  const banner = access && accessBanner(access, Date.now());
  if (!banner) return null;
  return (
    <Notice kind={banner.kind}>
      {banner.text}{' '}
      {canManageBilling(role) ? (
        <a href={billingPath(orgId)}>Ver assinatura</a>
      ) : (
        'Fale com o proprietário da organização.'
      )}
    </Notice>
  );
}
