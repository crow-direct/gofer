// From rafaeldavid/crow-slack-app src/slack.ts at ea10242, cut to the calls Gofer makes, plus chat.getPermalink.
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

export interface Slack {
  authTest(): Promise<{ userId: string; teamId: string; botId: string }>;
  openSocket(): Promise<string>;
  post(m: { channel: string; text: string; thread_ts?: string }): Promise<string>;
  ephemeral(m: { channel: string; user: string; text: string; thread_ts?: string }): Promise<void>;
  permalink(channel: string, ts: string): Promise<string | null>;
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
}
