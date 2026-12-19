// Entity search on voidwire.xyz: game characters (with their wallet address)
// and Armature orgs, by partial name or by ID. The dev server forwards
// /voidwire/search and adds the API key (vite.config.ts), so the key never
// reaches the browser.

import { normalizeId } from '@voidwirexyz/msg-sdk';
import { useEffect, useState } from 'react';

export type VoidwireCharacter = { object_id: string; address: string; name: string; tribe_id?: number };
export type VoidwireOrg = { org_id: string; name: string; root_org_id: string; root_name: string; depth: number; treasury_id?: string };
export type SearchResult = { characters: VoidwireCharacter[]; orgs: VoidwireOrg[] };

export class SearchError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export async function searchEntities(q: string, signal?: AbortSignal): Promise<SearchResult> {
  const r = await fetch(`/voidwire/search?q=${encodeURIComponent(q)}`, { signal });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new SearchError(body.reason ?? body.error ?? `search failed: HTTP ${r.status}`, body.error);
  const result = { characters: body.characters ?? [], orgs: body.orgs ?? [] };
  remember(result);
  return result;
}

/** A 0x Sui address or object ID, normalized, or null. */
export function asSuiId(s: string): string | null {
  const t = s.trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(t)) return null;
  try {
    return normalizeId(t);
  } catch {
    return null;
  }
}

// ---------- name book ----------
// Names seen in search results, by address and by org ID, so bylines and access lists
// show names instead of hex. Kept in this browser only.

const KEY = 'quilt-demo/names';
type Book = Record<string, { name: string; kind: 'person' | 'org' }>;
let book: Book = JSON.parse(localStorage.getItem(KEY) ?? '{}');
const listeners = new Set<() => void>();

function remember(r: SearchResult) {
  let changed = false;
  const put = (id: string, name: string, kind: 'person' | 'org') => {
    const k = normalizeId(id);
    if (book[k]?.name === name) return;
    book = { ...book, [k]: { name, kind } };
    changed = true;
  };
  for (const c of r.characters) if (c.address) put(c.address, c.name, 'person');
  for (const o of r.orgs) put(o.org_id, o.name, 'org');
  if (changed) {
    localStorage.setItem(KEY, JSON.stringify(book));
    listeners.forEach((l) => l());
  }
}

export const nameOf = (id: string): string | undefined => {
  try {
    return book[normalizeId(id)]?.name;
  } catch {
    return undefined;
  }
};

/** The name book, re-rendering when it grows. */
export function useNameBook(): Book {
  const [b, setB] = useState(book);
  useEffect(() => {
    const l = () => setB(book);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return b;
}

/** Looks up names for IDs the book doesn't have yet, by searching each ID. */
export async function resolveNames(ids: string[]) {
  const missing = [...new Set(ids.map((i) => normalizeId(i)))].filter((i) => !book[i]);
  await Promise.all(missing.map((id) => searchEntities(id).catch(() => undefined)));
}
