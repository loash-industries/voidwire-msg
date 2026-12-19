// GatewayStream against a fake WebSocket: an error naming a thread ends its subscription (7.2),
// and the optional one retry of a `not_member` refusal for older gateways.

import { describe, expect, it } from 'vitest';
import { GatewayStream } from '../src/gateway/stream.ts';

class FakeWS {
  static last: FakeWS;
  readyState = 0;
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (ev: { data: string }) => void;
  onclose?: (ev: any) => void;
  onerror?: () => void;
  constructor() {
    FakeWS.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  close() {}
  push(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T = '0x' + 'ab'.repeat(32);

describe('GatewayStream', () => {
  it('resubscribes once after not_member, then reports a second refusal', async () => {
    const errors: any[] = [];
    const s = new GatewayStream({ url: 'ws://x/v1/stream', auth: async () => 'auth', WebSocket: FakeWS as any, notMemberRetryMs: 20, handlers: { onError: (f) => errors.push(f) } }).connect();
    s.subscribe([{ threadId: T, after: '0.4' }]);
    await tick(5);
    const ws = FakeWS.last;
    expect(ws.sent.map((f) => f.op)).toEqual(['auth', 'subscribe']);

    ws.push({ op: 'error', code: 'not_member', message: 'no Thread object', thread_id: T });
    expect(errors).toEqual([]);
    await tick(40);
    expect(ws.sent.at(-1)).toEqual({ op: 'subscribe', threads: [{ thread_id: T, after: '0.4' }] });

    ws.push({ op: 'error', code: 'not_member', message: 'not a member', thread_id: T });
    expect(errors.map((e) => e.code)).toEqual(['not_member']);
    expect(s.subscriptions).toEqual([]);
    s.close();
  });

  it('ends a subscription the gateway drops, keeps the others, and can subscribe again', async () => {
    const U = '0x' + 'cd'.repeat(32);
    const ended: string[] = [];
    const errors: any[] = [];
    const s = new GatewayStream({
      url: 'ws://x/v1/stream',
      auth: async () => 'auth',
      WebSocket: FakeWS as any,
      handlers: { onEnded: (id) => ended.push(id), onError: (f) => errors.push(f) },
    }).connect();
    s.subscribe([{ threadId: T }, { threadId: U }]);
    await tick(5);
    const ws = FakeWS.last;
    ws.push({ op: 'message', thread_id: T, position: '0.1', status: 'accepted', record: '' });
    // A re-check finds the user left T. The gateway names T, spelled without leading zeros.
    ws.push({ op: 'error', code: 'not_member', message: 'not a member of this thread; unsubscribed', thread_id: T.replace(/^0x/, '0x') });
    expect(ended).toEqual([T]);
    expect(errors.map((e) => e.code)).toEqual(['not_member']);
    expect(s.subscriptions).toEqual([U]);
    // No retry by default: nothing more is sent for T.
    await tick(30);
    expect(ws.sent.filter((f) => f.op === 'subscribe')).toHaveLength(1);
    // An error without thread_id ends nothing.
    ws.push({ op: 'error', code: 'internal', message: 'oops' });
    expect(s.subscriptions).toEqual([U]);
    // Membership came back: subscribing again sends a fresh subscribe for T.
    s.subscribe([{ threadId: T, after: '0.1' }]);
    expect(ws.sent.at(-1)).toEqual({ op: 'subscribe', threads: [{ thread_id: T, after: '0.1' }] });
    s.close();
  });
});
