import {
  type AcceptInvitationRequest,
  acceptInvitationRequestSchema,
  type CloseOrganizationRequest,
  closeOrganizationRequestSchema,
  type CreateInvitationRequest,
  createInvitationRequestSchema,
  type CreateOrganizationRequest,
  createOrganizationRequestSchema,
  type PageQuery,
  pageQuerySchema,
  type UpdateMemberRequest,
  updateMemberRequestSchema,
  type UpdateOrganizationRequest,
  updateOrganizationRequestSchema,
} from '@advisor/contracts';
import type { Actor, OrganizationsService } from '@advisor/organizations';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { requestMeta } from '../auth/auth.controller';
import { type AuthContext, CurrentAuth, Public, SkipCsrf } from '../auth/guards';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { ORGS_SERVICE } from '../tokens';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from './tenant.guard';

const actorOf = (auth: AuthContext, t: TenantContextHttp): Actor => ({
  userId: auth.userId,
  orgId: t.orgId,
  role: t.role,
});

/** Rotas sem organização na URL (lista e criação). */
@Controller('api/v1/orgs')
export class OrgsRootController {
  constructor(@Inject(ORGS_SERVICE) private readonly orgs: OrganizationsService) {}

  @Get()
  async list(@CurrentAuth() auth: AuthContext) {
    return { items: await this.orgs.listForUser(auth.userId) };
  }

  @Post()
  @RateLimit({ name: 'orgs-create', limit: 10, windowSec: 3600 })
  create(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(createOrganizationRequestSchema)) body: CreateOrganizationRequest,
    @Req() req: Request,
  ) {
    return this.orgs.create(auth.userId, body, requestMeta(req));
  }
}

/**
 * Organizações encerradas ainda dentro do prazo (E01-23). Fora de /orgs/:orgId porque o
 * TenantGuard só aceita organização ativa; aqui o serviço confere que o usuário é owner.
 */
@Controller('api/v1/closed-orgs')
export class ClosedOrgsController {
  constructor(@Inject(ORGS_SERVICE) private readonly orgs: OrganizationsService) {}

  @Get()
  async list(@CurrentAuth() auth: AuthContext) {
    return { items: await this.orgs.listClosedForUser(auth.userId) };
  }

  @Post(':orgId/reopen')
  @HttpCode(200)
  reopen(@CurrentAuth() auth: AuthContext, @Param('orgId') orgId: string, @Req() req: Request) {
    return this.orgs.reopen(auth.userId, orgId, requestMeta(req));
  }
}

/** Rotas de uma organização: TenantGuard + @Can em todas. */
@Controller('api/v1/orgs/:orgId')
@UseGuards(TenantGuard)
export class OrgController {
  constructor(@Inject(ORGS_SERVICE) private readonly orgs: OrganizationsService) {}

  @Get()
  @Can('org.read')
  get(@CurrentAuth() auth: AuthContext, @CurrentTenant() t: TenantContextHttp) {
    return this.orgs.get(actorOf(auth, t));
  }

  @Patch()
  @Can('org.update')
  async update(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(updateOrganizationRequestSchema)) body: UpdateOrganizationRequest,
    @Req() req: Request,
  ) {
    return { organization: await this.orgs.update(actorOf(auth, t), body, requestMeta(req)) };
  }

  /** Encerra a organização (só owner, digitando o nome). Dados apagados após 30 dias. */
  @Post('close')
  @HttpCode(200)
  @Can('org.close')
  close(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(closeOrganizationRequestSchema)) body: CloseOrganizationRequest,
    @Req() req: Request,
  ) {
    return this.orgs.close(actorOf(auth, t), body, requestMeta(req));
  }

  @Get('members')
  @Can('members.read')
  members(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Query(new ZodPipe(pageQuerySchema)) q: PageQuery,
  ) {
    return this.orgs.listMembers(actorOf(auth, t), q);
  }

  @Patch('members/:membershipId')
  @Can('members.manage')
  async changeRole(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('membershipId') membershipId: string,
    @Body(new ZodPipe(updateMemberRequestSchema)) body: UpdateMemberRequest,
    @Req() req: Request,
  ) {
    return {
      member: await this.orgs.changeMemberRole(
        actorOf(auth, t),
        membershipId,
        body.role,
        requestMeta(req),
      ),
    };
  }

  @Delete('members/:membershipId')
  @Can('members.manage')
  @HttpCode(204)
  async remove(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('membershipId') membershipId: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.orgs.removeMember(actorOf(auth, t), membershipId, requestMeta(req));
  }

  @Get('invitations')
  @Can('members.manage')
  async invitations(@CurrentAuth() auth: AuthContext, @CurrentTenant() t: TenantContextHttp) {
    return { items: await this.orgs.listInvitations(actorOf(auth, t)) };
  }

  @Post('invitations')
  @Can('members.manage')
  @RateLimit({ name: 'orgs-invite', limit: 30, windowSec: 3600 })
  async invite(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(createInvitationRequestSchema)) body: CreateInvitationRequest,
    @Req() req: Request,
  ) {
    return {
      invitation: await this.orgs.createInvitation(actorOf(auth, t), body, requestMeta(req)),
    };
  }

  @Delete('invitations/:invitationId')
  @Can('members.manage')
  @HttpCode(204)
  async revoke(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('invitationId') invitationId: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.orgs.revokeInvitation(actorOf(auth, t), invitationId, requestMeta(req));
  }

  @Get('audit-logs')
  @Can('audit.read')
  audit(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Query(new ZodPipe(pageQuerySchema)) q: PageQuery,
  ) {
    return this.orgs.listAuditLogs(actorOf(auth, t), q);
  }
}

@Controller('api/v1/invitations')
export class InvitationsController {
  constructor(@Inject(ORGS_SERVICE) private readonly orgs: OrganizationsService) {}

  /** Público: quem foi convidado pode ainda não ter conta. O token vai no corpo, não na URL. */
  @Post('preview')
  @Public()
  @SkipCsrf()
  @HttpCode(200)
  @RateLimit({ name: 'invitations-preview', limit: 20, windowSec: 60 })
  preview(@Body(new ZodPipe(acceptInvitationRequestSchema)) body: AcceptInvitationRequest) {
    return this.orgs.previewInvitation(body.token);
  }

  @Post('accept')
  @HttpCode(200)
  @RateLimit({ name: 'invitations-accept', limit: 10, windowSec: 60 })
  accept(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(acceptInvitationRequestSchema)) body: AcceptInvitationRequest,
    @Req() req: Request,
  ) {
    return this.orgs.acceptInvitation(auth.userId, body.token, requestMeta(req));
  }
}
