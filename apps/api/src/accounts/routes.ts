import { Router } from 'express';
import {
  acceptInviteBodySchema,
  forgotPasswordBodySchema,
  resetPasswordBodySchema,
  type AcceptInviteBody,
  type ForgotPasswordBody,
  type ResetPasswordBody,
} from '@obrador/shared';
import type { AuthConfig } from '../auth/auth-config.js';
import { clientInfo } from '../http/client-info.js';
import { limiter } from '../http/rate-limit.js';
import { validate } from '../http/validate.js';
import type { AccountService } from './account-service.js';

/**
 * Public account routes (no session: protected by single-use tokens and rate limits).
 * Full paths so the route-enumeration test can read them; each one is in its public allowlist.
 */
export function createAccountRouter(service: AccountService, config: AuthConfig): Router {
  const router = Router();

  router.post(
    '/api/auth/accept-invite',
    limiter(config.rateLimits.acceptInvite),
    validate({ body: acceptInviteBodySchema }),
    async (req, res) => {
      const { token, password } = req.validated.body as AcceptInviteBody;
      await service.acceptInvite(token, password, clientInfo(req));
      // No auto-login: the user signs in with the new password.
      res.status(204).end();
    },
  );

  router.post(
    '/api/auth/forgot-password',
    limiter(config.rateLimits.forgotPassword),
    validate({ body: forgotPasswordBodySchema }),
    async (req, res) => {
      const { email } = req.validated.body as ForgotPasswordBody;
      await service.forgotPassword(email, clientInfo(req));
      res.json({
        message:
          'Si el email corresponde a una cuenta activa, te enviamos un enlace para restablecer la contraseña.',
      });
    },
  );

  router.post(
    '/api/auth/reset-password',
    limiter(config.rateLimits.resetPassword),
    validate({ body: resetPasswordBodySchema }),
    async (req, res) => {
      const { token, password } = req.validated.body as ResetPasswordBody;
      await service.resetPassword(token, password, clientInfo(req));
      res.status(204).end();
    },
  );

  return router;
}
