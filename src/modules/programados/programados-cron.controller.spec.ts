import type { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import type { ProgramadosCron } from './programados.cron';
import { ProgramadosCronController } from './programados-cron.controller';

const mockVerify = jest.fn();
jest.mock('google-auth-library', () => ({
  OAuth2Client: class {
    verifyIdToken = mockVerify;
  },
}));

describe('Identidad del programador externo', () => {
  const token = 'Bearer firma.de.prueba';
  const audience = 'https://example.test/api/programados/cron/run';
  const subject = '1234';
  const procesarPendientes = jest.fn().mockResolvedValue({
    exitosa: 0,
    omitida: 0,
    saldo_insuficiente: 0,
    pausada: 0,
    reintento: 0,
    errores: 0,
  });
  function controller(oidc = true) {
    const values = {
      CRON_SECRET: 'prueba-local',
      PROGRAMADOS_OIDC_AUDIENCE: oidc ? audience : undefined,
      PROGRAMADOS_OIDC_SUBJECT: oidc ? subject : undefined,
    };
    return new ProgramadosCronController(
      { procesarPendientes } as unknown as ProgramadosCron,
      {
        get: (key: keyof typeof values) => values[key],
      } as unknown as ConfigService,
    );
  }
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerify.mockReset();
  });
  it('comprueba la audiencia y acepta solo la identidad configurada', async () => {
    mockVerify.mockResolvedValue({
      getPayload: () => ({ sub: subject, email_verified: true }),
    });
    expect((await controller().run(token)).ok).toBe(true);
    expect(mockVerify).toHaveBeenCalledWith({
      idToken: 'firma.de.prueba',
      audience,
    });
    expect(procesarPendientes).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['otra', true],
    [subject, false],
  ])(
    'rechaza identidad ajena o no verificada (%s, %s)',
    async (sub, verificado) => {
      mockVerify.mockResolvedValue({
        getPayload: () => ({ sub, email_verified: verificado }),
      });
      await expect(controller().run(token)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(procesarPendientes).not.toHaveBeenCalled();
    },
  );
  it('rechaza si falla la validación de Google', async () => {
    mockVerify.mockRejectedValue(new Error('No válido'));
    await expect(controller().run(token)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(procesarPendientes).not.toHaveBeenCalled();
  });
  it('sin configuración no acepta OIDC ni peticiones sin autenticación', async () => {
    await expect(controller(false).run(token)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(controller().run(undefined)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(mockVerify).not.toHaveBeenCalled();
    expect(procesarPendientes).not.toHaveBeenCalled();
  });
  it('conserva la vía de recuperación manual sin enviar el secreto a Google', async () => {
    await controller().run('Bearer prueba-local');
    expect(mockVerify).not.toHaveBeenCalled();
    expect(procesarPendientes).toHaveBeenCalledTimes(1);
  });
});
