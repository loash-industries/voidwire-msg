// The demo shows a channel (a Thread object) the way a forum community works:
//
//   channel            a community, a feed of posts
//   post               a root message: no reply_to. "Create thread" makes one
//   comment            a message whose reply_to is the post ("reply to thread")
//   nested comment     a message whose reply_to is another comment ("reply to message")
//
// reply_to is in the signed envelope and public (spec 5.2), so the comment
// tree and counts show even in a channel the reader can't decrypt.
//
// Spec v1 has no title field. A post keeps its title as a leading Markdown
// heading, "# Title", which any other client renders as a heading anyway.

import { comparePositions, parsePosition, type QuiltMessage } from '@voidwirexyz/msg-sdk';

export const composePost = (title: string, body: string) => {
  const t = `# ${title.trim().replace(/\s*\n\s*/g, ' ')}`;
  return body.trim() ? `${t}\n\n${body.trim()}` : t;
};

export function parsePost(m: QuiltMessage): { title?: string; body: string } {
  if (m.body.type !== 'text') return { body: '' };
  const match = /^# (.+)(?:\n+|$)/.exec(m.body.text);
  return match ? { title: match[1].trim(), body: m.body.text.slice(match[0].length) } : { body: m.body.text };
}

export const byPosition = (a: QuiltMessage, b: QuiltMessage) => comparePositions(parsePosition(a.position), parsePosition(b.position));

export type CommentNode = { m: QuiltMessage; children: CommentNode[] };

export type Post = {
  m: QuiltMessage;
  title?: string;
  body: string;
  comments: CommentNode[];
  commentCount: number;
  /** Gateway receive time of the newest message in the post. */
  lastActivityMs: number;
  /** reply_to names a message that isn't loaded (older than the history page). */
  orphan: boolean;
};

export type SortMode = 'new' | 'active' | 'comments';

export function buildPosts(messages: Record<string, QuiltMessage>, sort: SortMode = 'new'): Post[] {
  const all = Object.values(messages).sort(byPosition);
  const children = new Map<string, QuiltMessage[]>();
  const roots: QuiltMessage[] = [];
  for (const m of all) {
    if (m.replyTo && messages[m.replyTo]) {
      const list = children.get(m.replyTo) ?? [];
      list.push(m);
      children.set(m.replyTo, list);
    } else {
      roots.push(m);
    }
  }
  // msg_ids are chosen by senders, so a crafted pair could reply to each other.
  // Walking down from roots with a seen-set keeps such loops out of the tree.
  const seen = new Set<string>();
  const tree = (id: string): CommentNode[] =>
    (children.get(id) ?? []).filter((c) => !seen.has(c.msgId) && seen.add(c.msgId)).map((c) => ({ m: c, children: tree(c.msgId) }));
  const stats = (nodes: CommentNode[]): { count: number; last: number } =>
    nodes.reduce(
      (acc, n) => {
        const s = stats(n.children);
        return { count: acc.count + 1 + s.count, last: Math.max(acc.last, n.m.receivedAtMs, s.last) };
      },
      { count: 0, last: 0 },
    );

  const posts = roots.map((m): Post => {
    seen.add(m.msgId);
    const comments = tree(m.msgId);
    const s = stats(comments);
    return { m, ...parsePost(m), comments, commentCount: s.count, lastActivityMs: Math.max(m.receivedAtMs, s.last), orphan: !!m.replyTo };
  });

  const newest = (a: Post, b: Post) => byPosition(b.m, a.m);
  if (sort === 'active') return posts.sort((a, b) => b.lastActivityMs - a.lastActivityMs || newest(a, b));
  if (sort === 'comments') return posts.sort((a, b) => b.commentCount - a.commentCount || newest(a, b));
  return posts.sort(newest);
}

/** Display name of a channel: labels are stored without a prefix. */
export const communityName = (label: string) => `q/${label.replace(/^(q\/|#)/, '')}`;

export function timeAgo(ms: number, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
