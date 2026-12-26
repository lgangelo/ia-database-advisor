import type { InvitationPreview, MeResponse } from '@advisor/contracts';
import { useEffect, useState } from 'react';
import { api, ApiClient, ApiError } from './api';
import { pendingInvite } from './link-token';
import { ROLE_LABELS } from './roles';

export const INVITE_PATH = '/convites/aceitar';

export const fetchInvite = (token: string) =>
  api.post<InvitationPreview>('/invitations/preview', { token });

/** "Ana convidou você para Empresa Exemplo como Leitura." */
export function inviteText(i: InvitationPreview): string {
  const who = i.inviterName ? `${i.inviterName} convidou você` : 'Você foi convidado(a)';
  return `${who} para ${i.organizationName} com o papel ${ROLE_LABELS[i.role]}.`;
}

/** Quem está conectado, ou null. Não leva para a tela de entrar, como o cliente comum faria. */
export async function currentUser(
  client: Pick<ApiClient, 'get'> = new ApiClient(),
): Promise<MeResponse | null> {
  try {
    return await client.get<MeResponse>('/me');
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null;
    throw err;
  }
}

export type InviteStep = 'choose' | 'wrong_account' | 'confirm_email' | 'accept';

/** O que falta para aceitar. O servidor repete todas as conferências no aceite. */
export function inviteStep(i: InvitationPreview, me: MeResponse | null): InviteStep {
  if (!me) return 'choose';
  if (me.user.email.toLowerCase() !== i.email.toLowerCase()) return 'wrong_account';
  return me.user.emailVerified ? 'accept' : 'confirm_email';
}

/** Convite aberto neste navegador, para o cadastro e a entrada já virem preenchidos. */
export function usePendingInvite(enabled: boolean): InvitationPreview | null {
  const [invite, setInvite] = useState<InvitationPreview | null>(null);
  useEffect(() => {
    const token = enabled ? pendingInvite() : null;
    if (!token) return;
    let live = true;
    // Falhou ou venceu: a tela segue como um cadastro comum.
    fetchInvite(token).then(
      (i) => live && setInvite(i),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [enabled]);
  return invite;
}
