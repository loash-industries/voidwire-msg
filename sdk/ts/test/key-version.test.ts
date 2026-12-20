import { describe, expect, it } from 'vitest';
import { KeyVersionLayout, KeyVersionLayoutV5, parseKeyVersion } from '../src/index.ts';

const BY = '0x0808080808080808080808080808080808080808080808080808080808080808';

// The thread object is the same before and after the "ou-stake" publish
// (ADR 0001), so a key's own bytes say which layout they are.
describe('parseKeyVersion', () => {
  it('reads a key from the ou-stake publish on', () => {
    const bytes = KeyVersionLayout.serialize({
      encrypted_key: [1, 2],
      created_at_ms: 5n,
      created_by: BY,
      ou_epoch: null,
      sui_epoch: 812n,
      min_power: 500n,
    }).toBytes();
    expect(parseKeyVersion(bytes)).toEqual({
      encryptedKey: new Uint8Array([1, 2]),
      createdAtMs: 5,
      createdBy: BY,
      ouEpoch: undefined,
      suiEpoch: 812n,
      minPower: 500n,
    });
  });

  it('reads a key from an earlier package', () => {
    const bytes = KeyVersionLayoutV5.serialize({
      encrypted_key: [],
      created_at_ms: 5n,
      created_by: BY,
      ou_epoch: 3n,
    }).toBytes();
    expect(parseKeyVersion(bytes)).toMatchObject({
      encryptedKey: new Uint8Array(),
      ouEpoch: 3n,
      suiEpoch: undefined,
      minPower: undefined,
    });
  });
});
