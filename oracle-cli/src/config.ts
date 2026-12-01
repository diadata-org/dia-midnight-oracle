import path from 'node:path';
import { networks, validatePassword } from '@midnight-ntwrk/midnight-js-utils';
export const currentDir = path.resolve(new URL(import.meta.url).pathname, '..');

// The password every version of this CLI used before MIDNIGHT_PRIVATE_STATE_PASSWORD. It is public, so
// a database still encrypted with it gives away the maintenance authority key of every contract the
// CLI deployed. Only used to re-encrypt such a database (MIDNIGHT_PRIVATE_STATE_OLD_PASSWORD).
export const LEGACY_PRIVATE_STATE_PASSWORD = 'Oracle-Private-State-Password-1!';

/**
 * The password of the CLI's private state database (midnight-level-db), which holds the maintenance
 * authority keys of the contracts this CLI deployed. Read from MIDNIGHT_PRIVATE_STATE_PASSWORD; there
 * is deliberately no default.
 */
export function privateStatePassword(): string {
  const password = process.env.MIDNIGHT_PRIVATE_STATE_PASSWORD ?? '';
  if (!password) {
    throw new Error(
      'Set MIDNIGHT_PRIVATE_STATE_PASSWORD: it encrypts the maintenance authority keys in midnight-level-db ' +
        '(at least 16 characters, 3 of upper case, lower case, digits and symbols, no runs like 1234).',
    );
  }
  if (password === LEGACY_PRIVATE_STATE_PASSWORD) {
    throw new Error('MIDNIGHT_PRIVATE_STATE_PASSWORD must not be the old public default password.');
  }
  validatePassword(password);
  return password;
}

export const contractConfig = {
  privateStateStoreName: 'oracle-private-state',
  accountId: 'oracle-cli',
  zkConfigPath: path.resolve(currentDir, '..', '..', 'contract', 'src', 'managed', 'oracle'),
};

export interface Config {
  // Midnight.js 5 has no global network ID any more; it is passed to the wallet, the keys and the providers.
  readonly networkId: string;
  readonly logDir: string;
  readonly indexer: string;
  readonly indexerWS: string;
  readonly node: string;
  readonly proofServer: string;
}

export class TestnetLocalConfig implements Config {
  logDir = path.resolve(currentDir, '..', 'logs', 'testnet-local', `${new Date().toISOString()}.log`);
  indexer = 'http://127.0.0.1:8088/api/v4/graphql';
  indexerWS = 'ws://127.0.0.1:8088/api/v4/graphql/ws';
  node = 'ws://127.0.0.1:9944';
  proofServer = 'https://lace-dev.proof-pub.stg.midnight.tools';
  networkId = 'undeployed';
}

export class StandaloneConfig implements Config {
  logDir = path.resolve(currentDir, '..', 'logs', 'standalone', `${new Date().toISOString()}.log`);
  indexer = 'http://127.0.0.1:8088/api/v4/graphql';
  indexerWS = 'ws://127.0.0.1:8088/api/v4/graphql/ws';
  node = 'ws://127.0.0.1:9944';
  proofServer = 'https://lace-dev.proof-pub.stg.midnight.tools';
  networkId = 'undeployed';
}

export class StandaloneE2EConfig implements Config {
  logDir = path.resolve(currentDir, '..', 'logs', 'standalone-e2e', `${new Date().toISOString()}.log`);
  indexer = 'http://indexer:8088/api/v4/graphql';
  indexerWS = 'ws://indexer:8088/api/v4/graphql/ws';
  node = 'ws://node:9944';
  proofServer = 'http://127.0.0.1:6300';
  networkId = 'undeployed';
}

// Midnight's own hosted endpoints (indexer/rpc.<network>.midnight.network) were shut down on
// 9 October 2026; preprod and mainnet are served by Blockfrost, with one project per network.
// The project ID is read from BLOCKFROST_PROJECT_ID (oracle-cli/.env) and never committed.
// Midnight.js 5's `networks` helper builds the Blockfrost URLs for each network.
function blockfrostNetwork(network: 'preprod' | 'mainnet') {
  const projectId = process.env.BLOCKFROST_PROJECT_ID?.trim();
  if (!projectId) {
    throw new Error(`Set BLOCKFROST_PROJECT_ID to a Blockfrost project ID for Midnight ${network}`);
  }
  const endpoints = networks[network](projectId);
  return {
    networkId: endpoints.networkId,
    indexer: endpoints.indexer.queryURL,
    indexerWS: endpoints.indexer.subscriptionURL,
    node: endpoints.nodeWsURL,
  };
}

export class PreprodBlockfrostConfig implements Config {
  logDir = path.resolve(currentDir, '..', 'logs', 'preprod', `${new Date().toISOString()}.log`);
  proofServer = process.env.MIDNIGHT_PROOF_SERVER_URL || 'http://127.0.0.1:6300';
  networkId: string;
  indexer: string;
  indexerWS: string;
  node: string;
  constructor() {
    ({
      networkId: this.networkId,
      indexer: this.indexer,
      indexerWS: this.indexerWS,
      node: this.node,
    } = blockfrostNetwork('preprod'));
  }
}

export class MainnetConfig implements Config {
  logDir = path.resolve(currentDir, '..', 'logs', 'mainnet', `${new Date().toISOString()}.log`);
  proofServer = process.env.MIDNIGHT_PROOF_SERVER_URL || 'http://127.0.0.1:6300';
  networkId: string;
  indexer: string;
  indexerWS: string;
  node: string;
  constructor() {
    ({
      networkId: this.networkId,
      indexer: this.indexer,
      indexerWS: this.indexerWS,
      node: this.node,
    } = blockfrostNetwork('mainnet'));
  }
}

// Retired Midnight-hosted preprod endpoints; kept for reference. Use PreprodBlockfrostConfig.
export class TestnetRemoteConfig implements Config {
  logDir = path.resolve(currentDir, '..', 'logs', 'testnet-remote', `${new Date().toISOString()}.log`);
  proofServer = 'http://127.0.0.1:6300';
  indexer = 'https://indexer.preprod.midnight.network/api/v4/graphql';
  indexerWS = 'wss://indexer.preprod.midnight.network/api/v4/graphql/ws';
  node = 'wss://rpc.preprod.midnight.network';
  networkId = 'preprod';
}
