import { describe, expect, it } from 'vitest';
import { deriveThreadId } from '../src/index.ts';

// Vectors from move/scripts/derive_thread_id.py, which matched a thread created
// on localnet. The type tag uses the package's original ID.
const PKG = '0x5c1a7e0000000000000000000000000000000000000000000000000000c0ffee';
const REGISTRY = '0xabc12';
const CREATOR = '0x14de74f2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaf7f233';

describe('deriveThreadId', () => {
  it.each([
    [0n, '0x55ddd4eaa9ece4886f54dd334f8a37d647d47a974cfda557fa3afd4e235a9ade'],
    [1n, '0x3887dd194773b087cfe7541cf6469149890ff32a6fc3206941de02d1c28eb272'],
    [18446744073709551615n, '0x4d8789511534153fa84fb9e3f7ac50ea7ecade556fdfb62f6eb4f0587c20b109'],
  ])('nonce %s matches the Move derivation', (nonce, id) => {
    expect(deriveThreadId(REGISTRY, PKG, CREATOR, nonce)).toBe(id);
  });

  it('matches the testnet registry check from the Move session', () => {
    const registry = '0x233f5fee5116b353e9cdc42813bd6bfeba72abe8a19efcf784559c2449a5387a';
    const pkg = '0xbdba43264c66da6a6d99d3f13ec681976baa991b4f3b08dd81808ee45af82602';
    const creator = '0xe788b6ce6a6d972a6cf1fdc30f508de6ab76ccdd182c3f3de7d6663c4243aeab';
    expect(deriveThreadId(registry, pkg, creator, 7n)).toBe('0xe766cd8dbafbccc29ac3b7692aa7c521c706f0da35bae68606ed948828093564');
  });
});
