import { createTransport, type Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import type { Mailer } from './mailer.js';

export interface SmtpConfig {
  host: string;
  port: number;
  from: string;
  /** Implicit TLS (port 465). Default false. */
  secure?: boolean;
  /** Fail unless the server upgrades with STARTTLS (port 587). Default false. */
  requireTLS?: boolean;
  /** Relay credentials; both or none (validated in config/env.ts). */
  user?: string;
  pass?: string;
}

/**
 * Options for the nodemailer SMTP transport. Development talks to Mailpit on localhost:1025
 * without TLS or auth; production must enable `secure` or `requireTLS` (enforced by the env
 * schema) because invitation and reset emails carry bearer links.
 */
export function smtpTransportOptions(config: SmtpConfig): SMTPTransport.Options {
  return {
    host: config.host,
    port: config.port,
    secure: config.secure ?? false,
    requireTLS: config.requireTLS ?? false,
    ...(config.user !== undefined && config.pass !== undefined
      ? { auth: { user: config.user, pass: config.pass } }
      : {}),
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 10_000,
  };
}

export function createSmtpMailer(
  config: SmtpConfig,
  /** Tests inject a stream/JSON transport so no network is needed. */
  transport: Transporter = createTransport(smtpTransportOptions(config)),
): Mailer {
  const { from } = config;
  return {
    async send({ to, subject, text, html }) {
      await transport.sendMail({ from, to, subject, text, html });
    },
  };
}
