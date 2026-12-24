import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ErrorCodes } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public, SkipCsrf } from '../auth/guards';
import type { ApiConfig } from '../config';
import { RateLimit } from '../http/rate-limit';
import { CONFIG } from '../tokens';

/** Scripts obrigatórios para ligar o instalador (D-15). */
export const INSTALLER_FILES = ['install.sh', 'install.ps1'] as const;
/** O que a plataforma serve. Nomes fixos: nada da requisição entra no caminho. */
type InstallerFile = (typeof INSTALLER_FILES)[number] | 'install.sh.asc';

/** Scripts que a release publicada tem: numa release só Linux, não há install.ps1. */
export function installerFilesFor(config: ApiConfig): readonly (typeof INSTALLER_FILES)[number][] {
  return config.AGENT_INSTALLER_TARGETS === 'linux' ? ['install.sh'] : INSTALLER_FILES;
}

/**
 * Com `AGENT_INSTALLER_AVAILABLE=true` e os scripts servidos aqui (sem `AGENT_INSTALL_BASE_URL`),
 * a API não sobe sem os dois arquivos: o app mostraria um comando que dá 404.
 */
export function assertInstallersPresent(config: ApiConfig): void {
  if (!config.AGENT_INSTALLER_AVAILABLE || config.AGENT_INSTALL_BASE_URL) return;
  const dir = config.AGENT_INSTALLER_DIR;
  const files = installerFilesFor(config);
  const missing = dir ? files.filter((f) => !existsSync(join(dir, f))) : files;
  if (missing.length > 0) {
    throw new Error(
      `AGENT_INSTALLER_AVAILABLE=true, mas faltam ${missing.join(', ')} em AGENT_INSTALLER_DIR (${dir ?? 'não definido'})`,
    );
  }
}

/**
 * `GET /agent/install.sh`, `/agent/install.ps1` e `/agent/install.sh.asc` (D-15): os scripts
 * saem do domínio da plataforma; os binários, do GitHub Releases. Os arquivos vêm da árvore gerada por
 * `build-release.sh layout` a partir do build assinado, num diretório só de leitura
 * (`AGENT_INSTALLER_DIR`), e são entregues byte a byte (install.sh.asc e Authenticode continuam
 * valendo). Sem o diretório ou sem o arquivo: 404. Numa release só Linux
 * (`AGENT_INSTALLER_TARGETS=linux`), install.ps1 responde 404 mesmo que haja um arquivo antigo no
 * diretório: o Windows ainda não foi publicado.
 */
@Controller('agent')
@Public()
@SkipCsrf()
@RateLimit({ name: 'agent-installer', limit: 60, windowSec: 60 })
export class AgentInstallerController {
  constructor(@Inject(CONFIG) private readonly config: ApiConfig) {}

  @Get('install.sh')
  installSh(@Res() res: Response): Promise<void> {
    return this.send(res, 'install.sh');
  }

  @Get('install.ps1')
  installPs1(@Res() res: Response): Promise<void> {
    return this.send(res, 'install.ps1');
  }

  /** Assinatura OpenPGP do install.sh, para quem baixa e confere antes de rodar (gpg --verify). */
  @Get('install.sh.asc')
  installShAsc(@Res() res: Response): Promise<void> {
    return this.send(res, 'install.sh.asc');
  }

  private async send(res: Response, file: InstallerFile): Promise<void> {
    const dir = this.config.AGENT_INSTALLER_DIR;
    let body: Buffer;
    try {
      if (!dir) throw new Error('sem diretório');
      if (file === 'install.ps1' && this.config.AGENT_INSTALLER_TARGETS === 'linux') {
        throw new Error('release só Linux');
      }
      body = await readFile(join(dir, file));
    } catch {
      throw new AppError(
        'not_found',
        ErrorCodes.NOT_FOUND,
        'Instalador do agente ainda não publicado nesta plataforma.',
      );
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(body);
  }
}
