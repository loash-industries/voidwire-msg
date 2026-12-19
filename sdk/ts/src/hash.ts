// BLAKE2b-256 and the frozen domain separators (spec 5, Appendix B).

import { blake2b } from '@noble/hashes/blake2.js';
import { type Bytes, concat, utf8 } from './bytes.ts';

export const DOMAIN_PREFIX = 'voidwire-msg/v1/';

export type DomainName = 'envelope' | 'request' | 'chunk' | 'gateway-url' | 'tag/thread' | 'tag/address' | 'tag/ou' | 'ou-thread' | `tag/${string}`;

export const domain = (name: DomainName): Bytes => utf8.encode(DOMAIN_PREFIX + name) as Bytes;

export const blake2b256 = (...parts: Uint8Array[]): Bytes => blake2b(concat(...parts), { dkLen: 32 }) as Bytes;
