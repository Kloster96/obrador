import { createTransport, type Transporter } from 'nodemailer';
import type { Mailer } from './mailer.js';

export interface SmtpConfig {
  host: string;
  port: number;
  from: string;
}

/** SMTP implementation (Mailpit on localhost:1025 in development; no auth, no TLS there). */
export function createSmtpMailer(
  { host, port, from }: SmtpConfig,
  /** Tests inject a stream/JSON transport so no network is needed. */
  transport: Transporter = createTransport({
    host,
    port,
    secure: false,
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 10_000,
  }),
): Mailer {
  return {
    async send({ to, subject, text, html }) {
      await transport.sendMail({ from, to, subject, text, html });
    },
  };
}
