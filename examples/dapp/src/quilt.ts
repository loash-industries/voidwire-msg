// Building SDK clients for the demo, in either mode.

import { compress, init } from '@bokuweb/zstd-wasm';
import type { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import {
  DevThreadRegistry,
  fromDeployment,
  keypairExecutor,
  keypairWallet,
  VoidwireMsgClient,
  suiThreads,
  type ZstdCodec,
} from '@voidwirexyz/msg-sdk';
import { sui } from './accounts.ts';
import { type Mode, testnetDeployment, WALRUS_TESTNET_AGGREGATOR } from './config.ts';

// zstd compression in the browser through WASM (spec 5.3). Decompression stays
// with the SDK's default, which streams and caps the output size.
const wasmReady = init().then(
  () => true,
  (e) => {
    console.warn('zstd-wasm failed to load; messages will be sent uncompressed', e);
    return false;
  },
);
// If the WASM never loads, returning the input unchanged makes the SDK send "none".
const zstd: ZstdCodec = { compress: async (d) => ((await wasmReady) ? compress(d, 10) : d) };

/** Dev-mode thread registry, shared by every burner in this browser (simulated access control). */
export const devRegistry = new DevThreadRegistry(localStorage);

export function makeClient(kp: Ed25519Keypair, mode: Mode, gatewayUrl: string): VoidwireMsgClient {
  const wallet = keypairWallet(kp);
  if (mode === 'dev') {
    return new VoidwireMsgClient({ wallet, gatewayUrl, threads: devRegistry.forUser(kp.toSuiAddress()), zstd, auth: { type: 'session' } });
  }
  const dep = testnetDeployment;
  if (!dep) throw new Error('testnet mode needs deploy/testnet/deployment.json');
  return new VoidwireMsgClient({
    wallet,
    gatewayUrl,
    zstd,
    aggregatorUrl: WALRUS_TESTNET_AGGREGATOR,
    auth: { type: 'seal-session', packageId: dep.original_package_id, suiClient: sui },
    verify: { packageId: dep.original_package_id, suiClient: sui },
    threads: (client) => suiThreads({ client: sui, ...fromDeployment(dep), executor: keypairExecutor(kp, sui), session: () => client.session, wallet }),
  });
}
