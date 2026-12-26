import type { Organization, Role } from '@advisor/contracts';

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Proprietário',
  admin: 'Administrador',
  member: 'Membro',
  viewer: 'Leitura',
  billing: 'Financeiro',
};

/** O que cada papel pode, em uma frase (matriz em packages/organizations/src/permissions.ts). */
export const ROLE_HINTS: Record<Role, string> = {
  owner: 'Pode tudo, inclusive cuidar da assinatura e encerrar a organização.',
  admin: 'Cuida de pessoas, alertas, servidores e bancos.',
  member: 'Cadastra servidores e bancos e cuida dos problemas.',
  viewer: 'Vê tudo sobre os bancos, sem alterar nada.',
  billing: 'Vê só a assinatura e os pagamentos.',
};

/** Espelho, só para a interface, da regra do servidor (a API sempre revalida). */
export function canManageMembers(role: Role): boolean {
  return role === 'owner' || role === 'admin';
}

/** Papéis que o usuário atual pode atribuir a outro membro. */
export function assignableRoles(actor: Role): Role[] {
  if (actor === 'owner') return ['owner', 'admin', 'member', 'viewer', 'billing'];
  if (actor === 'admin') return ['admin', 'member', 'viewer', 'billing'];
  return [];
}

/** UI-02: status da organização, nos cards e na lista de encerradas. */
export const ORG_STATUS_LABELS: Record<Organization['status'], string> = {
  active: 'Ativa',
  suspended: 'Suspensa',
  closed: 'Encerrada',
};

/** Espelha `panels.share` da API (E10-08), só para a tela; quem decide é o servidor. */
export function canSharePanels(role: Role): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}
