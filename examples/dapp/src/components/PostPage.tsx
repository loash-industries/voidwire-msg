// One post with its comment tree. Commenting on the post replies to the thread;
// replying to a comment replies to that message.

import { useMemo, useState } from 'react';
import { buildPosts, type CommentNode, communityName } from '../posts.ts';
import type { Channel } from '../seed.ts';
import type { Account } from '../useAccount.ts';
import { Composer } from './Composer.tsx';
import { Attachments, Byline, type Download, type Names, NonText, who } from './Message.tsx';
import { PostSkeleton } from './Skeleton.tsx';

export function PostPage({ acct, channel, msgId, names, onBack }: { acct: Account; channel: Channel; msgId: string; names: Names; onBack: () => void }) {
  const state = acct.chan[channel.threadId];
  const posts = useMemo(() => buildPosts(state?.messages ?? {}), [state?.messages]);
  const post = posts.find((p) => p.m.msgId === msgId);
  const canPost = state?.access === 'ok';
  const back = (
    <button className="link" onClick={onBack}>
      ← {communityName(channel.label)}
    </button>
  );

  if (!post && (!state || state.load === 'idle' || state.load === 'loading')) {
    return (
      <div className="post-page">
        {back}
        <PostSkeleton />
      </div>
    );
  }

  if (!post) {
    const m = state?.messages[msgId];
    return (
      <div className="post-page">
        {back}
        <p className="empty">{m ? 'That message is a comment in another post.' : 'Waiting for the post to arrive from the gateway…'}</p>
      </div>
    );
  }

  const m = post.m;
  const send = (replyTo: string) => (text: string, attachments: Parameters<Account['send']>[1]['attachments']) =>
    acct.send(channel.threadId, { text, replyTo, attachments });

  return (
    <div className="post-page">
      {back}
      <article className="post-full">
        <Byline m={m} names={names} me={acct.address} op />
        {m.body.type === 'text' ? (
          <>
            <h2>{post.title ?? 'Untitled post'}</h2>
            {post.body && <div className="text">{post.body}</div>}
            <Attachments m={m} download={acct.download} />
          </>
        ) : (
          <>
            <h2 className="muted">{m.body.type === 'locked' ? '🔒 Encrypted post' : 'Unreadable post'}</h2>
            <NonText m={m} />
          </>
        )}
        <footer className="muted small">
          💬 {post.commentCount} {post.commentCount === 1 ? 'comment' : 'comments'}
          {post.orphan && ' · this replies to a message older than the loaded history'}
        </footer>
      </article>

      <Composer
        placeholder="Add a comment"
        submitLabel="Comment"
        disabled={!canPost}
        disabledReason={`Only members can comment in ${communityName(channel.label)}`}
        onSend={send(m.msgId)}
      />

      <div className="comments">
        {post.comments.length === 0 && <p className="empty">No comments yet.</p>}
        {post.comments.map((n) => (
          <Comment key={n.m.msgId} node={n} depth={0} opSender={m.sender} names={names} me={acct.address} canPost={canPost} download={acct.download} send={send} />
        ))}
      </div>
    </div>
  );
}

type CommentProps = {
  node: CommentNode;
  depth: number;
  opSender: string;
  names: Names;
  me: string;
  canPost: boolean;
  download: Download;
  send: (replyTo: string) => (text: string, attachments: Parameters<Account['send']>[1]['attachments']) => Promise<unknown>;
};

const MAX_INDENT = 8;

function Comment({ node, depth, opSender, names, me, canPost, download, send }: CommentProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [replying, setReplying] = useState(false);
  const m = node.m;
  const fresh = Date.now() - m.receivedAtMs < 5000;
  const descendants = (n: CommentNode): number => n.children.reduce((k, c) => k + 1 + descendants(c), 0);

  return (
    <div className={`comment ${depth >= MAX_INDENT ? 'flat' : ''} ${fresh ? 'fresh' : ''}`}>
      <div className="gutter">
        <button className="collapse" onClick={() => setCollapsed(!collapsed)} title={collapsed ? 'Expand' : 'Collapse'}>
          {collapsed ? '+' : '−'}
        </button>
        {!collapsed && <div className="thread-line" onClick={() => setCollapsed(true)} />}
      </div>
      <div className="comment-main">
        <Byline m={m} names={names} me={me} op={m.sender === opSender} />
        {collapsed ? (
          <div className="muted small">{descendants(node) > 0 ? `${descendants(node)} more repl${descendants(node) === 1 ? 'y' : 'ies'} hidden` : 'hidden'}</div>
        ) : (
          <>
            {m.body.type === 'text' ? (
              <>
                {m.body.text && <div className="text">{m.body.text}</div>}
                <Attachments m={m} download={download} />
              </>
            ) : (
              <NonText m={m} />
            )}
            <div className="actions">
              <button className="link" disabled={!canPost} onClick={() => setReplying(!replying)}>
                ↩ Reply
              </button>
            </div>
            {replying && (
              <Composer
                autoFocus
                placeholder={`Reply to u/${who(names, m.sender)}`}
                submitLabel="Reply"
                onCancel={() => setReplying(false)}
                onSend={async (text, files) => {
                  await send(m.msgId)(text, files);
                  setReplying(false);
                }}
              />
            )}
            {node.children.map((c) => (
              <Comment key={c.m.msgId} node={c} depth={depth + 1} opSender={opSender} names={names} me={me} canPost={canPost} download={download} send={send} />
            ))}
          </>
        )}
      </div>
    </div>
  );
}
