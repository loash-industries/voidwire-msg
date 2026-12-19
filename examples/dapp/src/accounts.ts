// Burner accounts: Ed25519 keys kept in this browser's localStorage. Fine for a
// testnet demo, never for real funds.

import { getFaucetHost, requestSuiFromFaucetV2 } from '@mysten/sui/faucet';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { SUI_TESTNET_GRPC } from './config.ts';

export type BurnerName = 'A' | 'B' | 'seeder';

export const sui = new SuiGrpcClient({ network: 'testnet', baseUrl: SUI_TESTNET_GRPC });

const keyOf = (name: BurnerName) => `quilt-demo/burner/${name}`;

export function loadBurner(name: BurnerName): Ed25519Keypair {
  const saved = localStorage.getItem(keyOf(name));
  if (saved) return Ed25519Keypair.fromSecretKey(saved);
  const kp = Ed25519Keypair.generate();
  localStorage.setItem(keyOf(name), kp.getSecretKey());
  return kp;
}

export function replaceBurner(name: BurnerName): Ed25519Keypair {
  localStorage.removeItem(keyOf(name));
  return loadBurner(name);
}

export async function balanceOf(address: string): Promise<bigint> {
  const { balance } = await sui.getBalance({ owner: address });
  return BigInt(balance.balance);
}

export const formatSui = (mist: bigint) => {
  const whole = mist / 1_000_000_000n;
  const frac = (mist % 1_000_000_000n).toString().padStart(9, '0').slice(0, 3);
  return `${whole}.${frac} SUI`;
};

/** The testnet faucet API. It's rate limited and sometimes off; the web faucet link always works. */
export async function requestFaucet(address: string) {
  await requestSuiFromFaucetV2({ host: getFaucetHost('testnet'), recipient: address });
}

/** Sends SUI from one burner to another, for example to fund the demo seeder. */
export async function sendSui(from: Ed25519Keypair, to: string, mist: bigint) {
  const tx = new Transaction();
  const [coin] = tx.splitCoins(tx.gas, [mist]);
  tx.transferObjects([coin], to);
  const res = await sui.signAndExecuteTransaction({ transaction: tx, signer: from, include: { effects: true } });
  if (res.$kind !== 'Transaction') throw new Error('transfer failed');
  await sui.waitForTransaction({ digest: res.Transaction.digest });
}
