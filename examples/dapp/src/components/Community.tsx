// A channel shown as a community: header, "create post", sort tabs and the feed.

import type { FileInput, ThreadInfo } from '@voidwirexyz/msg-sdk';
import { useEffect, useMemo, useState } from 'react';
import type { Mode } from '../config.ts';
import { buildPosts, communityName, composePost, type Post, type SortMode, timeAgo } from '../posts.ts';
import type { Channel } from '../seed.ts';
import type { Account } from '../useAccount.ts';
import { AccessPanel } from './AccessPanel.tsx';
import { FilePicker, filesTooBig } from './Composer.tsx';
import { Byline, type Names, NonText } from './Message.tsx';
import { FeedSkeleton } from './Skeleton.tsx';

/** The Thread as the chain has it. Bump `reload` to read it again after a change. */
export function useThreadInfo(acct: Account, threadId: string, reload = 0) {
  const [info, setInfo] = useState<ThreadInfo>();
  useEffect(() => {
    let live = true;
    acct.client.threads.get(threadId, { refresh: reload > 0 }).then(
      (t) => live && setInfo(t),
      () => live && setInfo(undefined),
    );
    return () => {
      live = false;
    };
  }, [acct.client, threadId, reload]);
  return info;
}

const DEMO_BLURB: Record<NonNullable<Channel['demo']>, string> = {
  open: 'Burner A and Burner B are both members, so both can read and post here.',
  restricted: 'Only the seeder account is a member. Burner A and Burner B see that posts exist, who wrote them and when, but cannot decrypt them.',
};

export function Community({ acct, mode, channel, names, onOpenPost }: { acct: Account; mode: Mode; channel: Channel; names: Names; onOpenPost: (msgId: string) => void }) {
  const state = acct.chan[channel.threadId];
  const [reload, setReload] = useState(0);
  const info = useThreadInfo(acct, channel.threadId, reload);
  const [sort, setSort] = useState<SortMode>('new');
  const posts = useMemo(() => buildPosts(state?.messages ?? {}, sort), [state?.messages, sort]);
  const locked = state?.access === 'locked';
  // History is read when the community is opened; until then the feed is a placeholder.
  const loading = !state || state.load === 'idle' || state.load === 'loading';

  return (
    <div className="community">
      <header className="community-header">
        <div className="row">
          <h2>{communityName(channel.label)}</h2>
          <span className={`pill ${state?.access === 'ok' ? 'ok' : locked ? 'warn' : ''}`}>
            {state?.access === 'ok' ? 'member' : locked ? '🔒 not a member' : 'checking access…'}
          </span>
        </div>
        {channel.demo && <p className="small">{DEMO_BLURB[channel.demo]}</p>}
        <div className="muted small row">
          <span>{loading ? 'loading posts…' : plural(posts.length, 'post')}</span>
          {info?.memberCount !== undefined && <span>· {plural(info.memberCount, 'member')}</span>}
          {info && <span>· {plural(info.keyCount, 'key version')}</span>}
          <span className="mono" title={channel.threadId}>
            · thread {channel.threadId.slice(0, 8)}…{channel.threadId.slice(-4)}
          </span>
          <button className="link" onClick={() => void navigator.clipboard.writeText(channel.threadId)}>
            copy ID
          </button>
        </div>
        {info && <AccessPanel acct={acct} mode={mode} info={info} names={names} onChanged={() => setReload((n) => n + 1)} />}
        {locked && state?.lockReason && <p className="muted small">Key request refused: {state.lockReason}</p>}
        {state?.loadError && (
          <p className="bad-text small">
            History: {state.loadError}{' '}
            <button className="link" onClick={() => void acct.loadChannel(channel.threadId)}>
              retry
            </button>
          </p>
        )}
      </header>

      <CreatePost
        acct={acct}
        disabled={state?.access !== 'ok'}
        disabledReason={locked ? `Only members can post in ${communityName(channel.label)}` : 'Checking access…'}
        onPost={async (title, body, files) => {
          const r = await acct.send(channel.threadId, { text: composePost(title, body), attachments: files });
          onOpenPost(r.msgId);
        }}
      />

      <nav className="tabs">
        {(
          [
            ['new', 'New'],
            ['active', 'Active'],
            ['comments', 'Most comments'],
          ] as const
        ).map(([k, label]) => (
          <button key={k} className={sort === k ? 'active' : ''} onClick={() => setSort(k)}>
            {label}
          </button>
        ))}
      </nav>

      {loading ? (
        <FeedSkeleton />
      ) : (
        <>
          {posts.length === 0 && <p className="empty">No posts yet.</p>}
          {posts.map((p) => (
            <PostCard key={p.m.msgId} post={p} names={names} me={acct.address} onOpen={() => onOpenPost(p.m.msgId)} />
          ))}
        </>
      )}
    </div>
  );
}

function PostCard({ post, names, me, onOpen }: { post: Post; names: Names; me: string; onOpen: () => void }) {
  const m = post.m;
  const readable = m.body.type === 'text';
  const fresh = Date.now() - m.receivedAtMs < 5000;
  return (
    <article className={`post-card ${fresh ? 'fresh' : ''}`} onClick={onOpen} role="link" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && onOpen()}>
      <Byline m={m} names={names} me={me} />
      {readable ? (
        <>
          <h3>{post.title ?? firstLine(post.body)}</h3>
          {post.title && post.body && <p className="snippet">{post.body}</p>}
          {m.body.type === 'text' && m.body.attachments.length > 0 && (
            <div className="row small">
              {m.body.attachments.map((a) => (
                <span key={a.index} className="pill">
                  📎 {a.name}
                </span>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <h3 className="muted">{m.body.type === 'locked' ? '🔒 Encrypted post' : 'Unreadable post'}</h3>
          <NonText m={m} compact />
          {m.sizes.chunks.length > 0 && <div className="muted small">{m.sizes.chunks.length} encrypted attachment chunk(s)</div>}
        </>
      )}
      <footer className="muted small row">
        <span>
          💬 {post.commentCount} {post.commentCount === 1 ? 'comment' : 'comments'}
        </span>
        {post.commentCount > 0 && <span>· last activity {timeAgo(post.lastActivityMs)}</span>}
        {post.orphan && <span>· reply to an older message</span>}
      </footer>
    </article>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const firstLine = (s: string) => {
  const l = s.split('\n')[0] || '(attachment)';
  return l.length > 120 ? l.slice(0, 120) + '…' : l;
};

function CreatePost({ acct, disabled, disabledReason, onPost }: { acct: Account; disabled: boolean; disabledReason: string; onPost: (title: string, body: string, files: FileInput[]) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [files, setFiles] = useState<FileInput[]>([]);
  const [sending, setSending] = useState(false);

  if (!open) {
    return (
      <div className="create-post collapsed">
        <input key="collapsed" value="" placeholder={disabled ? disabledReason : 'Create post'} disabled={disabled} onFocus={() => setOpen(true)} readOnly />
        <button disabled={disabled} onClick={() => setOpen(true)} title="Create a post with an attachment">
          📎
        </button>
      </div>
    );
  }
  const reset = () => {
    setTitle('');
    setBody('');
    setFiles([]);
    setOpen(false);
  };
  const submit = async () => {
    setSending(true);
    try {
      await onPost(title, body, files);
      reset();
    } catch {
      // shown by the forum
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="create-post">
      <input key="title" autoFocus placeholder="Title" maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} />
      <textarea placeholder="Text (optional, Markdown)" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
      <div className="row">
        <FilePicker files={files} setFiles={setFiles} />
        <span className="spacer" />
        <button className="ghost" onClick={reset}>
          Cancel
        </button>
        <button className="primary" disabled={!title.trim() || sending || filesTooBig(files) || !!acct.busy} onClick={() => void submit()}>
          {sending ? 'Encrypting…' : 'Post'}
        </button>
      </div>
      <p className="muted small">The title, text and files are encrypted with the community's key and signed by your session key before they leave the browser.</p>
    </div>
  );
}
