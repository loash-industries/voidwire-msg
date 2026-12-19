// Pieces shared by post cards, the post page and comments.

import type { QuiltMessage } from '@voidwirexyz/msg-sdk';
import { useState } from 'react';
import { timeAgo } from '../posts.ts';

export type Names = Record<string, string>;

export const who = (names: Names, address: string) => names[address] ?? `${address.slice(0, 6)}…${address.slice(-4)}`;

export type Download = (m: QuiltMessage, index: number) => Promise<{ bytes: Uint8Array; name: string; mime: string }>;

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`);

/** u/author · time · position · status · checks */
export function Byline({ m, names, me, op }: { m: QuiltMessage; names: Names; me: string; op?: boolean }) {
  return (
    <div className="byline">
      <strong className={m.sender === me ? 'me' : ''}>u/{who(names, m.sender)}</strong>
      {op && (
        <span className="op" title="Wrote the post">
          OP
        </span>
      )}
      <span className="muted" title={new Date(m.createdAtMs).toLocaleString()}>
        {timeAgo(m.createdAtMs)}
      </span>
      <span className="muted mono" title="(term, seq) position the home gateway assigned">
        #{m.position}
      </span>
      <span
        className={`pill ${m.status === 'sealed' ? 'ok' : ''}`}
        title={m.status === 'sealed' ? `Stored on Walrus in pack p${m.slot?.pack ?? '?'}, slot ${m.slot?.index ?? '?'} (quilt patch ${m.quiltPatchId})` : 'Accepted by the gateway. The position is provisional until its quilt is sealed.'}
      >
        {m.status}
      </span>
      <Checks m={m} />
    </div>
  );
}

function Checks({ m }: { m: QuiltMessage }) {
  const c = m.checks;
  const items: [string, boolean, string][] = [
    ['sig', c.signature === 'valid', `Signature: ${c.signature}`],
    ['member', c.membership === 'member', `Sender was a member when the gateway received it: ${c.membership}`],
    ['gateway', c.position !== 'mismatch', `Position: ${c.position}`],
  ];
  return (
    <span className="checks">
      {items.map(([k, ok, title]) => (
        <span key={k} className={ok ? 'ok-text' : 'bad-text'} title={title}>
          {ok ? '✓' : '!'}
          {k}
        </span>
      ))}
    </span>
  );
}

/** A message that isn't readable text: locked, unsupported or invalid. Null for text. */
export function NonText({ m, compact }: { m: QuiltMessage; compact?: boolean }) {
  const b = m.body;
  if (b.type === 'locked') {
    return (
      <div className="locked">
        🔒 Encrypted{compact ? '' : `. This account can't get the channel key: ${b.reason}`}
        {!compact && (
          <div className="muted small">
            Public anyway: author, time, position, reply_to, and sizes ({m.sizes.envelope} B envelope
            {m.sizes.chunks.length ? `, ${m.sizes.chunks.length} attachment chunk${m.sizes.chunks.length > 1 ? 's' : ''}` : ''}).
          </div>
        )}
      </div>
    );
  }
  if (b.type === 'unsupported') return <div className="muted">Unsupported message: {b.reason}</div>;
  if (b.type === 'invalid') return <div className="bad-text">Failed verification, not shown: {b.reason}</div>;
  return null;
}

export function Attachments({ m, download }: { m: QuiltMessage; download: Download }) {
  if (m.body.type !== 'text' || m.body.attachments.length === 0) return null;
  return (
    <div className="attachments">
      {m.body.attachments.map((a) => (
        <Attachment key={a.index} m={m} index={a.index} name={a.name} mime={a.mime} size={a.size} download={download} />
      ))}
    </div>
  );
}

function Attachment({ m, index, name, mime, size, download }: { m: QuiltMessage; index: number; name: string; mime: string; size: number; download: Download }) {
  const [state, setState] = useState<{ url?: string; text?: string; err?: string; busy?: boolean }>({});
  const fetchIt = async () => {
    setState({ busy: true });
    try {
      const f = await download(m, index);
      const url = URL.createObjectURL(new Blob([f.bytes as BlobPart], { type: f.mime }));
      const text = /^text\/|json$/.test(f.mime) && f.bytes.length < 20_000 ? new TextDecoder().decode(f.bytes) : undefined;
      setState({ url, text });
    } catch (e) {
      setState({ err: e instanceof Error ? e.message : String(e) });
    }
  };
  return (
    <div className="attachment">
      <div className="row">
        <span>📎</span>
        <strong>{name}</strong>
        <span className="muted small">
          {mime}, {fmtSize(size)}
        </span>
        <span className="spacer" />
        {!state.url ? (
          <button className="small" onClick={fetchIt} disabled={state.busy}>
            {state.busy ? 'Decrypting…' : 'Download and decrypt'}
          </button>
        ) : (
          <>
            <span className="ok-text small" title="Each chunk matched its digest in the signed envelope, and the file matched its hash">
              ✓ verified
            </span>
            <a className="button small" href={state.url} download={name}>
              Save
            </a>
          </>
        )}
      </div>
      {state.url && mime.startsWith('image/') && <img src={state.url} alt={name} />}
      {state.text && <pre className="block">{state.text}</pre>}
      {state.err && <div className="bad-text small">{state.err}</div>}
    </div>
  );
}
