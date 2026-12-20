import { z } from 'zod';

export const roleSchema = z.enum(['owner', 'admin', 'member', 'viewer', 'billing']);
export type Role = z.infer<typeof roleSchema>;
/** Papéis que podem ser atribuídos por convite (owner só por transferência). */
export const invitableRoleSchema = z.enum(['admin', 'member', 'viewer', 'billing']);
export type InvitableRole = z.infer<typeof invitableRoleSchema>;

export const organizationSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  status: z.enum(['active', 'suspended', 'closed']),
  createdAt: z.string(),
});
export type Organization = z.infer<typeof organizationSchema>;

const orgName = z.string().trim().min(2, 'mínimo de 2 caracteres').max(80);

export const createOrganizationRequestSchema = z.object({
  name: orgName,
  /** Opcional: gerado a partir do nome se ausente. */
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/,
      'use 3 a 40 letras minúsculas, números ou hífen',
    )
    .optional(),
});
export type CreateOrganizationRequest = z.infer<typeof createOrganizationRequestSchema>;

export const updateOrganizationRequestSchema = z.object({ name: orgName });
export type UpdateOrganizationRequest = z.infer<typeof updateOrganizationRequestSchema>;

/** Encerramento (E01-23): o owner digita o nome da organização para confirmar. */
export const closeOrganizationRequestSchema = z.object({ confirmName: z.string().trim().max(80) });
export type CloseOrganizationRequest = z.infer<typeof closeOrganizationRequestSchema>;

export const closedOrganizationSchema = z.object({
  organization: organizationSchema,
  closedAt: z.string(),
  /** A partir desta data os dados são apagados de vez; até lá o owner pode reabrir. */
  purgeAfter: z.string(),
});
export type ClosedOrganization = z.infer<typeof closedOrganizationSchema>;

export const listClosedOrganizationsResponseSchema = z.object({
  items: z.array(closedOrganizationSchema),
});
export type ListClosedOrganizationsResponse = z.infer<typeof listClosedOrganizationsResponseSchema>;

export const organizationWithRoleSchema = z.object({
  organization: organizationSchema,
  role: roleSchema,
});
export type OrganizationWithRole = z.infer<typeof organizationWithRoleSchema>;

export const memberSchema = z.object({
  membershipId: z.string().uuid(),
  user: z.object({ id: z.string().uuid(), name: z.string(), email: z.string() }),
  role: roleSchema,
  joinedAt: z.string(),
});
export type Member = z.infer<typeof memberSchema>;

export const updateMemberRequestSchema = z.object({ role: roleSchema });
export type UpdateMemberRequest = z.infer<typeof updateMemberRequestSchema>;

export const createInvitationRequestSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: invitableRoleSchema,
});
export type CreateInvitationRequest = z.infer<typeof createInvitationRequestSchema>;

export const invitationSchema = z.object({
  id: z.string().uuid(),
  email: z.string(),
  role: invitableRoleSchema,
  expiresAt: z.string(),
  createdAt: z.string(),
});
export type Invitation = z.infer<typeof invitationSchema>;

export const acceptInvitationRequestSchema = z.object({ token: z.string().min(20).max(200) });
export type AcceptInvitationRequest = z.infer<typeof acceptInvitationRequestSchema>;

export const auditLogEntrySchema = z.object({
  id: z.string().uuid(),
  actorType: z.string(),
  actorId: z.string().nullable(),
  action: z.string(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  occurredAt: z.string(),
});
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;

/** Paginação por cursor (o cursor é opaco para o cliente). */
export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type PageQuery = z.infer<typeof pageQuerySchema>;
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
