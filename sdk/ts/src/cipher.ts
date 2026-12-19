// AES-256-GCM through WebCrypto, available in browsers (secure contexts) and Node.
// Output is ciphertext with the 16-byte tag appended, as spec 5.3 and the registry say.

import { type Bytes, bytes, randomBytes } from './bytes.ts';
import { Cipher } from './names.ts';

export const NONCE_BYTES = 12;
export const KEY_BYTES = 32;
export const TAG_BYTES = 16;

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('WebCrypto is unavailable. Browsers only expose it on https or localhost.');
  return s;
};

async function importKey(key: Uint8Array, usage: KeyUsage) {
  if (key.length !== KEY_BYTES) throw new Error(`aes-256-gcm needs a 32-byte key, got ${key.length}`);
  return subtle().importKey('raw', bytes(key), { name: 'AES-GCM' }, false, [usage]);
}

export async function aesGcmEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Bytes> {
  const k = await importKey(key, 'encrypt');
  const out = await subtle().encrypt({ name: 'AES-GCM', iv: bytes(nonce), additionalData: bytes(aad), tagLength: 128 }, k, bytes(plaintext));
  return new Uint8Array(out);
}

export async function aesGcmDecrypt(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Bytes> {
  const k = await importKey(key, 'decrypt');
  const out = await subtle().decrypt({ name: 'AES-GCM', iv: bytes(nonce), additionalData: bytes(aad), tagLength: 128 }, k, bytes(ciphertext));
  return new Uint8Array(out);
}

export const newKey = () => randomBytes(KEY_BYTES);
export const newNonce = () => randomBytes(NONCE_BYTES);

export const SUPPORTED_CIPHERS: readonly string[] = [Cipher.Aes256Gcm];
