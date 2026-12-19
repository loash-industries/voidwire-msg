// Create a community (a new Thread), optionally with a first post and attachment.

import type { FileInput } from '@voidwirexyz/msg-sdk';
import { useState } from 'react';
import type { Mode } from '../config.ts';
import { composePost } from '../posts.ts';
import type { Channel } from '../seed.ts';
import type { Account } from '../useAccount.ts';
import { type Access, AccessPicker, useOrgChecks } from './AccessPicker.tsx';
import { FilePicker, filesTooBig } from './Composer.tsx';

const NAME = /^[a-z0-9][a-z0-9_-]{1,30}$/;

export function NewCommunity({ acct, mode, people, onDone, onCancel }: { acct: Account; mode: Mode; people: { name: string; address: string }[]; onDone: (c: Channel) => void; onCancel: () => void }) {
  const [label, setLabel] = useState('');
  const [access, setAccess] = useState<Access>({ people: people.slice(0, 1).map((p) => p.address), orgs: [] });
  const checks = useOrgChecks(acct, mode, access.orgs);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [files, setFiles] = useState<FileInput[]>([]);
  const [err, setErr] = useState<string>();

  const orgsOk = access.orgs.every((o) => checks[o]?.ok);
  const firstPost = !!(title.trim() || body.trim() || files.length);
  const valid = NAME.test(label) && orgsOk && (!firstPost || !!title.trim()) && !filesTooBig(files);

  const submit = async () => {
    setErr(undefined);
    try {
      const ch = await acct.createChannel({
        label,
        members: access.people,
        orgs: access.orgs,
        text: firstPost ? composePost(title, body) : undefined,
        attachments: files,
      });
      onDone(ch);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="new-community">
      <h2>Create a community</h2>
      <p className="small muted">
        {mode === 'testnet'
          ? 'Creates a Thread object on Sui testnet with you as admin and a Seal-encrypted key for its members. With orgs it is a members-ou thread: listed addresses plus the boards of up to 8 orgs, checked live. One transaction, paid from this burner.'
          : 'Dev mode: the thread and its key live in this browser. The gateway only sees signed, encrypted bundles.'}
      </p>
      <label>
        Name
        <div className="row">
          <span className="muted">q/</span>
          <input value={label} onChange={(e) => setLabel(e.target.value.toLowerCase())} placeholder="raid-planning" />
        </div>
        {label && !NAME.test(label) && <span className="bad-text small">2 to 31 characters: letters, digits, - and _</span>}
      </label>
      <fieldset>
        <legend>Access</legend>
        <label className="check">
          <input type="checkbox" checked disabled /> You ({acct.name === 'seeder' ? 'seeder' : `Burner ${acct.name}`}), admin
        </label>
        <AccessPicker acct={acct} mode={mode} value={access} onChange={setAccess} checks={checks} quick={people} />
        {!orgsOk && access.orgs.some((o) => checks[o] && !checks[o]!.ok) && <span className="bad-text small">Remove the orgs marked in red: they can't be attached.</span>}
        <p className="muted small">Leave someone out, then switch to them (top right) to see it locked.</p>
      </fieldset>
      <fieldset>
        <legend>First post (optional)</legend>
        <input placeholder="Title" maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} />
        <textarea placeholder="Text (optional)" rows={3} value={body} onChange={(e) => setBody(e.target.value)} />
        <div className="row">
          <FilePicker files={files} setFiles={setFiles} />
        </div>
        {firstPost && !title.trim() && <span className="bad-text small">A post needs a title.</span>}
      </fieldset>
      {err && <p className="bad-text small">{err}</p>}
      <div className="row">
        <span className="spacer" />
        <button className="ghost" onClick={onCancel}>
          Cancel
        </button>
        <button className="primary" disabled={!valid || !!acct.busy} onClick={() => void submit()}>
          {acct.busy ?? 'Create community'}
        </button>
      </div>
    </div>
  );
}
