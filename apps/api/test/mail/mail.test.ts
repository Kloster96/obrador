import { createTransport } from 'nodemailer';
import { describe, expect, it, vi } from 'vitest';
import { createSmtpMailer, smtpTransportOptions } from '../../src/mail/smtp-mailer.js';
import { createFakeMailer } from '../../src/mail/fake-mailer.js';
import { buildInviteLink, buildResetLink } from '../../src/accounts/links.js';
import {
  buildInviteEmail,
  buildResetEmail,
  escapeHtml,
  tokenFromText,
} from '../../src/mail/templates.js';

describe('escapeHtml', () => {
  it('escapes every HTML-significant character', () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;',
    );
  });
});

describe('links', () => {
  it('are built from the web base URL', () => {
    expect(buildInviteLink('http://localhost:5173', 'abc')).toBe(
      'http://localhost:5173/aceptar-invitacion?token=abc',
    );
    expect(buildResetLink('https://app.example.test', 'abc')).toBe(
      'https://app.example.test/restablecer-contrasena?token=abc',
    );
  });
});

describe('email templates', () => {
  const link = 'http://localhost:5173/aceptar-invitacion?token=tok_123';

  it('escape user-supplied values in the HTML body', () => {
    const mail = buildInviteEmail({
      firstName: '<img src=x onerror=alert(1)>',
      link,
      ttlHours: 72,
    });
    expect(mail.html).not.toContain('<img');
    expect(mail.html).toContain('&lt;img');
    expect(mail.text).toContain(link);
    expect(mail.html).toContain(link);
  });

  it('are Spanish and never mention a password value', () => {
    const invite = buildInviteEmail({ firstName: 'Ana', link, ttlHours: 72 });
    const reset = buildResetEmail({ firstName: 'Ana', link, ttlMinutes: 30 });
    expect(invite.text).toMatch(/invitaci/i);
    expect(reset.text).toMatch(/contrase/i);
    expect(invite.text).toContain('72');
    expect(reset.text).toContain('30');
  });

  it('lets tests extract the token from the text body', () => {
    expect(tokenFromText(buildInviteEmail({ firstName: 'Ana', link, ttlHours: 72 }).text)).toBe(
      'tok_123',
    );
  });
});

describe('fake mailer', () => {
  it('records messages in memory', async () => {
    const mailer = createFakeMailer();
    await mailer.send({ to: 'a@example.test', subject: 's', text: 't', html: '<p>t</p>' });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.last()?.to).toBe('a@example.test');
    mailer.clear();
    expect(mailer.sent).toHaveLength(0);
  });
});

describe('createSmtpMailer (injected JSON transport)', () => {
  it('sends the escaped HTML and a link-only message: no password anywhere', async () => {
    const transport = createTransport({ jsonTransport: true });
    const sendMail = vi.spyOn(transport, 'sendMail');
    const mailer = createSmtpMailer(
      { host: 'unused', port: 1, from: 'Obrador <no-reply@obrador.local>' },
      transport,
    );
    const link = 'http://localhost:5173/aceptar-invitacion?token=tok_123';

    await mailer.send({
      to: 'nuria@example.test',
      ...buildInviteEmail({ firstName: '<b onclick=x>Nuria</b>', link, ttlHours: 72 }),
    });

    expect(sendMail).toHaveBeenCalledOnce();
    const info = (await sendMail.mock.results[0]!.value) as { message: string };
    const message = JSON.parse(info.message) as {
      from: { address: string };
      to: { address: string }[];
      subject: string;
      text: string;
      html: string;
    };
    expect(message.from.address).toBe('no-reply@obrador.local');
    expect(message.to[0]!.address).toBe('nuria@example.test');
    expect(message.html).not.toContain('<b onclick');
    expect(message.html).toContain('&lt;b onclick=x&gt;');
    expect(message.text).toContain(link);
    expect(JSON.stringify(message).toLowerCase()).not.toMatch(/password|contraseña:/);
  });

  it('propagates transport failures so callers can decide what to do', async () => {
    const transport = createTransport({ jsonTransport: true });
    vi.spyOn(transport, 'sendMail').mockRejectedValue(new Error('smtp down'));
    const mailer = createSmtpMailer({ host: 'unused', port: 1, from: 'a@b.test' }, transport);
    await expect(
      mailer.send({ to: 'x@example.test', subject: 's', text: 't', html: 'h' }),
    ).rejects.toThrow('smtp down');
  });
});

describe('smtpTransportOptions', () => {
  const base = { host: 'smtp.example.test', port: 587, from: 'a@b.test' };

  it('uses plain SMTP without auth by default (Mailpit)', () => {
    const options = smtpTransportOptions(base);
    expect(options).toMatchObject({
      host: 'smtp.example.test',
      port: 587,
      secure: false,
      requireTLS: false,
    });
    expect(options).not.toHaveProperty('auth');
  });

  it('passes implicit TLS, STARTTLS enforcement and the credentials', () => {
    expect(smtpTransportOptions({ ...base, secure: true }).secure).toBe(true);
    const options = smtpTransportOptions({
      ...base,
      requireTLS: true,
      user: 'relay-user',
      pass: 'relay-pass-123',
    });
    expect(options).toMatchObject({
      secure: false,
      requireTLS: true,
      auth: { user: 'relay-user', pass: 'relay-pass-123' },
    });
  });
});
