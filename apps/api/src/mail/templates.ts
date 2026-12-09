import type { Email } from './mailer.js';

type Body = Omit<Email, 'to'>;

/** Escapes every value that ends up inside HTML. Names come from users: never trust them. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const wrap = (paragraphs: string[], link: string): string =>
  `<div>${paragraphs.map((p) => `<p>${p}</p>`).join('')}<p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p></div>`;

/** Emails never carry a password: only a single-use link. */
export function buildInviteEmail(input: {
  firstName: string;
  link: string;
  ttlHours: number;
}): Body {
  const intro =
    'Te invitaron a Obrador. Para activar tu cuenta y elegir tu contraseña, usá este enlace:';
  const outro = `El enlace se puede usar una sola vez y vence en ${input.ttlHours} horas. Si no esperabas esta invitación, ignorá este mensaje.`;
  return {
    subject: 'Tu invitación a Obrador',
    text: `Hola ${input.firstName},\n\n${intro}\n\n${input.link}\n\n${outro}\n`,
    html: wrap([`Hola ${escapeHtml(input.firstName)},`, intro, outro], input.link),
  };
}

export function buildResetEmail(input: {
  firstName: string;
  link: string;
  ttlMinutes: number;
}): Body {
  const intro = 'Recibimos un pedido para restablecer tu contraseña de Obrador. Usá este enlace:';
  const outro = `El enlace se puede usar una sola vez y vence en ${input.ttlMinutes} minutos. Si no lo pediste vos, ignorá este mensaje: tu contraseña actual sigue funcionando.`;
  return {
    subject: 'Restablecé tu contraseña de Obrador',
    text: `Hola ${input.firstName},\n\n${intro}\n\n${input.link}\n\n${outro}\n`,
    html: wrap([`Hola ${escapeHtml(input.firstName)},`, intro, outro], input.link),
  };
}

/** Test helper: pulls the raw token out of the link in a text body. */
export function tokenFromText(text: string): string | undefined {
  return /[?&]token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
}
