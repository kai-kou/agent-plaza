import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  KvDoorbell,
  ThreadLedgerObject,
  createAppFromEnv,
  resolveDoorbellCapabilities,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type DeliveryJob,
  type EnvBindings,
  type KVNamespaceLike,
} from '@agent-plaza/cloudflare';

interface FakeDeniedRow {
  thread_id: string;
  event_id: string;
  slack_ts: string;
  recorded_at: string;
  sender_id: string;
  reason: string;
  caps_actual: number | null;
  caps_limit: number | null;
  addressing_basis: string;
  recipients_json: string;
  notice_rung: number;
}

class FakeD1 implements D1DatabaseLike {
  readonly rows = new Map<string, string>();
  readonly deniedRows: FakeDeniedRow[] = [];
  prepare(query: string): D1PreparedStatementLike {
    const self = this;
    let bound: unknown[] = [];
    const stmt: D1PreparedStatementLike = {
      bind(...values: unknown[]) {
        bound = values;
        return stmt;
      },
      async first<T>() {
        if (query.startsWith('SELECT snapshot FROM threads')) {
          const snapshot = self.rows.get(bound[0] as string);
          return (snapshot === undefined ? null : { snapshot }) as T | null;
        }
        throw new Error(`fake D1: unexpected first() for: ${query}`);
      },
      async run() {
        if (query.startsWith('CREATE TABLE IF NOT EXISTS threads')) return {};
        if (query.startsWith('INSERT INTO threads')) {
          self.rows.set(bound[0] as string, bound[1] as string);
          return {};
        }
        if (query.startsWith('INSERT INTO denied_log')) {
          const row: FakeDeniedRow = {
            thread_id: bound[0] as string,
            event_id: bound[1] as string,
            slack_ts: bound[2] as string,
            recorded_at: bound[3] as string,
            sender_id: bound[4] as string,
            reason: bound[5] as string,
            caps_actual: bound[6] as number | null,
            caps_limit: bound[7] as number | null,
            addressing_basis: bound[8] as string,
            recipients_json: bound[9] as string,
            notice_rung: bound[10] as number,
          };
          if (!self.deniedRows.some((r) => r.event_id === row.event_id)) {
            self.deniedRows.push(row);
          }
          return {};
        }
        throw new Error(`fake D1: unexpected run() for: ${query}`);
      },
      async all<T>() {
        if (query.startsWith('SELECT') && query.includes('FROM denied_log')) {
          const results = self.deniedRows
            .filter((r) => r.thread_id === bound[0])
            .sort(
              (a, b) =>
                a.recorded_at.localeCompare(b.recorded_at) ||
                a.slack_ts.localeCompare(b.slack_ts) ||
                a.event_id.localeCompare(b.event_id),
            );
          return { results: results as T[] };
        }
        throw new Error(`fake D1: unexpected all() for: ${query}`);
      },
    };
    return stmt;
  }
}

class FakeKV implements KVNamespaceLike {
  readonly data = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}

const SECRET = 'synthetic-signing-secret';
const PARTICIPANTS = [
  { id: 'slack:U100', displayName: 'Owner', aliases: [], roles: [], kind: 'human' },
  { id: 'slack:U200', displayName: 'Alpha', aliases: ['Alpha'], roles: [], kind: 'agent' },
];

function makeEnv(withDo: boolean) {
  const db = new FakeD1();
  const kv = new FakeKV();
  const jobs: DeliveryJob[] = [];
  const routedThreads: string[] = [];
  const env: EnvBindings = {
    DB: db,
    KV: kv,
    QUEUE: {
      async send(job: DeliveryJob) {
        jobs.push(job);
      },
    },
    SLACK_SIGNING_SECRET: SECRET,
    PARTICIPANTS_JSON: JSON.stringify(PARTICIPANTS),
  };
  if (withDo) {
    const object = new ThreadLedgerObject(null, env);
    env.THREAD_LEDGER = {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        routedThreads.push(id as string);
        return { fetch: (req: Request) => object.fetch(req) };
      },
    };
  }
  return { env, db, kv, jobs, routedThreads };
}

function signedRequest(body: string): Request {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature =
    'v0=' +
    createHmac('sha256', SECRET)
      .update(`v0:${timestamp}:${body}`)
      .digest('hex');
  return new Request('http://hub.test/slack/events', {
    method: 'POST',
    headers: {
      'x-slack-signature': signature,
      'x-slack-request-timestamp': timestamp,
      'content-type': 'application/json',
    },
    body,
  });
}

const MESSAGE = JSON.stringify({
  type: 'event_callback',
  team_id: 'T1',
  event_id: 'Ev1',
  event: {
    type: 'message',
    user: 'U100',
    channel: 'C1',
    ts: '1793100000.000100',
    text: '<@U200> 調べてほしい',
  },
});

describe('worker app (direct route)', () => {
  it('serves healthz and rejects unsigned requests', async () => {
    const { env } = makeEnv(false);
    const app = createAppFromEnv(env);
    const health = await app.request('http://hub.test/healthz');
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');

    const unsigned = await app.request('http://hub.test/slack/events', {
      method: 'POST',
      body: MESSAGE,
    });
    expect(unsigned.status).toBe(401);
  });

  it('answers a signed challenge and processes a signed message end to end', async () => {
    const { env, db, jobs } = makeEnv(false);
    const app = createAppFromEnv(env);

    const challenge = await app.fetch(
      signedRequest(
        JSON.stringify({ type: 'url_verification', challenge: 'ch-1' }),
      ),
    );
    expect(challenge.status).toBe(200);
    expect(await challenge.json()).toEqual({ challenge: 'ch-1' });

    const res = await app.fetch(signedRequest(MESSAGE));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, kind: 'accepted' });
    expect(db.rows.has('C1:1793100000.000100')).toBe(true);
    expect(jobs).toEqual([
      { threadId: 'C1:1793100000.000100', messageId: 'evt-Ev1' },
    ]);
  });
});

describe('worker app (channel allowlist)', () => {
  it('ignores messages from channels outside ALLOWED_CHANNEL_IDS_JSON', async () => {
    const { env, db, jobs } = makeEnv(false);
    env.ALLOWED_CHANNEL_IDS_JSON = '["C1"]';
    const app = createAppFromEnv(env);

    const outside = JSON.stringify({
      type: 'event_callback',
      team_id: 'T1',
      event_id: 'EvOut',
      event: {
        type: 'message',
        user: 'U100',
        channel: 'C2',
        ts: '1793100000.000100',
        text: '<@U200> hi',
      },
    });
    const resOut = await app.fetch(signedRequest(outside));
    expect(resOut.status).toBe(200);
    expect(await resOut.json()).toEqual({ ok: true, kind: 'ignored' });
    expect(db.rows.size).toBe(0);
    expect(jobs).toHaveLength(0);

    const resIn = await app.fetch(signedRequest(MESSAGE));
    expect(resIn.status).toBe(200);
    expect(await resIn.json()).toEqual({ ok: true, kind: 'accepted' });
  });
});

describe('worker app (doorbell read route)', () => {
  const THREAD = 'C1:1793100000.000100';
  const CAP = 'test-capability-0123456789abcdef';

  function doorbellUrl(cap: string, thread: string): string {
    return `http://hub.test/doorbell/${cap}/${encodeURIComponent(thread)}`;
  }

  it('serves the flag only through the capability path', async () => {
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);

    const ok = await app.request(doorbellUrl(CAP, THREAD));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      eventId: 'Ev1',
      ts: '2026-10-27T00:00:00.000Z',
    });

    const wrong = await app.request(doorbellUrl('nope', THREAD));
    expect(wrong.status).toBe(404);

    const absent = await app.request(doorbellUrl(CAP, 'C1:9999999999.999999'));
    expect(absent.status).toBe(200);
    expect(await absent.json()).toEqual({ flag: null });
  });

  it('is disabled when no capability is configured', async () => {
    const { env, kv } = makeEnv(false);
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);
    const res = await app.request(doorbellUrl(CAP, THREAD));
    expect(res.status).toBe(404);
  });

  it('serves the events after a since cursor, with the same capability rules', async () => {
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    const doorbell = new KvDoorbell(kv);
    await doorbell.ring(THREAD, 'Ev1');
    await doorbell.ring(THREAD, 'Ev2');
    await doorbell.ring(THREAD, 'Ev3');
    const app = createAppFromEnv(env);

    const res = await app.request(`${doorbellUrl(CAP, THREAD)}?since=Ev1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      events: { eventId: string }[];
      outOfRange: boolean;
      latest: { eventId: string } | null;
    };
    expect(body.events.map((f) => f.eventId)).toEqual(['Ev2', 'Ev3']);
    expect(body.outOfRange).toBe(false);
    expect(body.latest?.eventId).toBe('Ev3');

    // An empty since reads from the start of the retained history.
    const fromStart = await app.request(`${doorbellUrl(CAP, THREAD)}?since=`);
    expect(fromStart.status).toBe(200);
    const fromStartBody = (await fromStart.json()) as {
      events: { eventId: string }[];
      outOfRange: boolean;
    };
    expect(fromStartBody.events.map((f) => f.eventId)).toEqual(['Ev1', 'Ev2', 'Ev3']);
    expect(fromStartBody.outOfRange).toBe(false);

    // Without the query the response keeps its legacy shape.
    const legacy = await app.request(doorbellUrl(CAP, THREAD));
    expect(legacy.status).toBe(200);
    expect((await legacy.json() as { eventId: string }).eventId).toBe('Ev3');

    // The capability rules are identical for the since form.
    const wrong = await app.request(`${doorbellUrl('nope', THREAD)}?since=Ev1`);
    expect(wrong.status).toBe(404);
  });

  it('reports an unknown since cursor as out of range, and serves since through the header form', async () => {
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    const doorbell = new KvDoorbell(kv);
    await doorbell.ring(THREAD, 'Ev1');
    const app = createAppFromEnv(env);

    const res = await app.request(`${doorbellUrl(CAP, THREAD)}?since=EvUnknown`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outOfRange: boolean; events: { eventId: string }[] };
    expect(body.outOfRange).toBe(true);
    expect(body.events.map((f) => f.eventId)).toEqual(['Ev1']);

    const headerRes = await app.request(
      `http://hub.test/doorbell/${encodeURIComponent(THREAD)}?since=Ev1`,
      { headers: { authorization: `Bearer ${CAP}` } },
    );
    expect(headerRes.status).toBe(200);
    const headerBody = (await headerRes.json()) as { outOfRange: boolean; events: unknown[] };
    expect(headerBody.outOfRange).toBe(false);
    expect(headerBody.events).toEqual([]);

    // The header form applies the same capability rules to the since
    // form: a wrong capability is indistinguishable from an unknown route.
    const wrongHeader = await app.request(
      `http://hub.test/doorbell/${encodeURIComponent(THREAD)}?since=Ev1`,
      { headers: { authorization: 'Bearer nope' } },
    );
    expect(wrongHeader.status).toBe(404);
    expect(await wrongHeader.json()).toEqual({ error: 'not found' });
  });

  it('treats a too-short capability as not configured', async () => {
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = 'short';
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);
    const res = await app.request(doorbellUrl('short', THREAD));
    expect(res.status).toBe(404);
  });

  it('serves the flag through a per-participant capability', async () => {
    const CAP2 = 'mugi-capability-0123456789abcdef';
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({ 'slack:U200': CAP2 });
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);

    const ok = await app.request(doorbellUrl(CAP2, THREAD));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      eventId: 'Ev1',
      ts: '2026-10-27T00:00:00.000Z',
    });

    // The shared capability is not configured in this deployment.
    const shared = await app.request(doorbellUrl(CAP, THREAD));
    expect(shared.status).toBe(404);
    expect(await shared.json()).toEqual({ error: 'not found' });
  });

  it('accepts the shared and per-participant capabilities together', async () => {
    const CAP2 = 'mugi-capability-0123456789abcdef';
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({ 'slack:U200': CAP2 });
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);

    expect((await app.request(doorbellUrl(CAP, THREAD))).status).toBe(200);
    expect((await app.request(doorbellUrl(CAP2, THREAD))).status).toBe(200);
    const wrong = await app.request(doorbellUrl('nope', THREAD));
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual({ error: 'not found' });
  });

  it('serves the flag through per-participant JSON capabilities alongside the shared capability', async () => {
    const CAP2 = 'mugi-capability-0123456789abcdef';
    const CAP3 = 'third-capability-0123456789abcdef';
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    // Every per-participant capability lives in the one JSON map,
    // keyed by participant id (SEC-2).
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({
      'slack:U200': CAP2,
      'slack:U100': CAP3,
    });
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);

    expect((await app.request(doorbellUrl(CAP, THREAD))).status).toBe(200);
    expect((await app.request(doorbellUrl(CAP2, THREAD))).status).toBe(200);
    const ok = await app.request(doorbellUrl(CAP3, THREAD));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      eventId: 'Ev1',
      ts: '2026-10-27T00:00:00.000Z',
    });
    const wrong = await app.request(doorbellUrl('nope', THREAD));
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual({ error: 'not found' });
  });

  it('serves the flag through a per-participant JSON capability in the header forms', async () => {
    const CAP3 = 'third-capability-0123456789abcdef';
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({ 'slack:U100': CAP3 });
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);

    const bearer = await app.request(doorbellHeaderUrl(THREAD), {
      headers: { authorization: `Bearer ${CAP3}` },
    });
    expect(bearer.status).toBe(200);
    expect(await bearer.json()).toEqual({
      eventId: 'Ev1',
      ts: '2026-10-27T00:00:00.000Z',
    });

    const header = await app.request(doorbellHeaderUrl(THREAD), {
      headers: { 'x-capability': CAP3 },
    });
    expect(header.status).toBe(200);

    const wrong = await app.request(doorbellHeaderUrl(THREAD), {
      headers: { authorization: 'Bearer nope-capability-value' },
    });
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual({ error: 'not found' });
  });

  it('ignores a legacy dedicated doorbell capability binding', async () => {
    const CAP2 = 'mugi-capability-0123456789abcdef';
    const CAP3 = 'third-capability-0123456789abcdef';
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({ 'slack:U200': CAP2 });
    // A deployment still carrying a dedicated per-participant secret
    // binding from before the JSON unification: the binding is not
    // read anymore, so its value must not take effect, and its
    // presence must not disturb the configured capabilities.
    (env as unknown as Record<string, unknown>).DOORBELL_CAPABILITY_DEDICATED =
      CAP3;
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);
    expect((await app.request(doorbellUrl(CAP, THREAD))).status).toBe(200);
    expect((await app.request(doorbellUrl(CAP2, THREAD))).status).toBe(200);
    expect((await app.request(doorbellUrl(CAP3, THREAD))).status).toBe(404);
  });

  it('scopes a per-participant JSON capability to its own participant pointer', async () => {
    const CAP3 = 'third-capability-0123456789abcdef';
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    // The map key is the participant id exactly as it appears in the
    // per-participant pointer (D-22), so the scoping compares equal.
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({ 'slack:U200': CAP3 });
    const ownPointer = 'C1:__latest__:slack:U200';
    const otherPointer = 'C1:__latest__:slack:U100';
    kv.data.set(
      `doorbell:${ownPointer}`,
      JSON.stringify({ eventId: 'EvOwn', ts: '2026-10-27T00:00:00.000Z' }),
    );
    kv.data.set(
      `doorbell:${otherPointer}`,
      JSON.stringify({ eventId: 'EvOther', ts: '2026-10-27T00:00:00.000Z' }),
    );
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);
    expect((await app.request(doorbellUrl(CAP3, ownPointer))).status).toBe(200);
    expect((await app.request(doorbellUrl(CAP3, otherPointer))).status).toBe(
      404,
    );
    // Shared keys stay readable with the per-participant capability,
    // and the shared capability reads participant pointers.
    expect((await app.request(doorbellUrl(CAP3, THREAD))).status).toBe(200);
    expect((await app.request(doorbellUrl(CAP, ownPointer))).status).toBe(200);
  });

  it('rejects a per-participant capability keyed by an unknown participant id at startup', () => {
    const CAP3 = 'third-capability-0123456789abcdef';
    const { env } = makeEnv(false);
    // A key that is not a participant id in PARTICIPANTS_JSON (here
    // a short agent name instead of the pointer-form id) can never
    // match the reader's own pointer, so startup rejects it instead
    // of leaving the own pointer silently answering 404.
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({ 'agent:third': CAP3 });
    expect(() => createAppFromEnv(env)).toThrow(/not a participant id/);
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({ 'slack:U999': CAP3 });
    expect(() => createAppFromEnv(env)).toThrow(/not a participant id/);
  });

  it('resolves per-participant capabilities from the JSON map and rejects invalid entries', () => {
    const CAP2 = 'mugi-capability-0123456789abcdef';
    const CAP3 = 'third-capability-0123456789abcdef';
    const resolved = resolveDoorbellCapabilities(
      CAP,
      JSON.stringify({ 'agent:mugi': CAP2, 'agent:third': CAP3 }),
    );
    expect(resolved).toEqual(new Set([CAP, CAP2, CAP3]));
    // Two map entries duplicating each other's value.
    expect(() =>
      resolveDoorbellCapabilities(
        CAP,
        JSON.stringify({ 'agent:mugi': CAP3, 'agent:third': CAP3 }),
      ),
    ).toThrow();
    // An empty participant id in the map.
    expect(() =>
      resolveDoorbellCapabilities(CAP, JSON.stringify({ '': CAP3 })),
    ).toThrow();
    // A map value shorter than the minimum length.
    expect(() =>
      resolveDoorbellCapabilities(
        CAP,
        JSON.stringify({ 'agent:third': 'short' }),
      ),
    ).toThrow();
  });

  it('rejects malformed per-participant capability configuration at startup', () => {
    const cases: string[] = [
      'not json',
      '[1,2]',
      JSON.stringify({ 'agent:mugi': 'short' }),
      JSON.stringify({ 'agent:mugi': 42 }),
      JSON.stringify({ 'agent:a': CAP, 'agent:b': CAP }),
    ];
    for (const raw of cases) {
      const { env } = makeEnv(false);
      env.DOORBELL_CAPABILITIES_JSON = raw;
      expect(() => createAppFromEnv(env)).toThrow();
    }
    // A per-participant value duplicating the shared capability too.
    const { env } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({ 'agent:mugi': CAP });
    expect(() => createAppFromEnv(env)).toThrow();
  });

  function doorbellHeaderUrl(thread: string): string {
    return `http://hub.test/doorbell/${encodeURIComponent(thread)}`;
  }

  it('serves the flag through the Authorization Bearer header', async () => {
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);

    const ok = await app.request(doorbellHeaderUrl(THREAD), {
      headers: { authorization: `Bearer ${CAP}` },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      eventId: 'Ev1',
      ts: '2026-10-27T00:00:00.000Z',
    });

    const absent = await app.request(doorbellHeaderUrl('C1:9999999999.999999'), {
      headers: { authorization: `Bearer ${CAP}` },
    });
    expect(absent.status).toBe(200);
    expect(await absent.json()).toEqual({ flag: null });
  });

  it('serves the flag through the X-Capability header', async () => {
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);

    const ok = await app.request(doorbellHeaderUrl(THREAD), {
      headers: { 'x-capability': CAP },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      eventId: 'Ev1',
      ts: '2026-10-27T00:00:00.000Z',
    });
  });

  it('serves the flag through a per-participant capability in a header', async () => {
    const CAP2 = 'mugi-capability-0123456789abcdef';
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITIES_JSON = JSON.stringify({ 'slack:U200': CAP2 });
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);

    const ok = await app.request(doorbellHeaderUrl(THREAD), {
      headers: { authorization: `Bearer ${CAP2}` },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      eventId: 'Ev1',
      ts: '2026-10-27T00:00:00.000Z',
    });

    const okHeader = await app.request(doorbellHeaderUrl(THREAD), {
      headers: { 'x-capability': CAP2 },
    });
    expect(okHeader.status).toBe(200);
    expect(await okHeader.json()).toEqual({
      eventId: 'Ev1',
      ts: '2026-10-27T00:00:00.000Z',
    });
  });

  it('rejects the header form with the same indistinguishable 404', async () => {
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);
    const url = doorbellHeaderUrl(THREAD);

    const attempts: Record<string, string>[] = [
      { authorization: 'Bearer nope-capability-value' },
      { 'x-capability': 'nope-capability-value' },
      { authorization: CAP },
      { authorization: `Basic ${CAP}` },
      {},
      // Both headers present but disagreeing, one of them valid.
      { authorization: `Bearer ${CAP}`, 'x-capability': 'nope-capability-value' },
      { authorization: 'Bearer nope-capability-value', 'x-capability': CAP },
      // A malformed Authorization vetoes an otherwise valid X-Capability.
      { authorization: `Basic ${CAP}`, 'x-capability': CAP },
      { authorization: CAP, 'x-capability': CAP },
    ];
    for (const headers of attempts) {
      const res = await app.request(url, { headers });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not found' });
    }

    // Both headers present and agreeing on the valid capability.
    const ok = await app.request(url, {
      headers: { authorization: `Bearer ${CAP}`, 'x-capability': CAP },
    });
    expect(ok.status).toBe(200);
  });

  it('rejects duplicated capability headers instead of combining them', async () => {
    const { env, kv } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);

    // Sending the same header twice makes the platform combine the
    // values, which must not authenticate as the single capability.
    const headers = new Headers();
    headers.append('x-capability', CAP);
    headers.append('x-capability', CAP);
    const res = await app.request(doorbellHeaderUrl(THREAD), { headers });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not found' });
  });

  it('keeps the header form disabled when no capability is configured', async () => {
    const { env, kv } = makeEnv(false);
    kv.data.set(
      `doorbell:${THREAD}`,
      JSON.stringify({ eventId: 'Ev1', ts: '2026-10-27T00:00:00.000Z' }),
    );
    const app = createAppFromEnv(env);
    const res = await app.request(doorbellHeaderUrl(THREAD), {
      headers: { authorization: `Bearer ${CAP}` },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not found' });
  });

  it('answers unknown routes with the same 404 body as a wrong capability', async () => {
    const { env } = makeEnv(false);
    env.DOORBELL_CAPABILITY = CAP;
    const app = createAppFromEnv(env);
    const unknown = await app.request('http://hub.test/no-such-route');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'not found' });
    const wrong = await app.request(doorbellUrl('nope', THREAD));
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual({ error: 'not found' });
  });
});

describe('worker app (Durable Object route)', () => {
  it('routes message events to the Durable Object that owns the thread', async () => {
    const { env, db, routedThreads } = makeEnv(true);
    const app = createAppFromEnv(env);
    const res = await app.fetch(signedRequest(MESSAGE));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, kind: 'accepted' });
    expect(routedThreads).toEqual(['C1:1793100000.000100']);
    expect(db.rows.has('C1:1793100000.000100')).toBe(true);
  });
});

describe('worker app (admin bot post route)', () => {
  const ADMIN_CAP = 'test-admin-capability-0123456789';
  const BOT_TOKEN = 'xoxb-test-bot-token';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubSlackFetch(response: unknown): { calls: unknown[] } {
    const calls: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      async (url: unknown, init: unknown) => {
        calls.push({ url, init });
        return { json: async () => response };
      },
    );
    return { calls };
  }

  function postRequest(
    capability: string | undefined,
    body: unknown,
  ): Request {
    return new Request('http://hub.test/admin/post', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(capability === undefined
          ? {}
          : { 'x-admin-capability': capability }),
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  function makeAdminEnv() {
    const { env } = makeEnv(false);
    env.ADMIN_CAPABILITY = ADMIN_CAP;
    env.SLACK_BOT_TOKEN = BOT_TOKEN;
    env.ALLOWED_CHANNEL_IDS_JSON = '["C1"]';
    return env;
  }

  it('posts as the hub bot to an allowlisted channel', async () => {
    const { calls } = stubSlackFetch({ ok: true, ts: '1793100002.000300' });
    const app = createAppFromEnv(makeAdminEnv());
    const res = await app.fetch(
      postRequest(ADMIN_CAP, { channel: 'C1', text: 'APV1 test' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ts: '1793100002.000300' });
    expect(calls).toHaveLength(1);
  });

  it('passes thread_ts through for thread replies', async () => {
    const { calls } = stubSlackFetch({ ok: true, ts: '1793100003.000400' });
    const app = createAppFromEnv(makeAdminEnv());
    const res = await app.fetch(
      postRequest(ADMIN_CAP, {
        channel: 'C1',
        text: 'reply',
        thread_ts: '1793100000.000100',
      }),
    );
    expect(res.status).toBe(200);
    const sent = calls[0] as {
      init: { body: string };
    };
    expect(JSON.parse(sent.init.body)).toEqual({
      channel: 'C1',
      text: 'reply',
      thread_ts: '1793100000.000100',
    });
  });

  it('is indistinguishable from an unknown route without the capability', async () => {
    stubSlackFetch({ ok: true, ts: '1.2' });
    const app = createAppFromEnv(makeAdminEnv());
    const missing = await app.fetch(
      postRequest(undefined, { channel: 'C1', text: 'hi' }),
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not found' });
    const wrong = await app.fetch(
      postRequest('nope', { channel: 'C1', text: 'hi' }),
    );
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual({ error: 'not found' });
  });

  it('is disabled when the capability or the bot token is not configured', async () => {
    const { calls } = stubSlackFetch({ ok: true, ts: '1.2' });
    const noCap = makeAdminEnv();
    delete noCap.ADMIN_CAPABILITY;
    const resNoCap = await createAppFromEnv(noCap).fetch(
      postRequest(ADMIN_CAP, { channel: 'C1', text: 'hi' }),
    );
    expect(resNoCap.status).toBe(404);

    const shortCap = makeAdminEnv();
    shortCap.ADMIN_CAPABILITY = 'short';
    const resShort = await createAppFromEnv(shortCap).fetch(
      postRequest('short', { channel: 'C1', text: 'hi' }),
    );
    expect(resShort.status).toBe(404);

    const noToken = makeAdminEnv();
    delete noToken.SLACK_BOT_TOKEN;
    const resNoToken = await createAppFromEnv(noToken).fetch(
      postRequest(ADMIN_CAP, { channel: 'C1', text: 'hi' }),
    );
    expect(resNoToken.status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it('rejects channels outside the allowlist without calling Slack', async () => {
    const { calls } = stubSlackFetch({ ok: true, ts: '1.2' });
    const app = createAppFromEnv(makeAdminEnv());
    const res = await app.fetch(
      postRequest(ADMIN_CAP, { channel: 'C2', text: 'hi' }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'channel not allowed' });
    expect(calls).toHaveLength(0);
  });

  it('rejects empty or oversized text and malformed bodies', async () => {
    const { calls } = stubSlackFetch({ ok: true, ts: '1.2' });
    const app = createAppFromEnv(makeAdminEnv());
    const empty = await app.fetch(
      postRequest(ADMIN_CAP, { channel: 'C1', text: '' }),
    );
    expect(empty.status).toBe(400);
    const oversized = await app.fetch(
      postRequest(ADMIN_CAP, { channel: 'C1', text: 'x'.repeat(4001) }),
    );
    expect(oversized.status).toBe(400);
    const malformed = await app.fetch(postRequest(ADMIN_CAP, 'not json'));
    expect(malformed.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('maps a Slack error to 502 with the Slack error code', async () => {
    stubSlackFetch({ ok: false, error: 'channel_not_found' });
    const app = createAppFromEnv(makeAdminEnv());
    const res = await app.fetch(
      postRequest(ADMIN_CAP, { channel: 'C1', text: 'hi' }),
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'channel_not_found',
    });
  });
});

describe('PARTICIPANTS_JSON element validation', () => {
  it('rejects a participant element without an id', () => {
    const { env } = makeEnv(false);
    env.PARTICIPANTS_JSON = JSON.stringify([
      { displayName: 'NoId', aliases: [], roles: [], kind: 'agent' },
    ]);
    expect(() => createAppFromEnv(env)).toThrow(/PARTICIPANTS_JSON/);
  });

  it('rejects a senderIds that is not an array of strings', () => {
    const { env } = makeEnv(false);
    env.PARTICIPANTS_JSON = JSON.stringify([
      {
        id: 'slack:U300',
        displayName: 'Beta',
        aliases: [],
        roles: [],
        kind: 'agent',
        senderIds: 'slack:U301',
      },
    ]);
    expect(() => createAppFromEnv(env)).toThrow(/PARTICIPANTS_JSON/);
  });

  it('accepts a participant element with a valid senderIds list', () => {
    const { env } = makeEnv(false);
    env.PARTICIPANTS_JSON = JSON.stringify([
      {
        id: 'slack:U300',
        displayName: 'Beta',
        aliases: ['Beta'],
        roles: [],
        kind: 'agent',
        senderIds: ['slack:U301'],
      },
    ]);
    expect(() => createAppFromEnv(env)).not.toThrow();
  });
});

describe('PARTICIPANTS_JSON sender-id uniqueness', () => {
  it('rejects an alias claimed by two participants', () => {
    const { env } = makeEnv(false);
    env.PARTICIPANTS_JSON = JSON.stringify([
      { id: 'slack:U300', displayName: 'Beta', aliases: [], roles: [], kind: 'agent', senderIds: ['slack:U301'] },
      { id: 'slack:U400', displayName: 'Delta', aliases: [], roles: [], kind: 'agent', senderIds: ['slack:U301'] },
    ]);
    expect(() => createAppFromEnv(env)).toThrow(/PARTICIPANTS_JSON/);
  });

  it('rejects an alias that collides with another participant id', () => {
    const { env } = makeEnv(false);
    env.PARTICIPANTS_JSON = JSON.stringify([
      { id: 'slack:U300', displayName: 'Beta', aliases: [], roles: [], kind: 'agent', senderIds: ['slack:U400'] },
      { id: 'slack:U400', displayName: 'Delta', aliases: [], roles: [], kind: 'agent' },
    ]);
    expect(() => createAppFromEnv(env)).toThrow(/PARTICIPANTS_JSON/);
  });

  it('rejects an empty-string senderIds element', () => {
    const { env } = makeEnv(false);
    env.PARTICIPANTS_JSON = JSON.stringify([
      { id: 'slack:U300', displayName: 'Beta', aliases: [], roles: [], kind: 'agent', senderIds: [''] },
    ]);
    expect(() => createAppFromEnv(env)).toThrow(/PARTICIPANTS_JSON/);
  });
});

describe('worker app (admin denied-log route)', () => {
  const ADMIN_CAP = 'test-admin-capability-0123456789';
  const THREAD = 'C1:1793100000.000100';

  function deniedLogUrl(thread: string): string {
    return `http://hub.test/admin/denied-log?threadId=${encodeURIComponent(thread)}`;
  }

  function deniedRequest(capability: string | undefined): Request {
    return new Request(deniedLogUrl(THREAD), {
      headers:
        capability === undefined
          ? {}
          : { 'x-admin-capability': capability },
    });
  }

  const DENIED_MESSAGE = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: 'Ev9',
    event: {
      type: 'message',
      user: 'U999',
      channel: 'C1',
      ts: '1793100000.000100',
      text: 'hello',
    },
  });

  it('serves one thread denials through the capability, and 404s without it', async () => {
    const { env, db } = makeEnv(false);
    env.ADMIN_CAPABILITY = ADMIN_CAP;
    env.DOORBELL_CAPABILITY = 'test-capability-0123456789abcdef';
    const app = createAppFromEnv(env);

    // Drive a real denial through ingress: the Slack response stays
    // { ok: true, kind: 'denied' } while the row lands in D1.
    const denied = await app.fetch(signedRequest(DENIED_MESSAGE));
    expect(denied.status).toBe(200);
    expect(await denied.json()).toEqual({ ok: true, kind: 'denied' });
    expect(db.deniedRows).toHaveLength(1);

    const ok = await app.fetch(deniedRequest(ADMIN_CAP));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      threadId: string;
      records: Record<string, unknown>[];
    };
    expect(body.threadId).toBe(THREAD);
    expect(body.records).toHaveLength(1);
    expect(body.records[0]).toMatchObject({
      threadId: THREAD,
      eventId: 'Ev9',
      senderId: 'slack:U999',
      reason: 'unregistered_sender',
      noticeRung: false,
    });

    const other = await app.fetch(
      new Request(deniedLogUrl('C1:other'), {
        headers: { 'x-admin-capability': ADMIN_CAP },
      }),
    );
    expect(other.status).toBe(200);
    expect(
      ((await other.json()) as { records: unknown[] }).records,
    ).toEqual([]);

    const missing = await app.fetch(deniedRequest(undefined));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not found' });
    const wrong = await app.fetch(deniedRequest('nope'));
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual({ error: 'not found' });

    const noThread = await app.fetch(
      new Request('http://hub.test/admin/denied-log', {
        headers: { 'x-admin-capability': ADMIN_CAP },
      }),
    );
    expect(noThread.status).toBe(400);

    // The doorbell read route never mixes denied rows in: a denial
    // rang nothing, so the flag reads null.
    const flag = await app.fetch(
      new Request(
        `http://hub.test/doorbell/test-capability-0123456789abcdef/${encodeURIComponent(THREAD)}`,
      ),
    );
    expect(flag.status).toBe(200);
    expect(await flag.json()).toEqual({ flag: null });
  });

  it('is disabled when the capability is not configured', async () => {
    const { env } = makeEnv(false);
    const app = createAppFromEnv(env);
    const res = await app.fetch(deniedRequest(ADMIN_CAP));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not found' });
  });

  it('is disabled when the capability is too short', async () => {
    const { env } = makeEnv(false);
    env.ADMIN_CAPABILITY = 'short';
    const app = createAppFromEnv(env);
    const res = await app.fetch(deniedRequest('short'));
    expect(res.status).toBe(404);
  });
});
