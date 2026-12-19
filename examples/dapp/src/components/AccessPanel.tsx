// Who can read a community: its listed addresses and, on a `members-ou` thread, the
// orgs whose boards are members (checked live). Admins add and remove both here.

import { attachedOus, type ListedMember, type ThreadInfo } from '@voidwirexyz/msg-sdk';
import { useEffect, useState } from 'react';
import type { Mode } from '../config.ts';
import type { Account } from '../useAccount.ts';
import { resolveNames, useNameBook } from '../voidwire.ts';
import { type Access, AccessPicker, MAX_ORGS, OrgChip, useOrgChecks } from './AccessPicker.tsx';
import type { Names } from './Message.tsx';

const short = (id: string) => `${id.slice(0, 8)}…${id.slice(-4)}`;
const EMPTY: Access = { people: [], orgs: [] };

export function AccessPanel({ acct, mode, info, names, onChanged }: { acct: Account; mode: Mode; info: ThreadInfo; names: Names; onChanged: () => void }) {
  const book = useNameBook();
  const [members, setMembers] = useState<ListedMember[]>();
  const [membersErr, setMembersErr] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [adds, setAdds] = useState<Access>(EMPTY);
  const [removes, setRemoves] = useState<Access>(EMPTY);
  const [err, setErr] = useState<string>();
  const orgs = attachedOus(info);
  const isOrgThread = info.scope === 'members-ou';
  const isAdmin = info.admins.includes(acct.address);
  const checks = useOrgChecks(acct, mode, [...orgs, ...adds.orgs]);
  const nameOf = (a: string) => names[a] ?? book[a]?.name;

  useEffect(() => {
    let live = true;
    setMembers(undefined);
    acct.client.threads.listMembers(info.threadId).then(
      (m) => {
        if (!live) return;
        setMembers(m);
        void resolveNames([...m.map((x) => x.address).filter((a) => !names[a]), ...orgs]);
      },
      (e) => live && setMembersErr(e.message),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acct.client, info]);

  const toggleRemove = (kind: keyof Access, id: string) =>
    setRemoves((r) => ({ ...r, [kind]: r[kind].includes(id) ? r[kind].filter((x) => x !== id) : [...r[kind], id] }));
  const pending = adds.people.length + adds.orgs.length + removes.people.length + removes.orgs.length;
  const orgsAfter = orgs.length - removes.orgs.length + adds.orgs.length;
  const addsOk = adds.orgs.every((o) => checks[o]?.ok);
  const save = async () => {
    setErr(undefined);
    try {
      await acct.changeAccess(info.threadId, { addPeople: adds.people, removePeople: removes.people, addOrgs: adds.orgs, removeOrgs: removes.orgs });
      setAdds(EMPTY);
      setRemoves(EMPTY);
      setEditing(false);
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      onChanged();
    }
  };

  return (
    <details className="access-panel">
      <summary className="small">
        Access: {members ? `${members.length} listed ${members.length === 1 ? 'address' : 'addresses'}` : 'listed addresses…'}
        {isOrgThread && ` + ${orgs.length} ${orgs.length === 1 ? 'org board' : 'org boards'}, checked live`}
        {isAdmin && ' · you’re an admin'}
      </summary>
      <div className="access-body">
        <div className="small muted">Listed addresses</div>
        {membersErr && <p className="bad-text small">{membersErr}</p>}
        <div className="chips">
          {members?.map((m) => {
            const gone = removes.people.includes(m.address);
            const admin = info.admins.includes(m.address);
            return (
              <span key={m.address} className={`chip ${gone ? 'struck' : ''}`} title={m.address}>
                👤 {nameOf(m.address) ?? short(m.address)}
                {admin && <span className="muted small">admin</span>}
                {editing && !admin && m.address !== acct.address && (
                  <button className="link" onClick={() => toggleRemove('people', m.address)}>
                    {gone ? 'undo' : 'remove'}
                  </button>
                )}
              </span>
            );
          })}
        </div>
        {isOrgThread && (
          <>
            <div className="small muted">Org boards</div>
            <div className="chips">
              {orgs.map((o) => {
                const gone = removes.orgs.includes(o);
                return (
                  <span key={o} className={gone ? 'struck' : ''}>
                    <OrgChip
                      id={o}
                      name={book[o]?.name}
                      check={mode === 'testnet' ? checks[o] : undefined}
                      removeLabel={gone ? 'undo' : 'detach'}
                      onRemove={editing && (gone || orgs.length - removes.orgs.length > 1) ? () => toggleRemove('orgs', o) : undefined}
                    />
                  </span>
                );
              })}
            </div>
          </>
        )}
        {!isOrgThread && <p className="muted small">This community takes addresses only. Its access type is fixed when it's created, so orgs go in a community created with at least one org.</p>}

        {isAdmin && !editing && (
          <button className="ghost small" onClick={() => setEditing(true)}>
            Edit access
          </button>
        )}
        {isAdmin && editing && (
          <div className="access-edit">
            <AccessPicker
              acct={acct}
              mode={mode}
              noOrgs={isOrgThread ? undefined : 'This community takes addresses only'}
              value={adds}
              onChange={setAdds}
              checks={checks}
              existing={{ people: (members ?? []).map((m) => m.address), orgs }}
            />
            {orgsAfter > MAX_ORGS && <p className="bad-text small">At most {MAX_ORGS} orgs at once.</p>}
            <p className="muted small">
              Adding doesn't change the key, so new members read the history. Removing changes the key in the same transaction, so whoever is removed can't read what comes after.
            </p>
            {err && <p className="bad-text small">{err}</p>}
            <div className="row">
              <span className="spacer" />
              <button
                className="ghost"
                onClick={() => {
                  setAdds(EMPTY);
                  setRemoves(EMPTY);
                  setEditing(false);
                }}
              >
                Cancel
              </button>
              <button className="primary" disabled={!pending || !addsOk || orgsAfter > MAX_ORGS || !!acct.busy} onClick={() => void save()}>
                {acct.busy ?? `Save ${pending} ${pending === 1 ? 'change' : 'changes'}`}
              </button>
            </div>
          </div>
        )}
      </div>
    </details>
  );
}
