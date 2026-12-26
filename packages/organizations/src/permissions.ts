import type { Role } from '@advisor/contracts';

/**
 * Matriz de permissões (DATABASE_MODEL §2.1). Fica em código, versionada e testada;
 * mudar um papel é mudar esta tabela, sem migração de dados.
 */
export const PERMISSIONS = {
  'org.read': ['owner', 'admin', 'member', 'viewer'],
  'org.update': ['owner', 'admin'],
  'org.close': ['owner'],
  'members.read': ['owner', 'admin', 'member', 'viewer'],
  'members.manage': ['owner', 'admin'],
  'instances.manage': ['owner', 'admin', 'member'],
  /** Desligar o texto das consultas e apagar o que foi guardado (D-25). Ligar, só no servidor. */
  'query_text.manage': ['owner', 'admin'],
  'findings.update': ['owner', 'admin', 'member'],
  /** Compartilhar um painel próprio com a organização (E10-08); criar painel só para si é org.read. */
  'panels.share': ['owner', 'admin', 'member'],
  /** Criar, alterar, testar e remover destinos de alerta (E14). */
  'alerts.manage': ['owner', 'admin'],
  /** Situação da assinatura e o que ela libera, sem valores: todos precisam saber. */
  'billing.access': ['owner', 'admin', 'member', 'viewer', 'billing'],
  /** Plano, faturas, contratação e cancelamento. */
  'billing.manage': ['owner', 'billing'],
  'audit.read': ['owner', 'admin'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

/**
 * Regras de mudança de papel e remoção (além de `members.manage`):
 * - só owner atribui ou retira o papel owner;
 * - admin não mexe em owner;
 * - a organização nunca fica sem owner (checado no serviço, que conhece a contagem).
 */
export function canChangeRole(actor: Role, targetCurrent: Role, targetNext: Role): boolean {
  if (!can(actor, 'members.manage')) return false;
  if (actor === 'owner') return true;
  return targetCurrent !== 'owner' && targetNext !== 'owner';
}

export function canRemoveMember(actor: Role, target: Role): boolean {
  if (!can(actor, 'members.manage')) return false;
  return actor === 'owner' || target !== 'owner';
}
