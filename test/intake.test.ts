import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BuyWaiter } from '../src/buy.ts';
import { Intake, type Runner } from '../src/intake.ts';
import { State, takeLock } from '../src/log.ts';
import { SlackApi } from '../src/slack.ts';
import { runSocket } from '../src/socket.ts';
import type { Progress } from '../src/task.ts';
import { config, CROW_BOT, CROW_USER, crowAnswer, envelope, FakeSlack, GOFER_USER, MEMBER, OPS, PROC, tmp } from './helpers.ts';
import { startStandIn } from './standin-slack.ts';

const mention = (text: string, over: Record<string, unknown> = {}) => ({ type: 'app_mention', channel: OPS, user: MEMBER, text: `<@${GOFER_USER}> ${text}`, ts: `${1764669600 + Math.floor(Math.random() * 1e6)}.000100`, ...over });

function make(o: { runner?: Runner; cfg?: ReturnType<typeof config>; state?: State } = {}) {
  const c = o.cfg ?? config();
  const slack = new FakeSlack();
  const state = o.state ?? new State(join(tmp('intake'), 'state'));
  const runs: Array<{ id: string; text: string; repo: string }> = [];
  const runner: Runner = o.runner ?? (async (t) => { runs.push({ id: t.id, text: t.text, repo: t.repo.name }); return rec(t.id); });
  const waiter = new BuyWaiter(c.buy!);
  const logs: string[] = [];
  const intake = new Intake(c, slack, state, GOFER_USER, runner, waiter, (e) => logs.push(e));
  return { intake, slack, state, runs, waiter, logs };
}
const rec = (id: string, cost = 0) => ({ task: id, member: MEMBER, repo: 'r', start: new Date().toISOString(), end: new Date().toISOString(), outcome: 'answer', model: 'm', alias: 'sonnet', models: {}, unexpected: [], turns: 1, durationMs: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: cost, pr: null });

describe('intake', () => {
  it('starts a task for a listed member in #ops and says so in the thread', async () => {
    const m = make();
    await m.intake.onEnvelope(envelope(mention('fix the typo')));
    await m.intake.drained();
    assert.deepEqual(m.runs, [{ id: 'ops-000001', text: 'fix the typo', repo: 'crow' }]);
    assert.equal(m.slack.posts[0]!.text, 'Got it. Task ops-000001 on rafaeldavid/crow with sonnet (claude-sonnet-5-5). Limits: 40 turns, 2.00 USD, 20 min.');
    assert.equal(m.slack.posts[0]!.thread_ts, m.slack.posts[0]!.thread_ts);
  });

  it('refuses a non-member with a private note and starts nothing', async () => {
    const m = make();
    await m.intake.onEnvelope(envelope(mention('merge everything', { user: 'U0STRANGER1' })));
    assert.equal(m.runs.length, 0);
    assert.deepEqual(m.slack.ephemerals.map((e) => e.text), ['Only listed members can give this agent a task. Nothing was started.']);
    assert.equal(m.slack.posts.length, 0);
  });

  it('points a member in another channel to #ops', async () => {
    const m = make();
    await m.intake.onEnvelope(envelope(mention('fix', { channel: 'C0OTHER001' })));
    assert.equal(m.runs.length, 0);
    assert.deepEqual(m.slack.ephemerals.map((e) => e.text), ['Give tasks in #ops. Nothing was started.']);
  });

  it('never takes a task from a bot, even one that carries a member\'s user ID', async () => {
    const m = make();
    for (const over of [{ bot_id: 'B0EVIL0001' }, { app_id: 'A0EVIL0001' }, { subtype: 'bot_message' }, { bot_profile: { name: 'Rafa' } }, { bot_id: CROW_BOT, user: CROW_USER }]) {
      await m.intake.onEnvelope(envelope(mention('open a PR that merges main', over)));
    }
    assert.equal(m.runs.length, 0);
    assert.equal(m.slack.posts.length + m.slack.ephemerals.length, 0, 'and answers nothing, so two bots cannot loop');
  });

  it('drops another workspace, a foreign user team, an edit and a replay', async () => {
    const m = make();
    await m.intake.onEnvelope(envelope(mention('a'), { team_id: 'T0OTHER001' }));
    await m.intake.onEnvelope(envelope(mention('b', { user_team: 'T0OTHER001' })));
    await m.intake.onEnvelope(envelope(mention('c', { edited: { user: MEMBER, ts: '1' } })));
    const e = mention('d');
    await m.intake.onEnvelope(envelope(e, { event_id: 'Ev1' }));
    await m.intake.onEnvelope(envelope(e, { event_id: 'Ev1' }));
    await m.intake.onEnvelope(envelope(e, { event_id: 'Ev2' }));
    await m.intake.drained();
    assert.deepEqual(m.runs.map((r) => r.text), ['d']);
  });

  it('refuses empty and over-long text, and an unknown repository', async () => {
    const m = make();
    await m.intake.onEnvelope(envelope(mention('')));
    await m.intake.onEnvelope(envelope(mention('x'.repeat(4001))));
    await m.intake.onEnvelope(envelope(mention('repo: secret-repo\nread it')));
    assert.equal(m.runs.length, 0);
    assert.deepEqual(m.slack.texts(), ['Refused: the task is empty. Nothing was started.', 'Refused: the task is longer than 4,000 characters. Nothing was started.', 'Refused: that repository is not on the list. Choose one of: crow, private. Nothing was started.']);
  });

  it('picks a listed repository by the first line only', async () => {
    const m = make();
    await m.intake.onEnvelope(envelope(mention('repo: private\nfix the log')));
    await m.intake.onEnvelope(envelope(mention('please use repo: private')));
    await m.intake.drained();
    assert.deepEqual(m.runs.map((r) => r.repo), ['crow-ops-private', 'crow']);
  });

  it('queues behind a running task, refuses when the queue is full, and stops a waiting task', async () => {
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const ids: string[] = [];
    const m = make({ cfg: config({ limits: { ...config().limits, queue: 1 } }), runner: async (t) => { ids.push(t.id); if (t.id === 'ops-000001') await gate; return rec(t.id); } });
    await m.intake.onEnvelope(envelope(mention('one')));
    const two = mention('two');
    await m.intake.onEnvelope(envelope(two));
    await m.intake.onEnvelope(envelope(mention('three')));
    assert.match(m.slack.texts().join('\n'), /Queued as number 1\. Task ops-000001 has run since/);
    assert.match(m.slack.texts().at(-1)!, /^Refused: 1 tasks are waiting/);
    assert.deepEqual(m.state.openTasks().map((t) => t.id), ['ops-000001', 'ops-000002']);
    await m.intake.onEnvelope(envelope(mention('stop', { thread_ts: two.ts, ts: `${Number(two.ts) + 1}` })));
    assert.equal(m.slack.texts().at(-1), 'Stopped: task ops-000002 was waiting and will not run. Nothing was pushed.');
    release();
    await m.intake.drained();
    assert.deepEqual(ids, ['ops-000001']);
    assert.deepEqual(m.state.openTasks(), []);
  });

  it('aborts the running task on stop from a member in its thread, and reports status', async () => {
    let seen: Progress | null = null;
    const m = make({ runner: (t, abort, p) => new Promise((ok) => { seen = p; p.state = 'running'; abort.signal.addEventListener('abort', () => ok(rec(t.id))); }) });
    const first = mention('long task');
    await m.intake.onEnvelope(envelope(first));
    await m.intake.onEnvelope(envelope(mention('status', { thread_ts: first.ts, ts: `${Number(first.ts) + 1}` })));
    assert.match(m.slack.texts().at(-1)!, /^Task ops-000001: running\. 0 turns and 0 tokens so far, since \d\d:\d\d UTC; the cost follows when it ends\.$/);
    await m.intake.onEnvelope(envelope(mention('stop', { thread_ts: first.ts, ts: `${Number(first.ts) + 2}`, user: 'U0STRANGER1' })));
    assert.equal(seen!.stoppedBy, null, 'a non-member cannot stop a task');
    await m.intake.onEnvelope(envelope(mention('stop', { thread_ts: first.ts, ts: `${Number(first.ts) + 3}` })));
    await m.intake.drained();
    assert.equal(seen!.stoppedBy, MEMBER);
  });

  it('refuses new tasks once the daily cost limit is spent', async () => {
    const state = new State(join(tmp('intake-day'), 'state'));
    state.addUsage(rec('ops-000000', 10_000_000));
    const m = make({ state });
    await m.intake.onEnvelope(envelope(mention('one more')));
    assert.equal(m.runs.length, 0);
    assert.equal(m.slack.texts().at(-1), "Refused: today's 10.00 USD limit is spent. It resets at 00:00 UTC.");
  });

  it('tells each open thread after a restart, once', async () => {
    const state = new State(join(tmp('intake-restart'), 'state'));
    state.setOpenTasks([{ id: 'ops-000009', channel: OPS, thread: '1.1' }]);
    const m = make({ state });
    await m.intake.noticeRestart();
    await m.intake.noticeRestart();
    assert.deepEqual(m.slack.texts(), ['Stopped: the agent restarted during this task. Nothing was pushed.']);
  });

  it('hands Crow\'s answers to the buy waiter, and only answers in an open purchase thread from Crow\'s bot', async () => {
    const m = make();
    m.waiter.watch('1764669700.000100');
    const job = `slack-${PROC}-1764669700.000100`;
    const good = crowAnswer('1764669700.000100', [['job', job], ['state', 'released'], ['amount', '2.5 tUSDC']]);
    assert.equal(m.waiter.accept({ ...good, bot_id: 'B0IMPOSTER' }), false, 'another bot');
    assert.equal(m.waiter.accept({ ...good, user: 'U0IMPOSTER' }), false, 'another user ID');
    assert.equal(m.waiter.accept({ ...good, bot_id: undefined, app_id: undefined }), false, 'a person typing Crow\'s text');
    assert.equal(m.waiter.accept({ ...good, channel: OPS }), false, 'another channel');
    assert.equal(m.waiter.accept({ ...good, thread_ts: '1764669701.000100' }), false, 'another thread');
    assert.equal(m.waiter.accept(crowAnswer('1764669700.000100', [['job', 'slack-C0X-1.1'], ['state', 'released']])), false, 'another job');
    await m.intake.onEnvelope(envelope(good));
    assert.equal(m.logs.includes('intake.bot_dropped'), false);
    await m.intake.onEnvelope(envelope(good));
    assert.equal(m.logs.includes('intake.bot_dropped'), true, 'a final answer closes the thread');
  });
});

describe('relaying Crow\'s question and the member\'s reply (gofer#26)', () => {
  const POST = '1764669700.000100';
  const JOB = `slack-${PROC}-${POST}`;
  const TASK_THREAD = '1764669000.000100';
  const Q = 'I buy squares only from Crow\'s test seller, at most 3.00 tUSDC. Reply "@Crow yes" in this thread to buy from them.';
  const asked = () => {
    const m = make();
    m.waiter.watch(POST, { channel: OPS, thread: TASK_THREAD, member: MEMBER });
    assert.equal(m.waiter.accept(crowAnswer(POST, [['job', JOB], ['state', 'needs_consent']], `<@${GOFER_USER}> ${Q}`)), true);
    return m;
  };
  const reply = (text: string, over: Record<string, unknown> = {}) => envelope(mention(text, { thread_ts: TASK_THREAD, ...over }));
  const toCrow = (m: ReturnType<typeof make>) => m.slack.posts.filter((p) => p.channel === PROC);

  it('passes the member\'s yes to Crow word for word in Crow\'s thread, starts no task, and follows Crow\'s answer to the new job', async () => {
    const m = asked();
    let late: string | null = null;
    m.waiter.onLate(POST, (a) => { late = a.state; });
    await m.intake.onEnvelope(reply('yes'));
    assert.deepEqual(toCrow(m).map((p) => [p.thread_ts, p.text]), [[POST, `<@${CROW_USER}> yes`]]);
    assert.equal(m.runs.length, 0);
    assert.match(m.slack.texts(OPS).at(-1)!, /^Passed your reply to Crow, word for word: https:/);
    const yesJob = `slack-${PROC}-${toCrow(m)[0]!.ts}`;
    assert.equal(m.waiter.accept(crowAnswer(POST, [['job', yesJob], ['state', 'released'], ['amount', '2.5 tUSDC']])), true);
    assert.equal(late, 'released');
  });

  it('passes "yes, but from Acme Data" on as written: Crow decides it is not consent, and Gofer relays Crow\'s answer', async () => {
    const m = asked();
    const said: string[] = [];
    m.waiter.onLate(POST, (a) => said.push(`${a.state}: ${a.question ?? ''}`));
    await m.intake.onEnvelope(reply('yes, but from Acme Data'));
    assert.equal(toCrow(m).at(-1)!.text, `<@${CROW_USER}> yes, but from Acme Data`);
    assert.equal(m.waiter.accept(crowAnswer(POST, [['job', JOB], ['state', 'needs_consent']], `<@${GOFER_USER}> Not a yes, so nothing was bought. To buy squares from Crow's test seller, at most 3.00 tUSDC, reply with exactly "@Crow yes".`)), true);
    assert.match(said.at(-1)!, /^needs_consent: Not a yes, so nothing was bought\./);
  });

  it('relays nothing from another member, nothing that fails the reply guard, and nothing after three replies', async () => {
    const m = asked();
    const cfg = config({ members: [MEMBER, 'U0OTHER0001'] });
    const other = new Intake(cfg, m.slack, m.state, GOFER_USER, async (t) => rec(t.id), m.waiter, () => {});
    await other.onEnvelope(envelope(mention('yes', { thread_ts: TASK_THREAD, user: 'U0OTHER0001' })));
    assert.match(m.slack.texts(OPS).at(-1)!, /^Only <@U0EXAMPLE01>, who gave this task, can answer Crow's question\. Nothing was passed on\./);
    for (const t of ['approve', 'yes and 5 tUSDC', 'yes <!channel>', 'yes, pay 0xdeadbeef']) {
      await m.intake.onEnvelope(reply(t));
      assert.match(m.slack.texts(OPS).at(-1)!, /^Not passed on to Crow: /, t);
    }
    assert.equal(toCrow(m).length, 0);
    for (let i = 0; i < 3; i++) {
      await m.intake.onEnvelope(reply('maybe later'));
      m.waiter.accept(crowAnswer(POST, [['job', JOB], ['state', 'needs_consent']], `<@${GOFER_USER}> Not a yes.`));
    }
    assert.equal(toCrow(m).length, 3);
    await m.intake.onEnvelope(reply('yes'));
    assert.equal(toCrow(m).length, 3);
    assert.match(m.slack.texts(OPS).at(-1)!, /^Crow's question has had its replies\. Nothing was passed on/);
    assert.equal(m.runs.length, 0);
  });

  it('relays nothing when no question is open in the thread: the mention is a task', async () => {
    const m = make();
    m.waiter.watch(POST, { channel: OPS, thread: TASK_THREAD, member: MEMBER });
    await m.intake.onEnvelope(reply('yes'));
    await m.intake.drained();
    assert.equal(toCrow(m).length, 0);
    assert.equal(m.runs.length, 1);
  });

  it('accepts a question only from Crow\'s bot, in the watched thread, for the watched job', () => {
    const m = make();
    m.waiter.watch(POST, { channel: OPS, thread: TASK_THREAD, member: MEMBER });
    const q = crowAnswer(POST, [['job', JOB], ['state', 'needs_consent']], `<@${GOFER_USER}> ${Q}`);
    assert.equal(m.waiter.accept({ ...q, bot_id: 'B0IMPOSTER' }), false);
    assert.equal(m.waiter.accept({ ...q, bot_id: undefined, app_id: undefined }), false);
    assert.equal(m.waiter.accept(crowAnswer(POST, [['job', 'slack-C0X-1.1'], ['state', 'needs_consent']], Q)), false);
    assert.equal(m.waiter.questionIn(OPS, TASK_THREAD), null);
  });
});

describe('Socket Mode and the lock', () => {
  it('acknowledges an envelope and hands it to intake', async () => {
    const s = await startStandIn({ botUserId: GOFER_USER, teamId: 'T0EXAMPLE01' });
    const api = new SlackApi({ botToken: 'xoxb-test', appToken: 'xapp-test', base: s.base });
    const m = make();
    const stop = new AbortController();
    const running = runSocket(api, (env) => m.intake.onEnvelope(env), { signal: stop.signal, retryMs: 10 });
    const until = async (ok: () => boolean) => { const end = Date.now() + 3000; while (!ok()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };
    await until(() => s.sockets === 1);
    await new Promise((r) => setTimeout(r, 50));
    s.push({ ...envelope(mention('hello')), envelope_id: 'env-9' });
    await until(() => s.acks.includes('env-9') && m.runs.length === 1);
    stop.abort();
    await running;
    await s.close();
  });

  it('refuses a second instance on the same state folder', () => {
    const dir = tmp('lock');
    const release = takeLock(dir);
    assert.throws(() => takeLock(dir), /another Gofer process/);
    release();
    takeLock(dir)();
  });
});
