type J = any;

export interface SlackOptions {
  botToken: string;
  appToken: string;
  base?: string;
  fetch?: typeof fetch;
}

export class SlackError extends Error {
  readonly code: string;
  constructor(method: string, code: string) {
    super(`Slack ${method} answered ${code}`);
    this.code = code;
  }
}

export interface SlackFile { id: string; name: string; size: number; user: string; url: string }

export const SLACK_FILE_HOST = 'files.slack.com';

export function slackFileUrl(u: unknown, first = true): URL | null {
  if (typeof u !== 'string') return null;
  let url: URL;
  try { url = new URL(u); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  return host === SLACK_FILE_HOST || (!first && host.endsWith('.slack.com')) ? url : null;
}

export interface Slack {
  authTest(): Promise<{ userId: string; teamId: string; botId: string }>;
  openSocket(): Promise<string>;
  post(m: { channel: string; text: string; thread_ts?: string }): Promise<string>;
  ephemeral(m: { channel: string; user: string; text: string; thread_ts?: string }): Promise<void>;
  permalink(channel: string, ts: string): Promise<string | null>;
  fileInfo(id: string): Promise<SlackFile>;
  download(url: string, maxBytes: number): Promise<Buffer>;
}

export class SlackApi implements Slack {
  private readonly o: Required<Omit<SlackOptions, 'fetch'>> & { fetch: typeof fetch };
  constructor(o: SlackOptions) {
    this.o = { base: 'https://slack.com/api', fetch, ...o } as SlackApi['o'];
  }

  private async send(method: string, body: Record<string, unknown>, token: 'bot' | 'app' = 'bot', form = false): Promise<J> {
    const auth = token === 'bot' ? this.o.botToken : this.o.appToken;
    const res = await this.o.fetch(`${this.o.base}/${method}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${auth}`, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8' },
      body: form ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString() : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => null)) as J;
    if (!json?.ok) throw new SlackError(method, String(json?.error ?? `HTTP ${res.status}`));
    return json;
  }

  async authTest(): Promise<{ userId: string; teamId: string; botId: string }> {
    const j = await this.send('auth.test', {});
    return { userId: String(j.user_id), teamId: String(j.team_id), botId: String(j.bot_id ?? '') };
  }

  async openSocket(): Promise<string> {
    return String((await this.send('apps.connections.open', {}, 'app')).url);
  }

  async post(m: { channel: string; text: string; thread_ts?: string }): Promise<string> {
    return String((await this.send('chat.postMessage', { ...m, unfurl_links: false, unfurl_media: false })).ts);
  }

  async ephemeral(m: { channel: string; user: string; text: string; thread_ts?: string }): Promise<void> {
    await this.send('chat.postEphemeral', m);
  }

  async permalink(channel: string, ts: string): Promise<string | null> {
    try {
      const j = await this.send('chat.getPermalink', { channel, message_ts: ts }, 'bot', true);
      return typeof j.permalink === 'string' && j.permalink.startsWith('https://') ? j.permalink : null;
    } catch {
      return null;
    }
  }

  async fileInfo(id: string): Promise<SlackFile> {
    const f = (await this.send('files.info', { file: id }, 'bot', true)).file ?? {};
    return { id: String(f.id ?? ''), name: String(f.name ?? ''), size: Number(f.size), user: String(f.user ?? ''), url: String(f.url_private_download ?? f.url_private ?? '') };
  }

  async download(url: string, maxBytes: number): Promise<Buffer> {
    let at = slackFileUrl(url);
    for (let hop = 0; at && hop < 4; hop++) {
      const res = await this.o.fetch(at, { headers: at.hostname === SLACK_FILE_HOST ? { authorization: `Bearer ${this.o.botToken}` } : {}, redirect: 'manual', signal: AbortSignal.timeout(120_000) });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        at = slackFileUrl(new URL(res.headers.get('location') ?? '', at).toString(), false);
        continue;
      }
      if (res.status !== 200 || !res.body) throw new SlackError('file download', `HTTP ${res.status}`);
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) { await res.body.cancel(); throw new SlackError('file download', `a file over ${maxBytes} bytes`); }
      const parts: Buffer[] = [];
      let n = 0;
      for await (const chunk of res.body) {
        n += chunk.length;
        if (n > maxBytes) throw new SlackError('file download', `a file over ${maxBytes} bytes`);
        parts.push(Buffer.from(chunk));
      }
      return Buffer.concat(parts);
    }
    throw new SlackError('file download', 'an address outside Slack\'s file host');
  }
}
