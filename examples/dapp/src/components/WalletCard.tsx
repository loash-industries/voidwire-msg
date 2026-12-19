import { delegationMessage } from '@voidwirexyz/msg-sdk';
import { useState } from 'react';
import { formatSui } from '../accounts.ts';
import { explorerUrl, faucetUrl, MIN_BALANCE_MIST, type Mode } from '../config.ts';
import type { Account, SignResult } from '../useAccount.ts';

export function WalletCard({ acct, mode }: { acct: Account; mode: Mode }) {
  const low = acct.balance !== null && acct.balance < MIN_BALANCE_MIST;
  const [copied, setCopied] = useState(false);
  return (
    <section className="card">
      <header>
        <h3>Wallet</h3>
        <span className="muted small" title="A throwaway Sui testnet key, kept in this browser's storage">
          burner, Sui testnet
        </span>
      </header>
      <div className="row">
        <code className="addr" title={acct.address}>
          {acct.address.slice(0, 10)}…{acct.address.slice(-6)}
        </code>
        <button
          className="link"
          onClick={() => {
            void navigator.clipboard.writeText(acct.address);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
        >
          {copied ? 'copied' : 'copy'}
        </button>
        <a className="link" href={explorerUrl(acct.address)} target="_blank" rel="noreferrer">
          explorer ↗
        </a>
      </div>
      <div className="row">
        <span>Balance:</span>
        <strong>{acct.balance === null ? (acct.balanceError ? 'unavailable' : '…') : formatSui(acct.balance)}</strong>
        <button className="link" onClick={() => void acct.refreshBalance()}>
          refresh
        </button>
      </div>
      {low && mode === 'dev' && (
        <div className="notice warn small row">
          <span>
            No testnet SUI yet. Dev mode doesn't need it, testnet mode does.
          </span>
          <a className="link" href={faucetUrl(acct.address)} target="_blank" rel="noreferrer">
            Get some from the faucet ↗
          </a>
        </div>
      )}
      {low && mode === 'testnet' && (
        <div className="notice warn">
          <p>
            <strong>This burner needs testnet SUI.</strong> Creating communities and rotating keys are Sui transactions, so it needs about 0.05 SUI for gas.
          </p>
          <div className="row">
            <a className="button" href={faucetUrl(acct.address)} target="_blank" rel="noreferrer">
              Open the Sui faucet ↗
            </a>
            <button onClick={() => void acct.faucet()} disabled={!!acct.busy}>
              Request through the API
            </button>
          </div>
          <p className="muted small">The link fills in this address. The balance refreshes every 15 seconds.</p>
        </div>
      )}
      {acct.balanceError && <p className="muted small">Balance lookup failed: {acct.balanceError}</p>}
      <details className="small">
        <summary>Burner options</summary>
        <button className="danger" onClick={() => confirm(`Replace Burner ${acct.name}? Its key and any SUI on it are lost.`) && acct.newBurner()}>
          Replace with a new key
        </button>
      </details>
    </section>
  );
}

export function SessionCard({ acct }: { acct: Account }) {
  const s = acct.session;
  return (
    <section className="card">
      <header>
        <h3>Session</h3>
        <span className={`pill ${s ? 'ok' : ''}`}>{s ? 'signed in' : 'signed out'}</span>
      </header>
      {!s ? (
        <>
          <p className="small">
            Signing in asks the wallet for one signature. It authorizes a session key, which then signs every message and request, so sending never prompts
            again.
          </p>
          <button className="primary" onClick={() => void acct.login()} disabled={!!acct.busy}>
            Log in
          </button>
        </>
      ) : (
        <>
          <div className="small">
            Auth type <code>{s.authType}</code>, expires {new Date(s.expiresAtMs).toLocaleTimeString()}. Live stream: <span className={`pill ${acct.stream === 'ready' ? 'ok' : ''}`}>{acct.stream}</span>
          </div>
          <details className="small">
            <summary>What the wallet signed</summary>
            <p className="muted">
              {s.authType === 'session'
                ? 'The Voidwire Msg delegation text (spec 5.2). It authorizes the session key below to sign as this address until it expires:'
                : "Seal's session key message. Gateways accept it as the delegation too, so one signature covers both (spec 5.2):"}
            </p>
            <pre className="block">{delegationMessage(s.authType, s.delegation)}</pre>
          </details>
          <button onClick={acct.logout}>Log out</button>
        </>
      )}
    </section>
  );
}

export function SignMessageCard({ acct }: { acct: Account }) {
  const [text, setText] = useState('Hello from Voidwire Msg');
  const [result, setResult] = useState<SignResult>();
  const [err, setErr] = useState<string>();
  return (
    <section className="card">
      <header>
        <h3>Sign a message</h3>
      </header>
      <div className="row">
        <input value={text} onChange={(e) => setText(e.target.value)} aria-label="Message to sign" />
        <button
          onClick={async () => {
            setErr(undefined);
            try {
              setResult(await acct.signMessage(text));
            } catch (e) {
              setErr(String(e));
            }
          }}
        >
          Sign
        </button>
      </div>
      {result && (
        <div className="small">
          <div>
            Sui personal-message signature, {result.valid ? <span className="ok-text">verified against {acct.address.slice(0, 8)}…</span> : <span className="bad-text">did not verify</span>}
          </div>
          <code className="block">{result.signature}</code>
        </div>
      )}
      {err && <p className="bad-text small">{err}</p>}
    </section>
  );
}
