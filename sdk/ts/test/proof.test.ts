import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import { describe, expect, it } from 'vitest';
import { keypairWallet } from '../src/auth.ts';
import { canonicalGatewayUrl, isUnanchored, signUrlProof, verifyUrlProof } from '../src/gateway/proof.ts';
import type { GatewayInfo } from '../src/gateway/http.ts';

const GATEWAY = '0x' + '5e'.repeat(32);
const owner = Ed25519Keypair.generate();
// Stands in for a Sui client: the GatewayCap is owned by `owner`, and signatures
// are checked locally where a full node would check them.
const sui = (addr = owner.toSuiAddress()) => ({
  getObject: async () => ({ object: { owner: { $kind: 'AddressOwner', AddressOwner: addr } } }),
  core: {
    verifySignature: async (a: { personalMessage: Uint8Array; signature: string; address: string }) => ({
      valid: await verifyPersonalMessageSignature(a.personalMessage, a.signature, { address: a.address, offline: true }).then(
        () => true,
        () => false,
      ),
    }),
  },
});
const info = (proof: unknown): GatewayInfo => ({ protocol: 'voidwire-msg', api_versions: [1], gateway: GATEWAY, roles: [], package: { original_id: '0x' + '01'.repeat(32), current_id: '', version: '1' }, proof });

describe('gateway URL proof (7.2)', () => {
  it('canonicalizes the base URL', () => {
    expect(canonicalGatewayUrl('HTTPS://Gateway.Example/')).toBe('https://gateway.example');
    expect(canonicalGatewayUrl('https://gateway.example/relay/')).toBe('https://gateway.example/relay');
  });

  it("accepts a fresh proof from the cap's owner for this URL", async () => {
    const proof = await signUrlProof(keypairWallet(owner), { gateway: GATEWAY, url: 'https://Gateway.example/' });
    expect(await verifyUrlProof(info(proof), 'https://gateway.example', { suiClient: sui() })).toEqual({ ok: true, owner: owner.toSuiAddress() });
  });

  it('refuses another URL, another signer, a stale proof and a missing one', async () => {
    const proof = await signUrlProof(keypairWallet(owner), { gateway: GATEWAY, url: 'https://gateway.example' });
    expect((await verifyUrlProof(info(proof), 'https://evil.example', { suiClient: sui() })).ok).toBe(false);
    expect((await verifyUrlProof(info(proof), 'https://gateway.example', { suiClient: sui(Ed25519Keypair.generate().toSuiAddress()) })).ok).toBe(false);
    const old = await signUrlProof(keypairWallet(owner), { gateway: GATEWAY, url: 'https://gateway.example', issuedAtMs: Date.now() - 8 * 86_400_000 });
    expect(await verifyUrlProof(info(old), 'https://gateway.example', { suiClient: sui() })).toMatchObject({ ok: false, reason: /7 days/ });
    expect((await verifyUrlProof(info(undefined), 'https://gateway.example', { suiClient: sui() })).ok).toBe(false);
  });

  it('treats an all-zero package as an unanchored dev gateway', () => {
    expect(isUnanchored({ ...info(undefined), package: { original_id: '0x' + '0'.repeat(64), current_id: '', version: '0' } })).toBe(true);
    expect(isUnanchored(info(undefined))).toBe(false);
  });
});
