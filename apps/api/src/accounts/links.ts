/** Links inside emails (and the create-admin output) are always built from WEB_BASE_URL. */
export const buildInviteLink = (webBaseUrl: string, token: string): string =>
  `${webBaseUrl}/aceptar-invitacion?token=${encodeURIComponent(token)}`;

export const buildResetLink = (webBaseUrl: string, token: string): string =>
  `${webBaseUrl}/restablecer-contrasena?token=${encodeURIComponent(token)}`;
