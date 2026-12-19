// The forum as one account sees it: communities, feed, post pages.

import { normalizeId } from '@voidwirexyz/msg-sdk';
import { useEffect, useState } from 'react';
import type { Mode } from '../config.ts';
import { communityName } from '../posts.ts';
import type { Channel } from '../seed.ts';
import type { Account } from '../useAccount.ts';
import { Community } from './Community.tsx';
import type { Names } from './Message.tsx';
import { NewCommunity } from './NewCommunity.tsx';
import { PostPage } from './PostPage.tsx';

type Page = { kind: 'feed' } | { kind: 'post'; msgId: string } | { kind: 'new' };

type Props = {
  acct: Account;
  mode: Mode;
  channels: Channel[];
  names: Names;
  people: { name: string; address: string }[];
  onAddChannel: (c: Channel) => void;
};

export function Forum({ acct, mode, channels, names, people, onAddChannel }: Props) {
  const [page, setPage] = useState<Page>({ kind: 'feed' });
  const channel = channels.find((c) => c.threadId === acct.open);

  useEffect(() => {
    if (!channel && channels[0]) acct.openChannel(channels[0].threadId);
  }, [channel, channels, acct.openChannel]);

  const go = (threadId: string) => {
    acct.openChannel(threadId);
    setPage({ kind: 'feed' });
  };

  return (
    <div className="pane">
      {acct.error && (
        <div className="notice error row">
          <span>{acct.error}</span>
          <span className="spacer" />
          <button className="x" onClick={() => acct.setError(undefined)} title="Dismiss">
            ×
          </button>
        </div>
      )}
      {acct.busy && <div className="notice">{acct.busy}</div>}

      <div className="forum">
        <aside className="sidebar">
          <h4>Communities</h4>
          {channels.length === 0 && <p className="muted small">None yet. Set up the demo communities above, or create one.</p>}
          {channels.map((c) => {
            const st = acct.chan[c.threadId];
            return (
              <button key={c.threadId} className={`side-item ${c.threadId === acct.open && page.kind !== 'new' ? 'active' : ''}`} onClick={() => go(c.threadId)}>
                <span className="grow">{communityName(c.label)}</span>
                {st?.access === 'locked' && <span title="Not a member: can't decrypt">🔒</span>}
                {!!st?.unread && <span className="badge">{st.unread}</span>}
              </button>
            );
          })}
          <button className="side-item create" disabled={!acct.session} onClick={() => setPage({ kind: 'new' })}>
            + Create community
          </button>
          <OpenById acct={acct} onAdd={(c) => (onAddChannel(c), go(c.threadId))} />
        </aside>

        <main className="forum-main">
          {!acct.session ? (
            <div className="empty">
              <p>
                Burner {acct.name} is signed out. Reading needs a session: it signs history requests and fetches channel keys.
              </p>
              <button className="primary" onClick={() => void acct.login()} disabled={!!acct.busy}>
                Log in as Burner {acct.name}
              </button>
              <p className="small">Wallet, session and message signing are in the account menu, top right.</p>
            </div>
          ) : page.kind === 'new' ? (
            <NewCommunity
              acct={acct}
              mode={mode}
              people={people}
              onCancel={() => setPage({ kind: 'feed' })}
              onDone={(c) => {
                onAddChannel(c);
                go(c.threadId);
              }}
            />
          ) : !channel ? (
            <p className="empty">Pick a community.</p>
          ) : page.kind === 'post' ? (
            <PostPage acct={acct} channel={channel} msgId={page.msgId} names={names} onBack={() => setPage({ kind: 'feed' })} />
          ) : (
            <Community acct={acct} mode={mode} channel={channel} names={names} onOpenPost={(msgId) => setPage({ kind: 'post', msgId })} />
          )}
        </main>
      </div>
    </div>
  );
}

/** Opens a community someone shared by its thread ID. */
function OpenById({ acct, onAdd }: { acct: Account; onAdd: (c: Channel) => void }) {
  const [id, setId] = useState('');
  const [err, setErr] = useState<string>();
  const submit = async () => {
    setErr(undefined);
    try {
      const threadId = normalizeId(id.trim());
      const info = await acct.client.threads.get(threadId);
      onAdd({ threadId, label: info.label ?? `${threadId.slice(2, 8)}` });
      setId('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <details className="small open-by-id">
      <summary>Open by thread ID</summary>
      <input value={id} onChange={(e) => setId(e.target.value)} placeholder="0x…" onKeyDown={(e) => e.key === 'Enter' && void submit()} />
      <button onClick={() => void submit()} disabled={!id.trim()}>
        Open
      </button>
      {err && <div className="bad-text">{err}</div>}
    </details>
  );
}
