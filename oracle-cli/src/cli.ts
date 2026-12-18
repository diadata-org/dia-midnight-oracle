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
import * as maintenance from './maintenance';
import * as consumer from './consumer';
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
  1. Deploy a new oracle contract (with the maintenance committee from .env)
  2. Join an existing oracle contract
  3. Maintenance: prepare an update for the committee to sign
  4. Maintenance: submit an update with the members' signatures
  5. Maintenance: show a contract's maintenance authority
  6. Retire a single-key contract: remove all its circuits (key in this CLI's database)
  7. Freeze a retired single-key contract: replace its authority with the burn key
  8. Estimate the deploy fee (submits nothing)
  9. Example consumer: deploy one, or read a price through one
  10. Exit
Which would you like to do? `;

const MAINTENANCE_UPDATE_QUESTION = `
Which update?
  1. Close the clock-limit window: remove set_max_clock_ahead's verifier key (right after deploying)
  2. Open the clock-limit window: insert set_max_clock_ahead's verifier key from this build
  3. Liveness check: replace the authority with itself (changes nothing; proves the committee can sign)
  4. Replace the committee with the one in .env (MIDNIGHT_MAINTENANCE_COMMITTEE / _THRESHOLD)
  5. Retire: remove the verifier keys of all circuits (get_value last)
  6. Back
Which would you like to do? `;

const MAIN_LOOP_QUESTION = `
You can do one of the following:
  1. Insert/Update oracle value
  2. Query oracle value stored at <key>
  3. Remove the value stored at <key>
  4. Propose a new oracle updater (creates a new secret)
  5. Cancel the pending updater handover
  6. Accept the updater handover (run with the new secret as MIDNIGHT_UPDATER_SECRET)
  7. Set the writer clock limit (the committee must have opened the clock-limit window)
  8. Exit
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
    `Wrote a new oracle updater secret to ${file}. Store it in your secret manager, then delete the file. ` +
      `Anyone holding it can write to the oracle once it is the updater. Commitment: ${toHex(updaterCommitment(secret))}`,
  );
  return secret;
}

async function askAddress(rli: Interface, question: string): Promise<string> {
  return (await rli.question(question)).trim();
}

async function join(providers: OracleProviders, rli: Interface): Promise<DeployedOracleContract> {
  const contractAddress = await askAddress(rli, 'What is the contract address (in hex)? ');
  return api.joinContract(providers, contractAddress, updaterSecretFromEnv());
}

async function deployNew(providers: OracleProviders, config: Config): Promise<DeployedOracleContract> {
  const { committee, threshold } = maintenance.committeeFromEnv();
  const fromEnv = updaterSecretFromEnv();
  if (fromEnv !== undefined) {
    logger.info('Deploying with the updater secret from MIDNIGHT_UPDATER_SECRET.');
  }
  return api.deploy(
    providers,
    config.networkId,
    fromEnv ?? createUpdaterSecret(config, 'deploy'),
    committee,
    threshold,
    maintenance.maxClockAheadFromEnv(),
  );
}

async function prepareMaintenance(providers: OracleProviders, rli: Interface, config: Config): Promise<void> {
  const contract = await askAddress(rli, 'Contract address (in hex)? ');
  const authority = await maintenance.readAuthority(providers, contract);
  const outFile = path.resolve(`maintenance-${contract.slice(0, 12)}-${authority.counter}-${Date.now()}.json`);
  const choice = await rli.question(MAINTENANCE_UPDATE_QUESTION);
  const operations = await maintenance.readOperations(providers, contract);
  const clockCircuit = maintenance.CLOCK_LIMIT_CIRCUIT;
  switch (choice) {
    case '1':
      if (!operations.includes(clockCircuit)) {
        logger.info(`The clock-limit window of ${contract} is already closed.`);
        return;
      }
      await maintenance.prepareUpdate(
        providers,
        config.networkId,
        contract,
        [{ type: 'remove-verifier-key', circuit: clockCircuit }],
        `Close the clock-limit window: remove the verifier key of ${clockCircuit}`,
        outFile,
      );
      return;
    case '2': {
      if (operations.includes(clockCircuit)) {
        logger.info(`The clock-limit window of ${contract} is already open.`);
        return;
      }
      const verifierKey = Buffer.from(await providers.zkConfigProvider.getVerifierKey(clockCircuit as never)).toString(
        'hex',
      );
      await maintenance.prepareUpdate(
        providers,
        config.networkId,
        contract,
        [{ type: 'insert-verifier-key', circuit: clockCircuit, verifierKey }],
        `Open the clock-limit window: insert the verifier key of ${clockCircuit} from this build`,
        outFile,
      );
      return;
    }
    case '3':
      await maintenance.prepareUpdate(
        providers,
        config.networkId,
        contract,
        [{ type: 'replace-authority', committee: authority.committee, threshold: authority.threshold }],
        `Liveness check: keep the ${authority.threshold}-of-${authority.committee.length} committee unchanged`,
        outFile,
      );
      return;
    case '4': {
      const { committee, threshold } = maintenance.committeeFromEnv();
      await maintenance.prepareUpdate(
        providers,
        config.networkId,
        contract,
        [{ type: 'replace-authority', committee, threshold }],
        `Replace the committee with a ${threshold}-of-${committee.length} committee: ${committee.join(', ')}`,
        outFile,
      );
      return;
    }
    case '5': {
      const ordered = [
        ...operations.filter((op) => op !== 'get_value'),
        ...operations.filter((op) => op === 'get_value'),
      ];
      await maintenance.prepareUpdate(
        providers,
        config.networkId,
        contract,
        ordered.map((circuit) => ({ type: 'remove-verifier-key' as const, circuit })),
        `Retire: remove the verifier keys of ${ordered.join(', ')}`,
        outFile,
      );
      return;
    }
    default:
      return;
  }
}

async function submitMaintenance(providers: OracleProviders, rli: Interface, config: Config): Promise<void> {
  const updateFile = (await rli.question('Update file? ')).trim();
  const sigFiles = (await rli.question('Signature files (separated by spaces)? ')).trim().split(/\s+/);
  const update = maintenance.readUpdateFile(updateFile);
  const signatures = sigFiles.filter(Boolean).map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  logger.info(`Update: ${update.description} (contract ${update.contract}, counter ${update.counter})`);
  const confirm = await rli.question('Type "submit" to submit it: ');
  if (confirm.trim() !== 'submit') {
    logger.info('Not submitted.');
    return;
  }
  await maintenance.submitSignedUpdate(providers, config.networkId, update, signatures);
}

async function showAuthority(providers: OracleProviders, rli: Interface): Promise<void> {
  const contract = await askAddress(rli, 'Contract address (in hex)? ');
  const a = await maintenance.readAuthority(providers, contract);
  const frozen = a.committee.length === 1 && a.committee[0] === maintenance.BURN_KEY.value;
  logger.info(
    `Maintenance authority of ${contract}: ${a.threshold}-of-${a.committee.length}, counter ${a.counter}` +
      `${frozen ? ' (frozen: burn key)' : ''}\n${a.committee.map((k, i) => `  #${i} ${k}`).join('\n')}`,
  );
  logger.info(
    `Circuits with a verifier key: ${(await maintenance.readOperations(providers, contract)).join(', ') || 'none'}`,
  );
}

async function retire(providers: OracleProviders, rli: Interface, config: Config): Promise<void> {
  const contractAddress = await askAddress(rli, 'Address of the contract to retire (in hex)? ');
  const confirm = await rli.question(
    `This permanently removes all circuits of ${contractAddress}: nobody, including the feeder, can write to it ` +
      'again, and contracts reading it fail. Type "retire" to continue: ',
  );
  if (confirm.trim() !== 'retire') {
    logger.info('Not retired.');
    return;
  }
  await maintenance.retireSingleKey(providers, config.networkId, contractAddress);
}

async function freeze(providers: OracleProviders, rli: Interface, config: Config): Promise<void> {
  const contractAddress = await askAddress(rli, 'Address of the retired contract to freeze (in hex)? ');
  const confirm = await rli.question(
    `This replaces the maintenance authority of ${contractAddress} with a key nobody can sign for: its verifier ` +
      'keys can never be restored and nothing about it can be changed again. Type "freeze" to continue: ',
  );
  if (confirm.trim() !== 'freeze') {
    logger.info('Not frozen.');
    return;
  }
  await maintenance.freezeContract(providers, config.networkId, contractAddress);
}

const CONSUMER_QUESTION = `
Example consumer (contract/src/consumer.compact, compiled with npm run compact:consumer --workspace contract):
  1. Deploy a consumer that reads a given oracle
  2. Read a price through a deployed consumer (one transaction: the consumer calls the oracle's get_value)
  3. Back
Which would you like to do? `;

async function exampleConsumer(providers: OracleProviders, rli: Interface, config: Config): Promise<void> {
  switch ((await rli.question(CONSUMER_QUESTION)).trim()) {
    case '1': {
      const oracle = await askAddress(rli, 'Address of the oracle the consumer reads (in hex)? ');
      await consumer.deployConsumer(providers, config, oracle);
      break;
    }
    case '2': {
      const address = await askAddress(rli, 'Address of the consumer (in hex)? ');
      const key = (await rli.question('Key to read (e.g. BTC/USD)? ')).trim();
      await consumer.readPrice(providers, config, address, key);
      break;
    }
    default:
      break;
  }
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
        await prepareMaintenance(providers, rli, config);
        break;
      case '4':
        await submitMaintenance(providers, rli, config);
        break;
      case '5':
        await showAuthority(providers, rli);
        break;
      case '6':
        await retire(providers, rli, config);
        break;
      case '7':
        await freeze(providers, rli, config);
        break;
      case '8': {
        const { committee, threshold } = maintenance.committeeFromEnv();
        const reference = await askAddress(rli, 'Any existing contract address, to read the ledger parameters with? ');
        await maintenance.estimateDeployFee(
          providers,
          config.networkId,
          api.compiledOracleContract(),
          committee,
          threshold,
          maintenance.maxClockAheadFromEnv(),
          reference,
        );
        break;
      }
      case '9':
        await exampleConsumer(providers, rli, config);
        break;
      case '10':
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
    switch (choice) {
      case '1': {
        const key = await rli.question('\nKey: ');
        const value = BigInt(await rli.question('Value: '));
        const timestamp = BigInt(await rli.question('Timestamp (Unix ms, not in the future): '));
        await api.setValue(oracleContract, key, { value, timestamp });
        break;
      }
      case '2': {
        const key = await rli.question('\nKey: ');
        await api.displayOracleValue(providers, oracleContract, key);
        break;
      }
      case '3': {
        const key = (await rli.question('\nKey to remove: ')).trim();
        const confirm = await rli.question(`Type "${key}" again to remove it: `);
        if (confirm.trim() === key) {
          await api.removeValue(oracleContract, key);
        } else {
          logger.info('Not removed.');
        }
        break;
      }
      case '4': {
        const newSecret = createUpdaterSecret(config, 'handover');
        await api.proposeOracleUpdater(oracleContract, updaterCommitment(newSecret));
        logger.info(
          'Proposed. The current updater keeps writing until the handover is accepted: restart this CLI with the new ' +
            'secret as MIDNIGHT_UPDATER_SECRET, join and accept (option 6), then switch the feeder to it.',
        );
        break;
      }
      case '5':
        await api.cancelOracleUpdaterHandover(oracleContract);
        break;
      case '6':
        await api.acceptOracleUpdater(oracleContract);
        logger.info("This secret is now the oracle updater. Update the feeder's MIDNIGHT_UPDATER_SECRET.");
        break;
      case '7': {
        const seconds = BigInt((await rli.question('\nNew writer clock limit in seconds (1 to 86400): ')).trim());
        await api.setMaxClockAhead(providers, oracleContract, seconds);
        logger.info('Done. Have the committee close the clock-limit window again.');
        break;
      }
      case '8':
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
  maintenance.setMaintenanceLogger(_logger);
  consumer.setConsumerLogger(_logger);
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
      // Midnight.js puts the provider's own failure (e.g. why the wallet could not balance) on `cause`.
      for (let cause: unknown = e.cause, depth = 0; cause != null && depth < 8; depth++) {
        const c = cause as { message?: unknown; _tag?: unknown; cause?: unknown };
        const text = typeof c.message === 'string' ? c.message : typeof c._tag === 'string' ? c._tag : String(cause);
        logger.error(`  caused by: ${text}`);
        cause = c.cause;
      }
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
