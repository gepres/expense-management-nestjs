/**
 * Endpoint HTTP para disparar el procesamiento de programados desde un
 * scheduler externo (GitHub Actions, Cloud Scheduler, etc.).
 *
 * Necesario en Vercel (serverless) porque `@nestjs/schedule` no mantiene
 * un proceso vivo entre requests, por lo que el `@Cron` interno no dispara.
 * El temporizador local solo se habilita con PROGRAMADOS_CRON_LOCAL.
 *
 * Cloud Scheduler usa OIDC. CRON_SECRET se conserva para la recuperación manual.
 * NO usa `FirebaseAuthGuard` porque el caller es un scheduler, no un usuario.
 */

import {
  Controller,
  Headers,
  HttpCode,
  ServiceUnavailableException,
  Logger,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';
import { ApiExcludeController } from '@nestjs/swagger';
import { ProgramadosCron, type Resumen } from './programados.cron';

@ApiExcludeController()
@Controller('programados/cron')
export class ProgramadosCronController {
  private readonly logger = new Logger(ProgramadosCronController.name);

  private readonly google = new OAuth2Client();

  constructor(
    private readonly cron: ProgramadosCron,
    private readonly config: ConfigService,
  ) {}

  @Post('run')
  @HttpCode(200)
  async run(@Headers('authorization') authorization?: string): Promise<{
    ok: true;
    startedAt: string;
    finishedAt: string;
    resumen: Resumen;
  }> {
    if (!(await this.autorizado(authorization))) {
      throw new UnauthorizedException();
    }

    const startedAt = new Date().toISOString();
    this.logger.log(`Trigger HTTP de cron recibido (startedAt=${startedAt})`);
    const resumen = await this.cron.procesarPendientes();
    const finishedAt = new Date().toISOString();
    this.logger.log(
      `Trigger HTTP de cron completado (finishedAt=${finishedAt})`,
    );

    if (resumen.errores || resumen.reintento || resumen.pausada) {
      throw new ServiceUnavailableException({
        ok: false,
        startedAt,
        finishedAt,
        resumen,
      });
    }
    return { ok: true, startedAt, finishedAt, resumen };
  }

  private async autorizado(header?: string): Promise<boolean> {
    if (!header?.startsWith('Bearer ')) return false;
    const token = header.slice(7);
    const secret = this.config.get<string>('CRON_SECRET');
    if (secret && token === secret) return true;

    const audience = this.config.get<string>('PROGRAMADOS_OIDC_AUDIENCE');
    const subject = this.config.get<string>('PROGRAMADOS_OIDC_SUBJECT');
    if (!audience || !subject || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
      return false;
    }
    try {
      // La biblioteca comprueba firma de Google, emisor, audiencia y vigencia.
      const ticket = await this.google.verifyIdToken({
        idToken: token,
        audience,
      });
      const payload = ticket.getPayload();
      return payload?.sub === subject && payload.email_verified === true;
    } catch {
      return false;
    }
  }
}
