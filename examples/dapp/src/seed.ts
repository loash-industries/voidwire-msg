// Pre-filled demo communities:
//   q/general: Burner A and Burner B are members. Both can read it.
//   q/council: only a third "seeder" burner is a member. A and B see its posts
//              and comment tree in place (author, time, size) but can't decrypt them.

import type { FileInput, VoidwireMsgClient } from '@voidwirexyz/msg-sdk';
import { balanceOf, loadBurner, sendSui } from './accounts.ts';
import { MIN_BALANCE_MIST, type Mode, testnetDeployment } from './config.ts';
import { composePost } from './posts.ts';
import { makeClient } from './quilt.ts';

export type Channel = { threadId: string; label: string; demo?: 'open' | 'restricted' };

// Testnet lists are per package too: a republished package has new Thread types, so the
// old package's communities can't be read through it, even at the same gateway URL.
const channelsKey = (mode: Mode, gatewayUrl: string) =>
  mode === 'testnet' ? `quilt-demo/testnet/${testnetDeployment?.original_package_id}/${gatewayUrl}/channels` : `quilt-demo/${mode}/${gatewayUrl}/channels`;

export function loadChannels(mode: Mode, gatewayUrl: string): Channel[] {
  return JSON.parse(localStorage.getItem(channelsKey(mode, gatewayUrl)) ?? '[]');
}

export function saveChannels(mode: Mode, gatewayUrl: string, channels: Channel[]) {
  localStorage.setItem(channelsKey(mode, gatewayUrl), JSON.stringify(channels));
}

const enc = new TextEncoder();
const file = (name: string, mime: string, text: string): FileInput => ({ name, mime, bytes: enc.encode(text) });

/** A small route map drawn in the browser, so the demo has an image to decrypt and preview. */
async function routeMap(): Promise<FileInput | null> {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const c = new OffscreenCanvas(480, 270);
  const g = c.getContext('2d');
  if (!g) return null;
  g.fillStyle = '#0f172a';
  g.fillRect(0, 0, 480, 270);
  const stops: [number, number, string][] = [
    [60, 200, 'Home'],
    [170, 120, 'Loash gate'],
    [300, 160, 'Relay'],
    [420, 60, 'Target'],
  ];
  g.strokeStyle = '#38bdf8';
  g.lineWidth = 3;
  g.setLineDash([10, 6]);
  g.beginPath();
  stops.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.stroke();
  g.setLineDash([]);
  g.font = '14px system-ui, sans-serif';
  for (const [x, y, name] of stops) {
    g.fillStyle = '#f59e0b';
    g.beginPath();
    g.arc(x, y, 7, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#e2e8f0';
    g.fillText(name, x + 10, y - 10);
  }
  const blob = await c.convertToBlob({ type: 'image/png' });
  return { name: 'route-map.png', mime: 'image/png', bytes: new Uint8Array(await blob.arrayBuffer()) };
}

async function post(cl: VoidwireMsgClient, threadId: string, title: string, body: string, attachments?: FileInput[]) {
  return cl.messages.send(threadId, { text: composePost(title, body), attachments });
}

export async function seedDemoChannels(mode: Mode, gatewayUrl: string, log: (s: string) => void): Promise<Channel[]> {
  const a = loadBurner('A');
  const b = loadBurner('B');
  const seeder = loadBurner('seeder');

  if (mode === 'testnet') {
    // The seeder creates q/council on chain, so it needs gas. Burner A tops it up.
    if ((await balanceOf(seeder.toSuiAddress())) < MIN_BALANCE_MIST) {
      log('Sending 0.05 SUI from Burner A to the seeder account for gas…');
      await sendSui(a, seeder.toSuiAddress(), MIN_BALANCE_MIST);
    }
  }

  const [ca, cb, cs]: VoidwireMsgClient[] = [a, b, seeder].map((kp) => makeClient(kp, mode, gatewayUrl));
  try {
    log('Signing in the three demo accounts…');
    await Promise.all([ca.connect(), cb.connect(), cs.connect()]);

    log('Creating q/general for Burner A and Burner B…');
    const general = await ca.threads.create({ members: [a.toSuiAddress(), b.toSuiAddress()], admins: [a.toSuiAddress(), b.toSuiAddress()], label: 'general' });
    log('Creating q/council for the seeder only…');
    const council = await cs.threads.create({ members: [seeder.toSuiAddress()], label: 'council' });

    const g = general.threadId;
    log('Posting to q/general…');
    const welcome = await post(
      ca,
      g,
      'Welcome to q/general',
      'Burner A and Burner B are both members, so both accounts can read everything here.\n\nEvery post and comment is signed by its author and encrypted with the community key before it reaches the gateway. The gateway orders them and packs them into Walrus quilts.',
    );
    const c1 = await cb.messages.send(g, { text: 'gm! Commenting on a post sets reply_to to the post.', replyTo: welcome.msgId });
    await ca.messages.send(g, { text: 'And replying to a comment nests under it. reply_to is public, so the tree shows even where the text is locked.', replyTo: c1.msgId });

    const notes = await post(ca, g, 'Fleet notes for tonight', 'Route and timings are in the attached file.', [
      file('fleet-notes.md', 'text/markdown', '# Fleet notes\n\n- Form up at the Loash gate at 19:30\n- Bring fuel for two jumps\n- Haulers stay behind the screen\n'),
    ]);
    const ack = await cb.messages.send(g, { text: 'Thanks, reading now.', replyTo: notes.msgId });
    await ca.messages.send(g, { text: 'Ping me if the route changes.', replyTo: ack.msgId });
    await cb.messages.send(g, { text: 'Can we push form-up to 19:45?', replyTo: notes.msgId });

    const map = await routeMap();
    if (map) await post(cb, g, 'Route map', 'Drawn in the browser and attached as a PNG. Attachments are encrypted in chunks with the same key as the post.', [map]);

    const c = council.threadId;
    log('Posting to q/council…');
    const minutes = await post(cs, c, 'Council minutes', 'Only council members can read this community.', [file('budget.csv', 'text/csv', 'item,amount\nfuel,1200\nhaulers,800\n')]);
    const vote = await cs.messages.send(c, { text: 'The vote closes Friday.', replyTo: minutes.msgId });
    await cs.messages.send(c, { text: 'Reminder: quorum is three.', replyTo: vote.msgId });
    await post(cs, c, 'Treasury report', 'Balances are unchanged since last week.');

    const failed = [ca, cb, cs].flatMap((cl) => cl.outbox.list().filter((e) => e.state === 'failed' || e.state === 'queued'));
    if (failed.length) throw new Error(`${failed.length} seed message(s) were not accepted: ${failed[0].error?.message ?? failed[0].state}`);
    log('Demo communities ready.');
    return [
      { threadId: g, label: 'general', demo: 'open' },
      { threadId: c, label: 'council', demo: 'restricted' },
    ];
  } finally {
    [ca, cb, cs].forEach((cl) => cl.close());
  }
}
