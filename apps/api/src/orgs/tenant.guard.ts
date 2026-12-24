import type { Role } from '@advisor/contracts';
import { can, type OrganizationsService, type Permission } from '@advisor/organizations';
import { AppError } from '@advisor/core';
import { ErrorCodes } from '@advisor/contracts';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ORGS_SERVICE } from '../tokens';

export interface TenantContextHttp {
  orgId: string;
  role: Role;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      tenant?: TenantContextHttp;
    }
  }
}

export const CAN_KEY = 'advisor:can';

/** Permissão exigida na organização da URL (matriz em @advisor/organizations). */
export const Can = (permission: Permission) => SetMetadata(CAN_KEY, permission);

/**
 * Resolve `:orgId` da URL contra a membership do usuário (no servidor, a cada request).
 * Não-membro → 404 (não revela a existência da organização). Membro sem permissão → 403.
 * Rota de organização sem @Can é recusada: esquecer o decorator falha fechado.
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(ORGS_SERVICE) private readonly orgs: Pick<OrganizationsService, 'resolveMembership'>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request>();
    const permission = this.reflector.getAllAndOverride<Permission | undefined>(CAN_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!permission)
      throw new Error(`Rota de organização sem @Can: ${req.method} ${req.route?.path}`);
    if (!req.auth)
      throw new AppError('unauthenticated', ErrorCodes.AUTH_UNAUTHENTICATED, 'Não autenticado.');
    const orgId = req.params.orgId;
    if (typeof orgId !== 'string')
      throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Organização não encontrada.');
    const role = await this.orgs.resolveMembership(req.auth.userId, orgId);
    if (!can(role, permission)) {
      throw new AppError(
        'forbidden',
        ErrorCodes.ORG_FORBIDDEN,
        'Seu papel nesta organização não permite esta ação.',
      );
    }
    req.tenant = { orgId, role };
    return true;
  }
}

export const CurrentTenant = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): TenantContextHttp => {
    const tenant = ctx.switchToHttp().getRequest<Request>().tenant;
    if (!tenant) throw new Error('CurrentTenant usado fora de rota com TenantGuard');
    return tenant;
  },
);
