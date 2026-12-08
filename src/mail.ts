// Outgoing email through Amazon SES (API v2, SendEmail), signed with AWS Signature Version 4. No npm packages.
// Configured by SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY and MAIL_FROM (an address on a domain verified
// in SES, e.g. alerts@ordixit.com). Without them, mail is off and callers skip sending.
import { createHash, createHmac } from 'node:crypto';

export interface Mail { to: string; subject: string; text: string; html: string; fromName?: string; replyTo?: string | null; attachments?: { name: string; type: string; data: Buffer }[] }
export type Mailer = { enabled: boolean; send(m: Mail): Promise<void> };
export interface SesConfig { region: string; accessKeyId: string; secretAccessKey: string; from: string }

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();

/** SigV4 headers for one request (exported for tests). */
export function signV4(o: { method: string; host: string; path: string; body: string; region: string; service: string; accessKeyId: string; secretAccessKey: string; now?: Date }) {
  const t = (o.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, ''), day = t.slice(0, 8);
  const payload = sha(o.body);
  const headers: Record<string, string> = { 'content-type': 'application/json', host: o.host, 'x-amz-content-sha256': payload, 'x-amz-date': t };
  const names = Object.keys(headers).sort();
  const canonical = [o.method, o.path, '', ...names.map(n => `${n}:${headers[n]}`), '', names.join(';'), payload].join('\n');
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', t, scope, sha(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, day), o.region), o.service), 'aws4_request');
  const sig = createHmac('sha256', key).update(toSign).digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}` };
}

const header = (s: string) => s.replace(/[\r\n"<>]/g, ' ').trim().slice(0, 80);
const b64lines = (b: Buffer) => b.toString('base64').replace(/.{76}/g, '$&\r\n');
const encWord = (s: string) => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`;
/** A MIME message with text, HTML and attachments (for SES raw content). Exported for tests. */
export function mime(from: string, m: Mail, boundary = `ordix-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`): string {
  const alt = `${boundary}-alt`;
  const lines = [`From: ${from}`, `To: ${m.to}`, ...(m.replyTo ? [`Reply-To: ${m.replyTo}`] : []), `Subject: ${encWord(m.subject.replace(/[\r\n]/g, ' ').slice(0, 200))}`, 'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`, '', `--${boundary}`, `Content-Type: multipart/alternative; boundary="${alt}"`, '',
    `--${alt}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(Buffer.from(m.text)),
    `--${alt}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(Buffer.from(m.html)), `--${alt}--`];
  for (const a of m.attachments ?? []) {
    const name = a.name.replace(/[^\w .()-]/g, '_').slice(0, 100);
    lines.push(`--${boundary}`, `Content-Type: ${a.type}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, 'Content-Transfer-Encoding: base64', '', b64lines(a.data));
  }
  lines.push(`--${boundary}--`, '');
  return lines.join('\r\n');
}

export function createSesMailer(cfg: SesConfig | null, fetchFn: typeof fetch = fetch): Mailer {
  if (!cfg) return { enabled: false, async send() { throw new Error('Email isn’t set up'); } };
  const host = `email.${cfg.region}.amazonaws.com`, path = '/v2/email/outbound-emails';
  return {
    enabled: true,
    async send(m) {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m.to)) throw new Error('Bad address');
      const from = m.fromName ? `"${header(m.fromName)}" <${cfg.from}>` : cfg.from;
      if (m.replyTo && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m.replyTo)) m = { ...m, replyTo: null };
      const body = m.attachments?.length ? JSON.stringify({ Content: { Raw: { Data: Buffer.from(mime(from, m)).toString('base64') } } }) : JSON.stringify({
        FromEmailAddress: from,
        Destination: { ToAddresses: [m.to] },
        ...(m.replyTo ? { ReplyToAddresses: [m.replyTo] } : {}),
        Content: { Simple: { Subject: { Data: m.subject.replace(/[\r\n]/g, ' ').slice(0, 200), Charset: 'UTF-8' },
          Body: { Text: { Data: m.text, Charset: 'UTF-8' }, Html: { Data: m.html, Charset: 'UTF-8' } } } },
      });
      const headers = signV4({ method: 'POST', host, path, body, region: cfg.region, service: 'ses', accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey });
      const r = await fetchFn(`https://${host}${path}`, { method: 'POST', headers, body, redirect: 'error' });
      if (!r.ok) { const d: any = await r.json().catch(() => ({})); throw new Error(`SES ${r.status}${d?.message ? `: ${String(d.message).slice(0, 200)}` : ''}`); }
    },
  };
}

export function sesFromEnv(env: NodeJS.ProcessEnv): SesConfig | null {
  const { SES_REGION: region, SES_ACCESS_KEY_ID: accessKeyId, SES_SECRET_ACCESS_KEY: secretAccessKey, MAIL_FROM: from } = env;
  return region && accessKeyId && secretAccessKey && from ? { region, accessKeyId, secretAccessKey, from } : null;
}
