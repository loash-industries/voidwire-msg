import type { Deployment } from '@voidwirexyz/msg-sdk';

/**
 * - dev: a gateway in unanchored mode (the Rust relay server's dev mode, or the
 *   SDK's mock gateway). No Move package or Seal. Thread keys live in this
 *   browser's localStorage, so access control is simulated.
 * - testnet: the shared Move package on Sui testnet and Seal key servers. Needs
 *   deploy/testnet/deployment.json and a gateway running against testnet.
 */
export type Mode = 'dev' | 'testnet';

/** Each mode has its own gateway: dev needs an unanchored one, testnet one anchored to the testnet package. */
export const DEFAULT_GATEWAY_URLS: Record<Mode, string> = {
  dev: import.meta.env.VITE_GATEWAY_URL ?? 'http://localhost:8080',
  testnet: import.meta.env.VITE_TESTNET_GATEWAY_URL ?? 'http://localhost:8082',
};

/** How to start a gateway for each mode, shown when the gateway is unreachable. */
export const START_GATEWAY_HINT: Record<Mode, string> = {
  dev: 'npm run mock-gateway or docker compose up',
  testnet: 'docker compose --profile testnet up -d relay-testnet',
};
export const SUI_TESTNET_GRPC = 'https://fullnode.testnet.sui.io:443';
export const WALRUS_TESTNET_AGGREGATOR = 'https://aggregator.walrus-testnet.walrus.space';

const deployments = import.meta.glob<Deployment>('../../../deploy/*/deployment.json', { eager: true, import: 'default' });
export const testnetDeployment: Deployment | undefined = Object.entries(deployments).find(([path]) => path.includes('/testnet/'))?.[1];

export const faucetUrl = (address: string) => `https://faucet.sui.io/?address=${address}`;
export const explorerUrl = (address: string) => `https://suiscan.xyz/testnet/account/${address}`;

/** Thread creation and key transactions cost a little gas on testnet. Below this, the app asks for faucet SUI. */
export const MIN_BALANCE_MIST = 50_000_000n; // 0.05 SUI

// Version 2 keeps a gateway URL per mode. From version 1 only the mode carries
// over: its single URL could belong to either mode, so it is dropped.
const KEY = 'quilt-demo/settings/v2';
const KEY_V1 = 'quilt-demo/settings';
export type Settings = { mode: Mode; gateways: Record<Mode, string> };

export function loadSettings(): Settings {
  const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') ?? { mode: JSON.parse(localStorage.getItem(KEY_V1) ?? '{}').mode };
  const mode: Mode = s.mode === 'testnet' && testnetDeployment ? 'testnet' : 'dev';
  const saved = s.gateways ?? {};
  return {
    mode,
    gateways: { dev: saved.dev || DEFAULT_GATEWAY_URLS.dev, testnet: saved.testnet || DEFAULT_GATEWAY_URLS.testnet },
  };
}

export function saveSettings(s: Settings) {
  localStorage.setItem(KEY, JSON.stringify(s));
}
