// A stand-in for @mysten/seal on localnet, which runs no Seal key servers.
// Ciphertexts carry Seal's real EncryptedObject header, which the Move package
// checks. decrypt dry-runs the seal_approve transaction on chain as the session
// key's address, as a key server does, and returns the DEK only if it passes.
// Use: vi.mock('@mysten/seal', async (orig) => (await import('./helpers/seal-stub.ts')).sealStub(orig));

import { Transaction } from '@mysten/sui/transactions';

export const FAKE_SEAL_SERVER = '0x00000000000000000000000000000000000000000000000000000000005ea100';

export async function sealStub(importOriginal: () => Promise<any>) {
  const real: any = await importOriginal();
  class SealClient {
    constructor(private o: any) {}
    async encrypt({ threshold, packageId, id, data }: any) {
      const services = this.o.serverConfigs.map((c: any) => c.objectId);
      return { encryptedObject: fakeCiphertext(real, { packageId, id, services, threshold, data }), key: new Uint8Array(32) };
    }
    async decrypt({ data, sessionKey, txBytes }: any) {
      const eo = real.EncryptedObject.parse(data);
      const tx = Transaction.fromKind(txBytes);
      tx.setSender(sessionKey.getAddress());
      const r: any = await this.o.suiClient.simulateTransaction({ transaction: tx, checksEnabled: false });
      const t = r.Transaction ?? r.FailedTransaction;
      if (r.$kind !== 'Transaction' || t?.effects?.status?.success === false) throw new real.NoAccessError('seal_approve aborted');
      if (eo.ciphertext.$kind !== 'Aes256Gcm') throw new real.InvalidCiphertextError('Invalid ciphertext type');
      return new Uint8Array(eo.ciphertext.Aes256Gcm.blob);
    }
  }
  return { ...real, SealClient };
}

/** A Seal EncryptedObject with a real header and the DEK in the clear. `plain` makes one that won't decrypt. */
export function fakeCiphertext(S: any, o: { packageId: string; id: string; services: string[]; threshold: number; data: Uint8Array; plain?: boolean }) {
  return S.EncryptedObject.serialize({
    version: 0,
    packageId: o.packageId,
    id: o.id,
    services: o.services.map((s: string) => [s, 0]),
    threshold: o.threshold,
    encryptedShares: { BonehFranklinBLS12381: { nonce: new Uint8Array(96), encryptedShares: o.services.map(() => new Uint8Array(32)), encryptedRandomness: new Uint8Array(32) } },
    ciphertext: o.plain ? { Plain: {} } : { Aes256Gcm: { blob: o.data, aad: null } },
  }).toBytes();
}
