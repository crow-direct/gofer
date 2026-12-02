// Copied from rafaeldavid/crow-slack-app test/standin.ts at ea10242, plus an answer for chat.getPermalink.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';

type J = any;

export interface StandIn {
  base: string;
  calls: Array<{ method: string; body: J; auth: string }>;
  uploads: Buffer[];
  acks: string[];
  sockets: number;
  push(envelope: J): void;
  disconnect(): void;
  close(): Promise<void>;
}

const frame = (text: string) => {
  const data = Buffer.from(text);
  const head = data.length < 126 ? Buffer.from([0x81, data.length]) : data.length < 65536 ? Buffer.from([0x81, 126, data.length >> 8, data.length & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(data.length), 2); return b; })();
  return Buffer.concat([head, data]);
};

function readFrames(buf: Buffer): { texts: string[]; rest: Buffer } {
  const texts: string[] = [];
  let at = 0;
  while (buf.length - at >= 2) {
    const op = buf[at]! & 0x0f;
    let len = buf[at + 1]! & 0x7f;
    let p = at + 2;
    if (len === 126) { if (buf.length - p < 2) break; len = buf.readUInt16BE(p); p += 2; } else if (len === 127) { if (buf.length - p < 8) break; len = Number(buf.readBigUInt64BE(p)); p += 8; }
    const masked = (buf[at + 1]! & 0x80) !== 0;
    const maskAt = p;
    if (masked) p += 4;
    if (buf.length - p < len) break;
    const payload = Buffer.from(buf.subarray(p, p + len));
    if (masked) for (let i = 0; i < len; i++) payload[i]! ^= buf[maskAt + (i % 4)]!;
    if (op === 1) texts.push(payload.toString('utf8'));
    at = p + len;
  }
  return { texts, rest: buf.subarray(at) };
}

export async function startStandIn(o: { botUserId?: string; teamId?: string } = {}): Promise<StandIn> {
  const calls: StandIn['calls'] = [];
  const uploads: Buffer[] = [];
  const acks: string[] = [];
  const live = new Set<Socket>();
  let ts = 1764669600;
  let sockets = 0;
  const body = (req: IncomingMessage) => new Promise<Buffer>((ok) => { const b: Buffer[] = []; req.on('data', (d) => b.push(d)); req.on('end', () => ok(Buffer.concat(b))); });
  const server: Server = createServer(async (req, res) => {
    const raw = await body(req);
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (j: J) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (url.pathname === '/upload') { uploads.push(raw); res.writeHead(200); res.end('OK'); return; }
    const method = url.pathname.replace(/^\/api\//, '');
    const type = String(req.headers['content-type'] ?? '');
    const parsed = type.startsWith('application/json') ? JSON.parse(raw.toString() || '{}') : Object.fromEntries(new URLSearchParams(raw.toString()));
    calls.push({ method, body: parsed, auth: String(req.headers.authorization ?? '') });
    if (method === 'auth.test') return send({ ok: true, user_id: o.botUserId ?? 'UCROW', team_id: o.teamId ?? 'T1', bot_id: 'BCROW' });
    if (method === 'apps.connections.open') return send({ ok: true, url: `ws://127.0.0.1:${(server.address() as J).port}/socket` });
    if (method === 'chat.postMessage') return send({ ok: true, ts: `${ts++}.000100` });
    if (method === 'chat.getPermalink') return send({ ok: true, permalink: `https://example.slack.com/archives/${parsed.channel}/p${String(parsed.message_ts).replace('.', '')}` });
    if (method === 'files.getUploadURLExternal') return send({ ok: true, upload_url: `http://127.0.0.1:${(server.address() as J).port}/upload`, file_id: 'F1' });
    return send({ ok: true });
  });
  server.on('upgrade', (req, socket: Socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets++;
    live.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (d: Buffer) => {
      const r = readFrames(Buffer.concat([pending, d]));
      pending = r.rest;
      for (const t of r.texts) { try { const j = JSON.parse(t); if (j.envelope_id) acks.push(j.envelope_id); } catch {} }
      if ((d[0]! & 0x0f) === 8) socket.end();
    });
    socket.on('close', () => live.delete(socket));
    socket.on('error', () => live.delete(socket));
    socket.write(frame(JSON.stringify({ type: 'hello' })));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    base: `http://127.0.0.1:${(server.address() as J).port}/api`,
    calls, uploads, acks,
    get sockets() { return sockets; },
    push: (env) => { for (const s of live) s.write(frame(JSON.stringify(env))); },
    disconnect: () => { for (const s of live) s.write(frame(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }))); },
    close: () => new Promise<void>((ok) => { for (const s of live) s.destroy(); server.close(() => ok()); }),
  };
}
