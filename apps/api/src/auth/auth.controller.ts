import { isIP } from 'node:net';
import type { AuthService, RequestMeta } from '@advisor/auth';
import {
  ErrorCodes,
  forgotPasswordRequestSchema,
  loginRequestSchema,
  registerRequestSchema,
  resetPasswordRequestSchema,
  verifyEmailRequestSchema,
  type ForgotPasswordRequest,
  type LoginRequest,
  type MeResponse,
  type RegisterRequest,
  type ResetPasswordRequest,
  type User,
  type VerifyEmailRequest,
} from '@advisor/contracts';
import { AppError, type Clock } from '@advisor/core';
import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { ApiConfig } from '../config';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { AUTH_SERVICE, CLOCK, CONFIG } from '../tokens';
import { COOKIE_REFRESH, clearSessionCookies, setSessionCookies } from './cookies';
import { type AuthContext, CurrentAuth, Public, SkipCsrf } from './guards';

export function requestMeta(req: Request): RequestMeta {
  return {
    requestId: req.requestId,
    ...(isIP(req.clientIp) ? { ip: req.clientIp } : {}),
    ...(req.header('user-agent') ? { userAgent: req.header('user-agent') } : {}),
  };
}

/** "auto": Secure só quando o proxy confiável informa HTTPS (req.secure respeita o trust proxy). */
function cookieSecure(config: ApiConfig, req: Request): boolean {
  return config.COOKIE_SECURE === 'auto' ? req.secure : config.COOKIE_SECURE;
}

@Controller('api/v1/auth')
export class AuthController {
  constructor(
    @Inject(AUTH_SERVICE) private readonly auth: AuthService,
    @Inject(CONFIG) private readonly config: ApiConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Post('register')
  @Public()
  @SkipCsrf()
  @HttpCode(202)
  @RateLimit({ name: 'auth-register', limit: 5, windowSec: 60 })
  async register(
    @Body(new ZodPipe(registerRequestSchema)) body: RegisterRequest,
    @Req() req: Request,
  ): Promise<{ status: 'pending_verification' }> {
    await this.auth.register(body, requestMeta(req));
    return { status: 'pending_verification' };
  }

  /** Sempre 202: não revela se o e-mail tem conta. */
  @Post('password/forgot')
  @Public()
  @SkipCsrf()
  @HttpCode(202)
  @RateLimit({ name: 'auth-password-forgot', limit: 5, windowSec: 60 })
  async forgotPassword(
    @Body(new ZodPipe(forgotPasswordRequestSchema)) body: ForgotPasswordRequest,
    @Req() req: Request,
  ): Promise<{ status: 'reset_requested' }> {
    await this.auth.requestPasswordReset(body, requestMeta(req));
    return { status: 'reset_requested' };
  }

  /** Troca a senha e encerra todas as sessões; os cookies deste navegador também são apagados. */
  @Post('password/reset')
  @Public()
  @SkipCsrf()
  @HttpCode(204)
  @RateLimit({ name: 'auth-password-reset', limit: 10, windowSec: 60 })
  async resetPassword(
    @Body(new ZodPipe(resetPasswordRequestSchema)) body: ResetPasswordRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.resetPassword(body, requestMeta(req));
    clearSessionCookies(res, cookieSecure(this.config, req));
  }

  @Post('verify-email')
  @Public()
  @SkipCsrf()
  @HttpCode(204)
  @RateLimit({ name: 'auth-verify', limit: 10, windowSec: 60 })
  async verifyEmail(
    @Body(new ZodPipe(verifyEmailRequestSchema)) body: VerifyEmailRequest,
    @Req() req: Request,
  ): Promise<void> {
    await this.auth.verifyEmail(body.token, requestMeta(req));
  }

  @Post('login')
  @Public()
  @SkipCsrf()
  @HttpCode(200)
  @RateLimit({ name: 'auth-login', limit: 10, windowSec: 60 })
  async login(
    @Body(new ZodPipe(loginRequestSchema)) body: LoginRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ user: User }> {
    const session = await this.auth.login(body, requestMeta(req));
    setSessionCookies(res, session, cookieSecure(this.config, req), this.clock.now());
    return { user: session.user };
  }

  @Post('refresh')
  @Public()
  @HttpCode(204)
  @RateLimit({ name: 'auth-refresh', limit: 30, windowSec: 60 })
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const token = (req.cookies as Record<string, string | undefined>)[COOKIE_REFRESH];
    if (!token)
      throw new AppError('unauthenticated', ErrorCodes.AUTH_UNAUTHENTICATED, 'Não autenticado.');
    try {
      const session = await this.auth.refresh(token, requestMeta(req));
      setSessionCookies(res, session, cookieSecure(this.config, req), this.clock.now());
    } catch (err) {
      clearSessionCookies(res, cookieSecure(this.config, req));
      throw err;
    }
  }

  @Post('logout')
  @HttpCode(204)
  async logout(
    @CurrentAuth() auth: AuthContext,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.logout(auth.sessionId, auth.userId, requestMeta(req));
    clearSessionCookies(res, cookieSecure(this.config, req));
  }
}

@Controller('api/v1/me')
export class MeController {
  constructor(@Inject(AUTH_SERVICE) private readonly auth: AuthService) {}

  @Get()
  me(@CurrentAuth() auth: AuthContext): Promise<MeResponse> {
    return this.auth.me(auth.userId);
  }
}
