import { ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import { type WalletFacade } from '@midnight-ntwrk/wallet-sdk-facade';
import { createKeystore } from '@midnight-ntwrk/wallet-sdk-unshielded-wallet';
import dotenv from 'dotenv';
import { stdin as input, stdout as output } from 'node:process';
import { createInterface, type Interface } from 'node:readline/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseUpdaterSecret, toHex, updaterCommitment } from '@dia/midnight-oracle-contract';
import { type Logger } from 'pino';
import { type StartedDockerComposeEnvironment, type DockerComposeEnvironment } from 'testcontainers';
import { type OracleProviders, type DeployedOracleContract, type WalletKeys } from './common-types';
import { type Config, StandaloneConfig, StandaloneE2EConfig, privateStatePassword } from './config';
import * as api from './api';
import { WalletSeeds } from '@midnight-ntwrk/wallet-sdk-hd';
import * as bip39 from 'bip39';

dotenv.config();

let logger: Logger;

/**
 * This seed gives access to tokens minted in the genesis block of a local development node - only
 * used in standalone networks to build a wallet with initial funds.
 */
const GENESIS_MINT_WALLET_SEED = '0000000000000000000000000000000000000000000000000000000000000001';

const DEPLOY_OR_JOIN_QUESTION = `
You can do one of the following:
  1. Deploy a new oracle contract
  2. Join an existing oracle contract
  3. Retire an oracle contract: remove all its circuits (maintenance authority)
  4. Exit
Which would you like to do? `;

const MAIN_LOOP_QUESTION = `
You can do one of the following:
  1. Insert/Update oracle value
  2. Query oracle value stored at <key>
  3. Change the oracle updater (new secret)
  4. Exit
Which would you like to do? `;

/** The updater secret of this session, from MIDNIGHT_UPDATER_SECRET (64 hex characters). */
function updaterSecretFromEnv(): Uint8Array | undefined {
  const value = process.env.MIDNIGHT_UPDATER_SECRET?.trim();
  return value ? parseUpdaterSecret(value) : undefined;
}

/**
 * Creates a random updater secret and writes it to a file readable only by the current user, before
 * it is used, so it is not lost if the CLI stops halfway. Anyone holding it can write to the oracle.
 */
function createUpdaterSecret(config: Config, purpose: string): Uint8Array {
  const secret = api.randomBytes(32);
  const file = path.resolve(`updater-secret-${config.networkId}-${purpose}-${Date.now()}.hex`);
  fs.writeFileSync(file, `${toHex(secret)}\n`, { mode: 0o600, flag: 'wx' });
  logger.info(
    `Wrote a new oracle updater secret to ${file}. Store it in your secret manager and set it as ` +
      'MIDNIGHT_UPDATER_SECRET for the feeder and this CLI, then delete the file. Anyone holding it can ' +
      `write to the oracle. Commitment stored on chain: ${toHex(updaterCommitment(secret))}`,
  );
  return secret;
}

async function join(providers: OracleProviders, rli: Interface): Promise<DeployedOracleContract> {
  const contractAddress = await rli.question('What is the contract address (in hex)? ');
  return api.joinContract(providers, contractAddress, updaterSecretFromEnv());
}

async function deployNew(providers: OracleProviders, config: Config): Promise<DeployedOracleContract> {
  const fromEnv = updaterSecretFromEnv();
  if (fromEnv !== undefined) {
    logger.info('Deploying with the updater secret from MIDNIGHT_UPDATER_SECRET.');
  }
  return api.deploy(providers, fromEnv ?? createUpdaterSecret(config, 'deploy'));
}

async function retire(providers: OracleProviders, rli: Interface): Promise<void> {
  const contractAddress = (await rli.question('Address of the contract to retire (in hex)? ')).trim();
  const confirm = await rli.question(
    `This permanently removes set_value, set_multiple_values, change_oracle_updater and get_value from ` +
      `${contractAddress}: nobody, including the feeder, can write to it again, and contracts reading it fail. ` +
      'Type "retire" to continue: ',
  );
  if (confirm.trim() !== 'retire') {
    logger.info('Not retired.');
    return;
  }
  await api.retireContract(providers, contractAddress);
}

async function deployOrJoin(
  providers: OracleProviders,
  rli: Interface,
  config: Config,
): Promise<DeployedOracleContract | null> {
  while (true) {
    const choice = await rli.question(DEPLOY_OR_JOIN_QUESTION);
    switch (choice) {
      case '1':
        return deployNew(providers, config);
      case '2':
        return join(providers, rli);
      case '3':
        await retire(providers, rli);
        break;
      case '4':
        logger.info('Exiting...');
        return null;
      default:
        logger.error(`Invalid choice: ${choice}`);
    }
  }
}

async function mainLoop(providers: OracleProviders, rli: Interface, config: Config): Promise<void> {
  const oracleContract = await deployOrJoin(providers, rli, config);
  if (oracleContract === null) {
    return;
  }
  while (true) {
    const choice = await rli.question(MAIN_LOOP_QUESTION);
    let key: string;

    switch (choice) {
      case '1':
        key = await rli.question('\nKey: ');
        const value = BigInt(await rli.question('Value: '));
        const timestamp = BigInt(await rli.question('Timestamp: '));
        await api.setValue(oracleContract, key, { value, timestamp });
        break;
      case '2':
        key = await rli.question('\nKey: ');
        await api.displayOracleValue(providers, oracleContract, key);
        break;
      case '3': {
        const newSecret = createUpdaterSecret(config, 'rotate');
        await api.changeOracleUpdater(oracleContract, updaterCommitment(newSecret));
        logger.info(
          'The updater is now the new secret. Update MIDNIGHT_UPDATER_SECRET for the feeder and restart ' +
            'this CLI with it before writing again.',
        );
        return;
      }
      case '4':
        logger.info('Exiting...');
        return;
      default:
        logger.error(`Invalid choice: ${choice}`);
    }
  }
}

/**
 * Name of the wallet sync cache file. Scoped by network and wallet so that a snapshot taken on one
 * chain (or with one seed) is never restored onto another - the standalone genesis wallet and the
 * mnemonic wallet both run on 'undeployed', so the network id alone is not enough.
 */
function cacheFilename(config: Config, keys: WalletKeys): string {
  const address = String(keys.unshieldedKeystore.getBech32Address());
  return `wallet-${config.networkId}-${address.slice(-12)}.json`;
}

async function buildWallet(
  config: Config,
  keys: WalletKeys,
): Promise<{ wallet: WalletFacade; keys: WalletKeys; filename: string } | null> {
  if (config instanceof StandaloneConfig) {
    const genesisKeys = deriveAllKeys(Buffer.from(GENESIS_MINT_WALLET_SEED, 'hex'), config.networkId);
    const filename = cacheFilename(config, genesisKeys);
    return { wallet: await api.buildWalletAndWaitForFunds(config, genesisKeys, filename), keys: genesisKeys, filename };
  }
  const filename = cacheFilename(config, keys);
  return { wallet: await api.buildWalletAndWaitForFunds(config, keys, filename), keys, filename };
}

// Same tree positions as before (account 0, address index 0; Zswap, NightExternal and Dust roles),
// so the wallet and its DUST are unchanged by the upgrade.
function deriveAllKeys(masterSeed: Uint8Array, networkId: string): WalletKeys {
  const seeds = WalletSeeds.fromMasterSeed(masterSeed);
  return {
    seeds,
    shieldedSecretKeys: ZswapSecretKeys.fromSeed(seeds.shielded),
    unshieldedKeystore: createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, networkId),
  };
}

function mapContainerPort(env: StartedDockerComposeEnvironment, url: string, containerName: string) {
  const mappedUrl = new URL(url);
  const container = env.getContainer(containerName);

  mappedUrl.port = String(container.getFirstMappedPort());

  return mappedUrl.toString().replace(/\/+$/, '');
}

export async function run(config: Config, _logger: Logger, dockerEnv?: DockerComposeEnvironment): Promise<void> {
  logger = _logger;
  api.setLogger(_logger);
  const rli = createInterface({ input, output, terminal: true });
  let env;
  if (dockerEnv !== undefined) {
    env = await dockerEnv.up();

    if (config instanceof StandaloneConfig || config instanceof StandaloneE2EConfig) {
      config.indexer = mapContainerPort(env, config.indexer, 'midnight-dia-oracle-indexer');
      config.indexerWS = mapContainerPort(env, config.indexerWS, 'midnight-dia-oracle-indexer');
      config.node = mapContainerPort(env, config.node, 'midnight-dia-oracle-node');
      config.proofServer = mapContainerPort(env, config.proofServer, 'midnight-dia-oracle-proof-server');
    }
  }

  // Checked before the wallet sync, which can take a long time.
  privateStatePassword();

  const mnemonic = process.env.MIDNIGHT_SEED || '';

  const keys = deriveAllKeys(bip39.mnemonicToSeedSync(mnemonic), config.networkId);

  const built = await buildWallet(config, keys);
  const wallet = built === null ? null : built.wallet;
  // The DUST and shielded channels keep replaying chain history after the menu appears, and no write
  // can pay its fee until DUST is spendable, so keep reporting progress while the operator is idle.
  const stopSyncReporting = wallet === null ? () => {} : api.reportSyncProgress(wallet);

  try {
    if (built !== null && wallet !== null) {
      const providers = await api.configureProviders(wallet, built.keys, config);
      await mainLoop(providers, rli, config);
    }
  } catch (e) {
    if (e instanceof Error) {
      logger.error(`Found error '${e.message}'`);
      logger.info('Exiting...');
      logger.debug(`${e.stack}`);
    } else {
      throw e;
    }
  } finally {
    stopSyncReporting();
    try {
      rli.close();
      rli.removeAllListeners();
    } catch (e) {
      logger.error(`Error closing readline interface: ${e}`);
    } finally {
      try {
        if (built !== null && wallet !== null) {
          // Persist the sync state on a graceful shutdown, so the next run resumes from this point
          // instead of replaying the whole chain history.
          await api.saveState(wallet, built.filename);
          await wallet.stop();
        }
      } catch (e) {
        logger.error(`Error closing wallet: ${e}`);
      } finally {
        try {
          if (env !== undefined) {
            await env.down();
            logger.info('Goodbye');
          }
        } catch (e) {
          logger.error(`Error shutting down docker environment: ${e}`);
        }
      }
    }
  }
}
