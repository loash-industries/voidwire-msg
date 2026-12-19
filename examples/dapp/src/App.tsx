import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { formatSui, loadBurner } from './accounts.ts';
import { AccountMenu } from './components/AccountMenu.tsx';
import { Forum } from './components/Forum.tsx';
import type { Names } from './components/Message.tsx';
import { loadSettings, MIN_BALANCE_MIST, type Mode, saveSettings, type Settings, START_GATEWAY_HINT, testnetDeployment } from './config.ts';
import { type Channel, loadChannels, saveChannels, seedDemoChannels } from './seed.ts';
import { useAccount } from './useAccount.ts';
import { useNameBook } from './voidwire.ts';

type ActiveName = 'A' | 'B';

export function App() {
  const [settings, setSettings] = useState(loadSettings);
  const update = (next: Settings) => {
    saveSettings(next);
    setSettings(next);
  };
  const { mode, gateways } = settings;
  const gatewayUrl = gateways[mode];
  // A new mode or gateway starts a fresh workspace: new clients, sessions and channel list.
  // Switching modes also switches to that mode's gateway.
  return (
    <Workspace
      key={`${mode}|${gatewayUrl}`}
      mode={mode}
      gatewayUrl={gatewayUrl}
      onMode={(m) => update({ ...settings, mode: m })}
      onGateway={(u) => update({ ...settings, gateways: { ...gateways, [mode]: u } })}
    />
  );
}

function Workspace({ mode, gatewayUrl, onMode, onGateway }: { mode: Mode; gatewayUrl: string; onMode: (m: Mode) => void; onGateway: (u: string) => void }) {
  const [channels, setChannels] = useState<Channel[]>(() => loadChannels(mode, gatewayUrl));
  const [activeName, setActiveName] = useState<ActiveName>(() => (localStorage.getItem('quilt-demo/active') === 'B' ? 'B' : 'A'));
  useEffect(() => localStorage.setItem('quilt-demo/active', activeName), [activeName]);

  const addChannel = useCallback(
    (c: Channel) =>
      setChannels((prev) => {
        if (prev.some((p) => p.threadId === c.threadId)) return prev;
        const next = [...prev, c];
        saveChannels(mode, gatewayUrl, next);
        return next;
      }),
    [mode, gatewayUrl],
  );

  // Both accounts stay signed in and subscribed; only one is on screen.
  const a = useAccount('A', mode, gatewayUrl, channels, addChannel, activeName === 'A');
  const b = useAccount('B', mode, gatewayUrl, channels, addChannel, activeName === 'B');
  const accounts = [a, b];
  const active = activeName === 'A' ? a : b;

  const seederAddress = useMemo(() => loadBurner('seeder').toSuiAddress(), []);
  // Names found through search label everyone else (voidwire.ts). The burners keep theirs.
  const book = useNameBook();
  const names: Names = useMemo(
    () => ({
      ...Object.fromEntries(Object.entries(book).filter(([, v]) => v.kind === 'person').map(([k, v]) => [k, v.name])),
      [a.address]: 'Burner A',
      [b.address]: 'Burner B',
      [seederAddress]: 'seeder',
    }),
    [book, a.address, b.address, seederAddress],
  );
  const people = (self: string) =>
    [
      { name: 'Burner A', address: a.address },
      { name: 'Burner B', address: b.address },
      { name: 'seeder', address: seederAddress },
    ].filter((p) => p.name !== `Burner ${self}`);

  return (
    <>
      <TopBar mode={mode} gatewayUrl={gatewayUrl} onMode={onMode} onGateway={onGateway}>
        <AccountMenu accounts={accounts} active={active} mode={mode} onSwitch={(n) => setActiveName(n as ActiveName)} />
      </TopBar>
      <div className="page">
        <SeedBar mode={mode} gatewayUrl={gatewayUrl} channels={channels} aBalance={a.balance} onSeeded={(cs) => cs.forEach(addChannel)} />
        {mode === 'dev' && (
          <p className="dev-note small">
            Dev mode: thread keys are kept in this browser's storage and handed out only to members, which simulates Seal. Messages, signatures, encryption, the gateway and the stream are real.
            Testnet mode uses the Move package and Seal key servers.
          </p>
        )}
        {/* Each account keeps its own place (community, open post, drafts) while the other is on screen. */}
        {accounts.map((acct) => (
          <div key={acct.name} hidden={acct !== active}>
            <Forum acct={acct} mode={mode} channels={channels} names={names} people={people(acct.name)} onAddChannel={addChannel} />
          </div>
        ))}
      </div>
    </>
  );
}

function SeedBar({ mode, gatewayUrl, channels, aBalance, onSeeded }: { mode: Mode; gatewayUrl: string; channels: Channel[]; aBalance: bigint | null; onSeeded: (c: Channel[]) => void }) {
  const [log, setLog] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<string>();
  if (channels.some((c) => c.demo)) return null;
  const needsGas = mode === 'testnet' && (aBalance === null || aBalance < 3n * MIN_BALANCE_MIST);
  const run = async () => {
    setRunning(true);
    setErr(undefined);
    setLog([]);
    try {
      onSeeded(await seedDemoChannels(mode, gatewayUrl, (s) => setLog((l) => [...l, s])));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  };
  return (
    <div className="seed-bar">
      <div className="row">
        <span className="small">
          Pre-fill two communities: <strong>q/general</strong> (Burner A and Burner B are members) and <strong>q/council</strong> (neither is).
        </span>
        <span className="spacer" />
        <button className="primary" disabled={running || needsGas} onClick={() => void run()}>
          {running ? 'Setting up…' : 'Set up demo communities'}
        </button>
      </div>
      {needsGas && <p className="small warn-text">Testnet: Burner A needs at least {formatSui(3n * MIN_BALANCE_MIST)} for two thread transactions and the seeder's gas. The faucet link is in the account menu.</p>}
      {log.length > 0 && <div className="muted small">{log.at(-1)}</div>}
      {err && <p className="bad-text small">{err}</p>}
    </div>
  );
}

type GatewayStatus = { state: 'checking' } | { state: 'ok'; gateway: string; mock: boolean; info: Record<string, unknown>; mismatch?: string } | { state: 'down'; error: string };

/** Why this gateway can't serve this mode, if it can't: dev needs an unanchored gateway, testnet one anchored to the testnet package. */
function modeMismatch(mode: Mode, info: { unanchored?: boolean; network?: string; package?: { original_id?: string } }): string | undefined {
  if (mode === 'dev') return info.unanchored ? undefined : `This gateway is anchored to ${info.network ?? 'a chain'}. Dev mode needs an unanchored one.`;
  if (info.unanchored) return 'This gateway is unanchored (dev). Testnet mode needs one anchored to the testnet package.';
  if (info.network !== 'testnet') return `This gateway is on ${info.network ?? 'another network'}, not testnet.`;
  const want = testnetDeployment?.original_package_id;
  if (want && info.package?.original_id && BigInt(info.package.original_id) !== BigInt(want)) return `This gateway serves package ${info.package.original_id.slice(0, 10)}…, not the testnet deployment's ${want.slice(0, 10)}….`;
  return undefined;
}

function TopBar({ mode, gatewayUrl, onMode, onGateway, children }: { mode: Mode; gatewayUrl: string; onMode: (m: Mode) => void; onGateway: (u: string) => void; children: ReactNode }) {
  const [url, setUrl] = useState(gatewayUrl);
  const [status, setStatus] = useState<GatewayStatus>({ state: 'checking' });
  useEffect(() => setUrl(gatewayUrl), [gatewayUrl]);
  useEffect(() => {
    let live = true;
    const check = async () => {
      try {
        const r = await fetch(`${gatewayUrl.replace(/\/$/, '')}/v1/info`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const info = await r.json();
        if (live) setStatus({ state: 'ok', gateway: String(info.gateway), mock: !!info.mock, info, mismatch: modeMismatch(mode, info) });
      } catch (e) {
        if (live) setStatus({ state: 'down', error: e instanceof Error ? e.message : String(e) });
      }
    };
    void check();
    const t = setInterval(check, 10_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [mode, gatewayUrl]);

  const commit = () => {
    const u = url.trim().replace(/\/$/, '');
    if (u && u !== gatewayUrl) onGateway(u);
  };

  return (
    <header className="topbar">
      <h1>Voidwire Msg demo</h1>
      <nav className="tabs" aria-label="Mode">
        <button className={mode === 'dev' ? 'active' : ''} onClick={() => onMode('dev')}>
          Dev
        </button>
        <button
          className={mode === 'testnet' ? 'active' : ''}
          disabled={!testnetDeployment}
          title={testnetDeployment ? 'Sui testnet + Seal' : 'Needs deploy/testnet/deployment.json (the Move package is not published on testnet yet)'}
          onClick={() => onMode('testnet')}
        >
          Testnet
        </button>
      </nav>
      <label className="gateway">
        Gateway
        <input value={url} onChange={(e) => setUrl(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} spellCheck={false} />
      </label>
      {status.state === 'ok' && (
        <span className={`pill ${status.mismatch ? 'warn' : 'ok'}`} title={status.mismatch ?? JSON.stringify(status.info, null, 2)}>
          ● {status.mock ? 'SDK mock gateway' : 'gateway'} {status.gateway.slice(0, 6)}…{status.gateway.slice(-4)}
          {status.mismatch && ` · wrong gateway for ${mode} mode`}
        </span>
      )}
      {status.state === 'checking' && <span className="pill">checking…</span>}
      {status.state === 'down' && (
        <span className="pill warn" title={status.error}>
          ● unreachable. Start one: <code>{START_GATEWAY_HINT[mode]}</code>
        </span>
      )}
      <span className="spacer" />
      {children}
    </header>
  );
}
