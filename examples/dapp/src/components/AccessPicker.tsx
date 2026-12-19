// Choose who can read a community: people by address and Armature orgs, whose boards
// are checked live on chain (a `members-ou` thread, spec 6.1). Search finds both by
// partial name through voidwire.xyz. A pasted 0x ID can be added as either.

import { normalizeId, type OuCheck } from '@voidwirexyz/msg-sdk';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Mode } from '../config.ts';
import type { Account } from '../useAccount.ts';
import { asSuiId, type SearchResult, searchEntities, useNameBook } from '../voidwire.ts';

export type Access = { people: string[]; orgs: string[] };
export const MAX_ORGS = 8;

const short = (id: string) => `${id.slice(0, 8)}…${id.slice(-4)}`;

/** Each org's on-chain check: an OU of this deployment's Armature, and whether this account is on its board. */
export function useOrgChecks(acct: Account, mode: Mode, orgs: string[]): Record<string, OuCheck | undefined> {
  const [checks, setChecks] = useState<Record<string, OuCheck>>({});
  const key = orgs.join(',');
  useEffect(() => {
    if (mode !== 'testnet') return;
    const todo = orgs.filter((o) => !checks[o]);
    if (!todo.length) return;
    let live = true;
    acct.client.threads.describeOus(todo, acct.address).then(
      (rs) => live && setChecks((prev) => ({ ...prev, ...Object.fromEntries(rs.map((r, i) => [todo[i], r])) })),
      (e) => live && setChecks((prev) => ({ ...prev, ...Object.fromEntries(todo.map((o) => [o, { ou: o, ok: false, reason: String(e?.message ?? e) }])) })),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, mode, acct.client, acct.address]);
  return checks;
}

type Props = {
  acct: Account;
  mode: Mode;
  value: Access;
  onChange: (a: Access) => void;
  checks: Record<string, OuCheck | undefined>;
  /** One-click people, e.g. the other burners. */
  quick?: { name: string; address: string }[];
  /** Already in the community: shown as such in results, not added twice. */
  existing?: Access;
  /** Why orgs can't be added here, if they can't. Defaults to dev mode's reason. */
  noOrgs?: string;
};

export function AccessPicker({ acct, mode, value, onChange, checks, quick = [], existing, noOrgs }: Props) {
  const names = useNameBook();
  const [q, setQ] = useState('');
  const [res, setRes] = useState<SearchResult>();
  const [searching, setSearching] = useState(false);
  const [err, setErr] = useState<string>();
  const abort = useRef<AbortController>(undefined);
  const orgsAllowed = mode === 'testnet' && !noOrgs;
  const have = useMemo(
    () => ({ people: new Set([...value.people, ...(existing?.people ?? [])]), orgs: new Set([...value.orgs, ...(existing?.orgs ?? [])]) }),
    [value, existing],
  );
  const orgsFull = value.orgs.length + (existing?.orgs.length ?? 0) >= MAX_ORGS;

  useEffect(() => {
    abort.current?.abort();
    setErr(undefined);
    const term = q.trim();
    if (term.length < 2) {
      setRes(undefined);
      return;
    }
    const ac = new AbortController();
    abort.current = ac;
    const t = setTimeout(() => {
      setSearching(true);
      searchEntities(term, ac.signal)
        .then((r) => !ac.signal.aborted && setRes(r))
        .catch((e) => !ac.signal.aborted && setErr(e.message))
        .finally(() => !ac.signal.aborted && setSearching(false));
    }, 300);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [q]);

  const addPerson = (a: string) => {
    const id = normalizeId(a);
    if (!have.people.has(id) && id !== acct.address) onChange({ ...value, people: [...value.people, id] });
  };
  const addOrg = (o: string) => {
    const id = normalizeId(o);
    if (!have.orgs.has(id) && !orgsFull) onChange({ ...value, orgs: [...value.orgs, id] });
  };
  const pasted = asSuiId(q);
  const orgTitle = !orgsAllowed ? (noOrgs ?? 'Orgs are checked on chain, so they need testnet mode') : orgsFull ? `At most ${MAX_ORGS} orgs` : undefined;

  return (
    <div className="access-picker">
      {quick.map((p) => (
        <label key={p.address} className="check">
          <input
            type="checkbox"
            checked={value.people.includes(p.address)}
            disabled={existing?.people.includes(p.address)}
            onChange={(e) => onChange({ ...value, people: e.target.checked ? [...value.people, p.address] : value.people.filter((a) => a !== p.address) })}
          />{' '}
          {p.name} <code className="muted small">{short(p.address)}</code>
          {existing?.people.includes(p.address) && <span className="muted small">already a member</span>}
        </label>
      ))}

      <div className="search">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people and orgs by name, or paste an address or org ID" spellCheck={false} />
        {searching && <span className="muted small">searching…</span>}
      </div>
      {err && <p className="bad-text small">Search: {err}</p>}

      {(res || pasted) && (
        <div className="results">
          {pasted && (
            <div className="result">
              <span className="mono small">{short(pasted)}</span>
              <span className="spacer" />
              <button className="ghost small" disabled={have.people.has(pasted)} onClick={() => addPerson(pasted)}>
                Add as address
              </button>
              <button className="ghost small" disabled={!orgsAllowed || orgsFull || have.orgs.has(pasted)} title={orgTitle} onClick={() => addOrg(pasted)}>
                Add as org
              </button>
            </div>
          )}
          {res && res.characters.length === 0 && res.orgs.length === 0 && !pasted && <p className="muted small">No people or orgs match “{q.trim()}”.</p>}
          {res && res.characters.length > 0 && <div className="results-head">People</div>}
          {res?.characters.slice(0, 8).map((c) => (
            <div className="result" key={c.object_id}>
              <span>👤 {c.name}</span>
              <code className="muted small">{short(c.address)}</code>
              {c.tribe_id !== undefined && <span className="muted small">tribe {c.tribe_id}</span>}
              <span className="spacer" />
              <button className="ghost small" disabled={have.people.has(normalizeId(c.address))} onClick={() => addPerson(c.address)}>
                {have.people.has(normalizeId(c.address)) ? 'Added' : 'Add'}
              </button>
            </div>
          ))}
          {res && res.orgs.length > 0 && <div className="results-head">Orgs: their board members get access, checked live</div>}
          {res?.orgs.slice(0, 8).map((o) => (
            <div className="result" key={o.org_id}>
              <span style={{ paddingLeft: o.depth * 12 }}>🏛 {o.name}</span>
              {o.depth > 0 && <span className="muted small">in {o.root_name}</span>}
              <code className="muted small">{short(o.org_id)}</code>
              <span className="spacer" />
              <button className="ghost small" disabled={!orgsAllowed || orgsFull || have.orgs.has(normalizeId(o.org_id))} title={orgTitle} onClick={() => addOrg(o.org_id)}>
                {have.orgs.has(normalizeId(o.org_id)) ? 'Added' : 'Add org'}
              </button>
            </div>
          ))}
        </div>
      )}

      {(value.people.some((p) => !quick.some((x) => x.address === p)) || value.orgs.length > 0) && (
        <div className="chips">
          {value.people
            .filter((p) => !quick.some((x) => x.address === p))
            .map((p) => (
              <span className="chip" key={p} title={p}>
                👤 {names[p]?.name ?? short(p)}
                <button className="link" aria-label="remove" onClick={() => onChange({ ...value, people: value.people.filter((x) => x !== p) })}>
                  ×
                </button>
              </span>
            ))}
          {value.orgs.map((o) => (
            <OrgChip key={o} id={o} name={names[o]?.name} check={checks[o]} onRemove={() => onChange({ ...value, orgs: value.orgs.filter((x) => x !== o) })} />
          ))}
        </div>
      )}
      {!orgsAllowed && !noOrgs && <p className="muted small">Orgs need testnet mode: their boards are checked on chain. Dev mode takes addresses only.</p>}
    </div>
  );
}

export function OrgChip({ id, name, check, onRemove, removeLabel = '×' }: { id: string; name?: string; check?: OuCheck; onRemove?: () => void; removeLabel?: string }) {
  const status = !check ? 'checking…' : check.ok ? (check.onBoard ? 'you’re on its board' : 'org ✓') : check.reason;
  return (
    <span className={`chip ${check && !check.ok ? 'bad' : ''}`} title={`${id}\n${status}`}>
      🏛 {name ?? short(id)}
      <span className={`small ${check && !check.ok ? 'bad-text' : 'muted'}`}>{status}</span>
      {onRemove && (
        <button className="link" aria-label="remove" onClick={onRemove}>
          {removeLabel}
        </button>
      )}
    </span>
  );
}
