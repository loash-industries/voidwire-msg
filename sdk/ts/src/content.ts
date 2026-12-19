// Message content (spec 5.3): a typed, versioned Content wrapper and the v1 `text` kind.

import * as B from './bcs.ts';
import { asBytes, type Bytes } from './bytes.ts';
import { ContentKind, TEXT_VERSION, TextFormat } from './names.ts';

export type Principal = { type: string; id: Uint8Array };

export type AttachmentRefValue = {
  first_chunk: number;
  chunk_count: number;
  name: string;
  mime: string;
  size: bigint;
  plaintext_hash: Uint8Array;
  key: Uint8Array;
  ext: B.ExtensionValue[];
};

export type TextValue = {
  format: 'plain' | 'markdown' | string;
  text: string;
  attachments: AttachmentRefValue[];
  mentions: Principal[];
};

export type ContentValue = { kind: string; version: number; data: Bytes; ext: B.ExtensionValue[] };

export function encodeContent(kind: string, version: number, data: Uint8Array, ext: B.ExtensionValue[] = []): Bytes {
  return B.Content.serialize({ kind, version, data, ext }).toBytes() as Bytes;
}

export function encodeTextContent(t: TextValue, ext: B.ExtensionValue[] = []): Bytes {
  const data = B.Text.serialize({ ...t, format: t.format || TextFormat.Markdown }).toBytes();
  return encodeContent(ContentKind.Text, TEXT_VERSION, data, ext);
}

export function decodeContent(bytes: Uint8Array): ContentValue {
  const c = B.Content.parse(bytes);
  return { kind: c.kind, version: c.version, data: asBytes(c.data), ext: c.ext.map(normExt) };
}

export function decodeText(data: Uint8Array): TextValue {
  const t = B.Text.parse(data);
  return {
    format: t.format,
    text: t.text,
    attachments: t.attachments.map((a: any) => ({
      first_chunk: a.first_chunk,
      chunk_count: a.chunk_count,
      name: a.name,
      mime: a.mime,
      size: BigInt(a.size),
      plaintext_hash: asBytes(a.plaintext_hash),
      key: asBytes(a.key),
      ext: a.ext.map(normExt),
    })),
    mentions: t.mentions.map((m: any) => ({ type: m.type, id: asBytes(m.id) })),
  };
}

export const normExt = (e: any): B.ExtensionValue => ({ name: e.name, critical: e.critical, data: asBytes(e.data) });
