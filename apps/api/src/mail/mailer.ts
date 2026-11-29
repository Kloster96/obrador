/** Outgoing email behind an interface: SMTP in dev/prod, an in-memory fake in tests. */
export interface Email {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(email: Email): Promise<void>;
}
