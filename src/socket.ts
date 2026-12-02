// Copied from rafaeldavid/crow-slack-app src/socket.ts at ea10242. Keep in step with that file.
import type { SlackApi } from './slack.ts';

type J = any;

export interface SocketOptions {
  signal: AbortSignal;
  log?: (line: string) => void;
  retryMs?: number;
}

export async function runSocket(api: Pick<SlackApi, 'openSocket'>, onEnvelope: (env: J) => Promise<void>, o: SocketOptions): Promise<void> {
  const log = o.log ?? (() => {});
  while (!o.signal.aborted) {
    let url: string;
    try {
      url = await api.openSocket();
    } catch (e) {
      log(`socket: could not open a connection: ${(e as Error).message}`);
      await pause(o.retryMs ?? 5000, o.signal);
      continue;
    }
    await new Promise<void>((done) => {
      const ws = new WebSocket(url);
      const stop = () => ws.close();
      o.signal.addEventListener('abort', stop, { once: true });
      ws.addEventListener('message', (m) => {
        let env: J;
        try { env = JSON.parse(String(m.data)); } catch { return; }
        if (env?.type === 'hello') { log('socket: connected'); return; }
        if (env?.type === 'disconnect') { log(`socket: Slack asked to reconnect (${env.reason ?? 'no reason'})`); ws.close(); return; }
        if (typeof env?.envelope_id === 'string') ws.send(JSON.stringify({ envelope_id: env.envelope_id }));
        void onEnvelope(env).catch((e) => log(`socket: handling an envelope failed: ${(e as Error).message}`));
      });
      ws.addEventListener('close', () => { o.signal.removeEventListener('abort', stop); done(); });
      ws.addEventListener('error', () => ws.close());
    });
    if (!o.signal.aborted) await pause(o.retryMs ?? 1000, o.signal);
  }
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((ok) => {
  const t = setTimeout(ok, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true });
});
