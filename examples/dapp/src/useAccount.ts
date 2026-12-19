import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import { type FileInput, normalizeId, type QuiltMessage, type SealedFrame, type SendInput, type SessionAuthority, type StreamState, type WalrusItem, walrusItems } from '@voidwirexyz/msg-sdk';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { balanceOf, type BurnerName, loadBurner, replaceBurner, requestFaucet } from './accounts.ts';
import type { Mode } from './config.ts';
import { byPosition } from './posts.ts';
import { makeClient } from './quilt.ts';
import type { Channel } from './seed.ts';

export type ChannelState = {
  access: 'checking' | 'ok' | 'locked';
  /** History is read only once the channel is opened on screen. Until then only live messages arrive. */
  load: 'idle' | 'loading' | 'ready' | 'error';
  lockReason?: string;
  messages: Record<string, QuiltMessage>;
  loadError?: string;
  unread: number;
};

export type SignResult = { message: string; signature: string; valid: boolean };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const emptyChannel = (): ChannelState => ({ access: 'checking', load: 'idle', messages: {}, unread: 0 });

/** Newest position among a channel's messages, if it has any. */
const newestPosition = (messages: Record<string, QuiltMessage>) => Object.values(messages).sort(byPosition).at(-1)?.position;

/**
 * One burner: wallet, session, channel history and the live stream. Every
 * account stays connected; `active` says whether it is the one on screen, so
 * messages that arrive while it isn't count as unread.
 */
export function useAccount(name: BurnerName, mode: Mode, gatewayUrl: string, channels: Channel[], onChannelCreated: (c: Channel) => void, active = true) {
  const [kp, setKp] = useState(() => loadBurner(name));
  const address = kp.toSuiAddress();
  const client = useMemo(() => makeClient(kp, mode, gatewayUrl), [kp, mode, gatewayUrl]);

  const [balance, setBalance] = useState<bigint | null>(null);
  const [balanceError, setBalanceError] = useState<string>();
  const [session, setSession] = useState<SessionAuthority>();
  const [stream, setStream] = useState<StreamState>('idle');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [chan, setChan] = useState<Record<string, ChannelState>>({});
  const [open, setOpen] = useState<string>();
  const openRef = useRef(open);
  openRef.current = open;
  const chanRef = useRef(chan);
  chanRef.current = chan;
  const activeRef = useRef(active);
  activeRef.current = active;
  // Channels whose history is being read, and a counter that a sign-out or new client bumps
  // so a read still in flight from before doesn't write into the fresh state.
  const loadingRef = useRef(new Set<string>());
  const epochRef = useRef(0);
  const resetChannels = useCallback(() => {
    epochRef.current++;
    loadingRef.current.clear();
    setChan({});
  }, []);

  // ---------- wallet ----------

  const refreshBalance = useCallback(async () => {
    try {
      setBalance(await balanceOf(address));
      setBalanceError(undefined);
    } catch (e) {
      setBalanceError(errText(e));
    }
  }, [address]);

  useEffect(() => {
    void refreshBalance();
    const t = setInterval(refreshBalance, 15_000);
    return () => clearInterval(t);
  }, [refreshBalance]);

  const faucet = useCallback(async () => {
    setBusy('Asking the testnet faucet…');
    try {
      await requestFaucet(address);
      setTimeout(refreshBalance, 3000);
    } catch (e) {
      setError(`Faucet API: ${errText(e)}. Use the web faucet link instead.`);
    } finally {
      setBusy(undefined);
    }
  }, [address, refreshBalance]);

  const newBurner = useCallback(() => {
    client.close();
    setKp(replaceBurner(name));
  }, [client, name]);

  // ---------- session ----------

  useEffect(() => {
    setSession(undefined);
    resetChannels();
    setStream('idle');
    return () => client.close();
  }, [client, resetChannels]);

  const login = useCallback(async () => {
    setBusy('Signing in…');
    setError(undefined);
    try {
      setSession(await client.connect());
    } catch (e) {
      setError(`Login failed: ${errText(e)}`);
    } finally {
      setBusy(undefined);
    }
  }, [client]);

  const logout = useCallback(() => {
    client.close();
    client.session = undefined;
    setSession(undefined);
    resetChannels();
    setStream('idle');
  }, [client, resetChannels]);

  const signMessage = useCallback(
    async (message: string): Promise<SignResult> => {
      const bytes = new TextEncoder().encode(message);
      const { signature } = await kp.signPersonalMessage(bytes);
      const valid = await verifyPersonalMessageSignature(bytes, signature, { address, offline: true } as any).then(
        () => true,
        () => false,
      );
      return { message, signature, valid };
    },
    [kp, address],
  );

  // ---------- channels: history, then live ----------

  const upsert = useCallback((m: QuiltMessage, live: boolean) => {
    setChan((prev) => {
      const c = prev[m.threadId] ?? emptyChannel();
      const known = !!c.messages[m.msgId];
      return {
        ...prev,
        [m.threadId]: { ...c, messages: { ...c.messages, [m.msgId]: m }, unread: c.unread + (live && !known && m.sender !== address && !(activeRef.current && openRef.current === m.threadId) ? 1 : 0) },
      };
    });
  }, [address]);

  // A sealed frame says where each message landed: its pack's QuiltPatchId and its slot (5.6, 7.2).
  // In dev mode the mock's sealing is simulated, so the frame is all there is. On testnet the
  // frame is only the gateway's word: the SDK reads each message back from its pack on Walrus,
  // checks the announcement on Sui, and that verified copy replaces the live one.
  const markSealed = useCallback(
    (f: SealedFrame) => {
      const verified = mode !== 'dev';
      setChan((prev) => {
        const next = { ...prev };
        for (const s of f.messages) {
          for (const [tid, c] of Object.entries(next)) {
            const m = c.messages[s.msg_id];
            if (!m) continue;
            const position = m.checks.position === 'mismatch' || verified ? m.checks.position : 'sealed';
            next[tid] = { ...c, messages: { ...c.messages, [s.msg_id]: { ...m, status: 'sealed', quiltPatchId: s.quilt_patch_id, slot: s.slot, checks: { ...m.checks, position } } } };
          }
        }
        return next;
      });
      if (!verified) return;
      const byThread = new Map<string, WalrusItem[]>();
      for (const item of walrusItems(f)) {
        const tid = Object.keys(chanRef.current).find((t) => chanRef.current[t].messages[item.msg_id!]);
        if (tid) byThread.set(tid, [...(byThread.get(tid) ?? []), { ...item, position: chanRef.current[tid].messages[item.msg_id!].position }]);
      }
      for (const [tid, items] of byThread) {
        client.messages.fromWalrus(tid, items).then(
          (ms) => ms.forEach((m) => upsert(m, false)),
          (e) => console.warn('reading sealed messages from Walrus failed', e),
        );
      }
    },
    [mode, client, upsert],
  );

  // Every channel is subscribed live from sign-in, so unread counts work everywhere, but a
  // channel's access check and history are read only when it is opened (loadChannel below).
  // A resubscribe (the channel list changed) resumes loaded channels after their newest message.
  const channelIds = channels.map((c) => c.threadId).join(',');
  useEffect(() => {
    if (!session || channels.length === 0) return;
    let cancelled = false;
    let unsub: (() => void) | undefined;
    const after: Record<string, string> = {};
    for (const ch of channels) {
      const c = chanRef.current[ch.threadId];
      if (c?.load === 'ready') after[ch.threadId] = newestPosition(c.messages) ?? '0.0';
    }
    (async () => {
      unsub = await client.messages.subscribe(
        channels.map((c) => c.threadId),
        {
          onMessage: (m) => upsert(m, true),
          onSealed: markSealed,
          onState: (s, detail) => {
            setStream(s);
            if (s === 'reconnecting' && detail) setError(`Stream: ${detail}`);
            if (s === 'ready') setError(undefined);
          },
          // The gateway dropped one community, e.g. not_member: this burner isn't (or is no longer) a member. Lock it, not the app.
          onEnded: (threadId, e) =>
            setChan((prev) => ({ ...prev, [threadId]: { ...(prev[threadId] ?? emptyChannel()), access: 'locked', lockReason: `No live updates: ${e.message}` } })),
          onError: (e) => {
            if (!e.thread_id) setError(`Gateway: ${e.code}: ${e.message}`);
          },
        },
        { after },
      );
      if (cancelled) unsub();
    })().catch((e) => setError(errText(e)));
    return () => {
      cancelled = true;
      unsub?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, client, channelIds, upsert, markSealed]);

  /**
   * Checks access to a channel and reads its recent history, once. Live messages that came in
   * before or during the read are kept. A failed read is tried again the next time it is opened.
   */
  const loadChannel = useCallback(
    async (threadId: string) => {
      const st = chanRef.current[threadId]?.load;
      if (st === 'ready' || loadingRef.current.has(threadId)) return;
      const epoch = epochRef.current;
      loadingRef.current.add(threadId);
      setChan((prev) => ({ ...prev, [threadId]: { ...(prev[threadId] ?? emptyChannel()), load: 'loading', loadError: undefined } }));
      let access: ChannelState['access'] = 'checking';
      let lockReason: string | undefined;
      let loadError: string | undefined;
      let messages: QuiltMessage[] = [];
      try {
        const r = await client.threads.canRead(threadId);
        access = r.ok ? 'ok' : 'locked';
        lockReason = r.ok ? undefined : r.reason;
        messages = (await client.messages.history(threadId, { limit: 100 })).messages;
      } catch (e) {
        loadError = errText(e);
      }
      if (epoch !== epochRef.current) return;
      loadingRef.current.delete(threadId);
      setChan((prev) => {
        const c = prev[threadId] ?? emptyChannel();
        return {
          ...prev,
          [threadId]: {
            ...c,
            access,
            lockReason,
            load: loadError ? 'error' : 'ready',
            loadError,
            messages: { ...Object.fromEntries(messages.map((m) => [m.msgId, m])), ...c.messages },
          },
        };
      });
    },
    [client],
  );

  // A channel's history is read when it is on screen: signed in, this account showing, channel open.
  useEffect(() => {
    if (session && active && open) void loadChannel(open);
  }, [session, active, open, loadChannel]);

  /** Fetches recent history again and merges it in. */
  const reload = useCallback(
    async (threadId: string) => {
      const { messages } = await client.messages.history(threadId, { limit: 100 });
      setChan((prev) => {
        const c = prev[threadId] ?? { ...emptyChannel(), access: 'ok' as const };
        return { ...prev, [threadId]: { ...c, messages: { ...c.messages, ...Object.fromEntries(messages.map((m) => [m.msgId, m])) } } };
      });
    },
    [client],
  );

  // Coming on screen reads the open channel.
  useEffect(() => {
    if (active && open) setChan((prev) => (prev[open]?.unread ? { ...prev, [open]: { ...prev[open], unread: 0 } } : prev));
  }, [active, open]);

  const unreadTotal = Object.values(chan).reduce((n, c) => n + c.unread, 0);

  const openChannel = useCallback((threadId: string) => {
    setOpen(threadId);
    setChan((prev) => (prev[threadId] ? { ...prev, [threadId]: { ...prev[threadId], unread: 0 } } : prev));
  }, []);

  // ---------- sending ----------

  const send = useCallback(
    async (threadId: string, input: SendInput) => {
      setError(undefined);
      try {
        const r = await client.messages.send(threadId, input);
        if (r.state === 'failed') throw new Error(`${r.error?.code}: ${r.error?.message}`);
        if (r.state === 'queued') throw new Error(`queued for retry: ${r.error?.message ?? 'gateway unreachable'}`);
        // The stream normally echoes our own message back. If it is down, read it from history.
        setTimeout(() => {
          if (!chanRef.current[threadId]?.messages[r.msgId]) reload(threadId).catch(() => {});
        }, 1500);
        return r;
      } catch (e) {
        setError(`Send failed: ${errText(e)}`);
        throw e;
      }
    },
    [client, reload],
  );

  const createChannel = useCallback(
    async (input: { label: string; members: string[]; orgs?: string[]; text?: string; attachments?: FileInput[] }) => {
      setBusy('Creating channel…');
      setError(undefined);
      try {
        const members = [...new Set([address, ...input.members].map(normalizeId))];
        const t = await client.threads.create({ members, ous: input.orgs?.length ? input.orgs : undefined, label: input.label });
        const ch: Channel = { threadId: t.threadId, label: input.label };
        onChannelCreated(ch);
        setOpen(t.threadId);
        if (input.text || input.attachments?.length) {
          const r = await client.messages.send(t.threadId, { text: input.text ?? '', attachments: input.attachments });
          if (r.state !== 'accepted' && r.state !== 'sealed') throw new Error(`the community was created, but the first post was not accepted: ${r.error?.message ?? r.state}`);
        }
        return ch;
      } catch (e) {
        setError(`Create failed: ${errText(e)}`);
        throw e;
      } finally {
        setBusy(undefined);
      }
    },
    [client, address, onChannelCreated],
  );

  /**
   * Admin changes to who can read a community. Additions don't rotate the key; removals
   * rotate it in the same transaction, so removed people and boards can't read what follows (6.1).
   */
  const changeAccess = useCallback(
    async (threadId: string, c: { addPeople?: string[]; removePeople?: string[]; addOrgs?: string[]; removeOrgs?: string[] }) => {
      setError(undefined);
      try {
        if (c.addPeople?.length) {
          setBusy('Adding members…');
          await client.threads.addMembers(threadId, c.addPeople);
        }
        if (c.addOrgs?.length) {
          setBusy('Attaching orgs…');
          await client.threads.addOus(threadId, c.addOrgs);
        }
        if (c.removePeople?.length) {
          setBusy('Removing members and rotating the key…');
          await client.threads.removeMembers(threadId, c.removePeople);
        }
        if (c.removeOrgs?.length) {
          setBusy('Detaching orgs and rotating the key…');
          await client.threads.removeOus(threadId, c.removeOrgs);
        }
      } catch (e) {
        setError(`Access change failed: ${errText(e)}`);
        throw e;
      } finally {
        setBusy(undefined);
      }
    },
    [client],
  );

  const download = useCallback((m: QuiltMessage, index: number) => client.attachments.download(m, index), [client]);

  return {
    name,
    address,
    client,
    balance,
    balanceError,
    refreshBalance,
    faucet,
    newBurner,
    session,
    login,
    logout,
    signMessage,
    stream,
    busy,
    error,
    setError,
    chan,
    unreadTotal,
    open,
    openChannel,
    loadChannel,
    reload,
    send,
    createChannel,
    changeAccess,
    download,
  };
}

export type Account = ReturnType<typeof useAccount>;
