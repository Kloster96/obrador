import type { Email, Mailer } from './mailer.js';

export interface FakeMailer extends Mailer {
  readonly sent: Email[];
  last(): Email | undefined;
  clear(): void;
}

/** In-memory mailer for tests: tokens are read from here, never from logs. */
export function createFakeMailer(): FakeMailer {
  const sent: Email[] = [];
  return {
    sent,
    async send(email) {
      sent.push(email);
    },
    last: () => sent.at(-1),
    clear: () => {
      sent.length = 0;
    },
  };
}
