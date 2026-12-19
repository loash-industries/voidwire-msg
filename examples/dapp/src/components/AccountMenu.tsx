// Top-right account switcher. The menu lists every burner (switch with a click,
// see who has unread messages) and holds the active one's wallet, session and
// message-signing cards.

import { useEffect, useRef, useState } from 'react';
import { formatSui } from '../accounts.ts';
import type { Mode } from '../config.ts';
import type { Account } from '../useAccount.ts';
import { SessionCard, SignMessageCard, WalletCard } from './WalletCard.tsx';

const COLORS: Record<string, string> = { A: '#3559e0', B: '#d9480f' };

export function Avatar({ name, size = 28 }: { name: string; size?: number }) {
  return (
    <span className="avatar" style={{ background: COLORS[name] ?? '#667085', width: size, height: size, fontSize: size * 0.45 }} aria-hidden>
      {name.slice(0, 1)}
    </span>
  );
}

const status = (a: Account) => (a.session ? (a.stream === 'ready' ? 'signed in · live' : `signed in · ${a.stream}`) : 'signed out');

export function AccountMenu({ accounts, active, mode, onSwitch }: { accounts: Account[]; active: Account; mode: Mode; onSwitch: (name: Account['name']) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const othersUnread = accounts.filter((a) => a !== active).reduce((n, a) => n + a.unreadTotal, 0);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="account-menu" ref={ref}>
      <button className={`account-button ${open ? 'open' : ''}`} onClick={() => setOpen(!open)} aria-haspopup="menu" aria-expanded={open} title="Switch account">
        <Avatar name={active.name} />
        <span className="who">
          <strong>Burner {active.name}</strong>
          <span className="muted small">{status(active)}</span>
        </span>
        {othersUnread > 0 && (
          <span className="badge" title="Unread messages for your other account">
            {othersUnread}
          </span>
        )}
        <span className="caret">▾</span>
      </button>

      {open && (
        <div className="menu" role="menu">
          <h4>Accounts</h4>
          {accounts.map((a) => (
            <button
              key={a.name}
              role="menuitemradio"
              aria-checked={a === active}
              className={`account-row ${a === active ? 'active' : ''}`}
              onClick={() => {
                onSwitch(a.name);
                setOpen(false);
              }}
            >
              <Avatar name={a.name} size={32} />
              <span className="who">
                <strong>Burner {a.name}</strong>
                <span className="muted small mono">
                  {a.address.slice(0, 8)}…{a.address.slice(-4)} · {a.balance === null ? '…' : formatSui(a.balance)}
                </span>
                <span className={`small ${a.session ? 'ok-text' : 'muted'}`}>{status(a)}</span>
              </span>
              {a.unreadTotal > 0 && <span className="badge">{a.unreadTotal}</span>}
              {a === active && <span className="check-mark">✓</span>}
            </button>
          ))}

          <h4>Burner {active.name}</h4>
          <WalletCard acct={active} mode={mode} />
          <SessionCard acct={active} />
          <SignMessageCard acct={active} />
        </div>
      )}
    </div>
  );
}
