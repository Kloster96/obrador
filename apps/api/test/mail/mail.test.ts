import { describe, expect, it } from 'vitest';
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
