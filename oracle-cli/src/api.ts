/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import { type ContractAddress } from '@midnight-ntwrk/compact-runtime';
import {
  Oracle,
  type OraclePrivateState,
  ContractStateValue,
  createWitnesses,
  toHex,
  updaterCommitment,
} from '@dia/midnight-oracle-contract';
import { loadLedgerEra } from '@midnight-ntwrk/midnight-js-protocol';
import { nativeToken } from '@midnightntwrk/ledger-v9';
import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { findDeployedContract, submitRemoveVerifierKeyTx } from '@midnight-ntwrk/midnight-js-contracts';
import { deployWithCommittee, readContractState, readOperations } from './maintenance';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import {
  createLedger9MidnightProvider,
  createLedger9WalletProvider,
  type MidnightProvider,
  type WalletProvider,
} from '@midnight-ntwrk/midnight-js-types';
import { type DefaultConfiguration, type FacadeState, WalletFacade } from '@midnight-ntwrk/wallet-sdk-facade';
import { ShieldedWallet } from '@midnight-ntwrk/wallet-sdk-shielded';
import { DustWallet } from '@midnight-ntwrk/wallet-sdk-dust-wallet';
import { PublicKey, UnshieldedWallet } from '@midnight-ntwrk/wallet-sdk-unshielded-wallet';
import { NoOpTransactionHistoryStorage } from '@midnight-ntwrk/wallet-sdk-abstractions';
import { webcrypto } from 'crypto';
import { type Logger } from 'pino';
import * as Rx from 'rxjs';
import { WebSocket } from 'ws';
import {
  OraclePrivateStateId,
  type OracleProviders,
  type DeployedOracleContract,
  type OracleCircuits,
  type OracleValue,
  type WalletKeys,
} from './common-types';
import { type Config, contractConfig, privateStatePassword } from './config';
import { levelPrivateStateProvider } from '@midnight-ntwrk/midnight-js-level-private-state-provider';
import { assertIsContractAddress, createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import * as fsAsync from 'node:fs/promises';
import * as fs from 'node:fs';

let logger: Logger;

/**
 * Set when the wallet's state stream reports an error. A failed sync can leave the wallet's local
 * state inconsistent with the chain, and persisting that produces transactions the node rejects
 * (`1010: Invalid Transaction`), so the cache is skipped once this trips.
 */
let syncFailed = false;
// Instead of setting globalThis.crypto which is read-only, we'll ensure crypto is available
// but won't try to overwrite the global property
// @ts-expect-error: It's needed to enable WebSocket usage through apollo
globalThis.WebSocket = WebSocket;

declare global {
  interface BigInt {
    toJSON(): string;
  }
}

BigInt.prototype.toJSON = function (): string {
  return this.toString();
};

// A contract state carries the era of the ledger that wrote it. Midnight.js reads it into an era-neutral
// encoding, which the contract's own runtime turns into a state its generated `ledger()` can read; this
// keeps the read independent of which copy of the ledger WASM Midnight.js loaded.
export async function getOracleLedgerState(
  providers: OracleProviders,
  contractAddress: ContractAddress,
): Promise<Oracle.Ledger | null> {
  assertIsContractAddress(contractAddress);
  logger.info('Checking contract ledger state...');
  const read = await providers.publicDataProvider.queryContractState(contractAddress);
  if (read == null) {
    return null;
  }
  const era = await loadLedgerEra(read.contractState.era);
  const encoded = era.extractState(read.contractState.serialize());
  return Oracle.ledger(ContractStateValue.decode(encoded as Parameters<typeof ContractStateValue.decode>[0]));
}

/**
 * The compiled oracle, with the updater secret handed to its `updater_secret` witness. Without a
 * secret the contract can only be read; writes fail before anything is proven.
 */
export function compiledOracleContract(updaterSecret?: Uint8Array) {
  return CompiledContract.make('Oracle', Oracle.Contract).pipe(
    CompiledContract.withWitnesses(createWitnesses(updaterSecret)),
    CompiledContract.withCompiledFileAssets(contractConfig.zkConfigPath),
  );
}

/**
 * Circuits whose verifier key is normally absent on chain on purpose. The committee removes the key of
 * set_max_clock_ahead after deploying and inserts it only while the clock limit is being changed.
 */
export const WINDOW_CIRCUITS: readonly string[] = ['set_max_clock_ahead'];

/**
 * findDeployedContract checks every circuit of the build against the chain and refuses a contract that
 * has no key for one of them. This hides the window circuits from that check only; every other circuit
 * must still be on chain with the same key. setMaxClockAhead checks its own key before it is called.
 */
export function joinProviders(providers: OracleProviders): OracleProviders {
  const base = providers.zkConfigProvider;
  const zkConfigProvider = new Proxy(base, {
    get(target, prop) {
      if (prop === 'getVerifierKeys') {
        return (circuitIds: string[]) =>
          target.getVerifierKeys(circuitIds.filter((id) => !WINDOW_CIRCUITS.includes(id)) as never);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...providers, zkConfigProvider };
}

export async function joinContract(
  providers: OracleProviders,
  contractAddress: string,
  updaterSecret?: Uint8Array,
): Promise<DeployedOracleContract> {
  const oracleContract = await findDeployedContract(joinProviders(providers), {
    contractAddress,
    compiledContract: compiledOracleContract(updaterSecret),
    privateStateId: OraclePrivateStateId,
    initialPrivateState: {},
  });
  logger.info(`Joined contract at address: ${oracleContract.deployTxData.public.contractAddress}`);
  await checkUpdaterSecret(providers, oracleContract.deployTxData.public.contractAddress, updaterSecret);
  return oracleContract;
}

/**
 * Deploys the oracle with the commitment of `updaterSecret` as its updater and a k-of-n maintenance
 * committee as its maintenance authority (see maintenance.ts), then joins it.
 */
export async function deploy(
  providers: OracleProviders,
  networkId: string,
  updaterSecret: Uint8Array,
  committee: string[],
  threshold: number,
  maxClockAheadS: bigint,
): Promise<DeployedOracleContract> {
  const address = await deployWithCommittee(
    providers,
    networkId,
    compiledOracleContract(updaterSecret),
    updaterSecret,
    committee,
    threshold,
    maxClockAheadS,
  );
  return joinContract(providers, address, updaterSecret);
}

/**
 * Logs whether `updaterSecret` matches the contract's `updater_commitment`, so a wrong secret shows
 * up when joining rather than as a failed write. Returns true when it matches.
 */
export async function checkUpdaterSecret(
  providers: OracleProviders,
  contractAddress: ContractAddress,
  updaterSecret?: Uint8Array,
): Promise<boolean> {
  const state = await getOracleLedgerState(providers, contractAddress);
  if (!state) {
    return false;
  }
  logger.info(`Writer clock limit: ${state.max_clock_ahead_s} s ahead of the block time.`);
  const pending = state.pending_updater_commitment;
  if (pending.is_some) {
    logger.info(`An updater handover is pending, to commitment ${toHex(pending.value)}.`);
  }
  if (updaterSecret === undefined) {
    logger.info('No MIDNIGHT_UPDATER_SECRET set: this session can read the oracle but not write to it.');
    return false;
  }
  if (pending.is_some && toHex(updaterCommitment(updaterSecret)) === toHex(pending.value)) {
    logger.info('MIDNIGHT_UPDATER_SECRET is the proposed new updater: accept the handover to take over.');
    return false;
  }
  if (toHex(updaterCommitment(updaterSecret)) !== toHex(state.updater_commitment)) {
    logger.warn(
      'MIDNIGHT_UPDATER_SECRET does not match the updater of this contract: writes will be rejected ' +
        `(contract commitment ${toHex(state.updater_commitment)}).`,
    );
    return false;
  }
  logger.info('MIDNIGHT_UPDATER_SECRET matches the updater of this contract.');
  return true;
}

/**
 * Retires an oracle deployment whose maintenance authority is a single key in this CLI's database:
 * removes the verifier keys of all its circuits, `get_value` last, so a retirement that stops halfway
 * still has writes disabled. Afterwards nobody can write to it and contracts calling `get_value` fail;
 * its last values stay readable from the chain state. Freeze it afterwards (freezeContract), or its
 * key could put the verifier keys back. Contracts with a committee are retired with a signed update.
 */
export async function retireContract(providers: OracleProviders, contractAddress: string): Promise<void> {
  assertIsContractAddress(contractAddress);
  const operations = await readOperations(providers, contractAddress);
  const ordered = [...operations.filter((op) => op !== 'get_value'), ...operations.filter((op) => op === 'get_value')];
  for (const circuitId of ordered) {
    logger.info(`Removing the verifier key of ${circuitId} from ${contractAddress}...`);
    const result = await submitRemoveVerifierKeyTx(
      providers,
      compiledOracleContract(),
      contractAddress,
      circuitId as never,
    );
    logger.info(`Removed ${circuitId}: transaction ${result.public.txId} in block ${result.public.blockHeight}`);
  }
  logger.info(`${contractAddress} is retired: no circuit of it can be called any more.`);
}

/** The writer's clock for a write, in Unix seconds; the contract checks it against the block time. */
const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000));

export async function setValue(
  oracleContract: DeployedOracleContract,
  key: string,
  value: OracleValue,
): Promise<{ txId: string; blockHeight: number }> {
  logger.info('Performing oracle value update...');
  const finalizedTxData = await oracleContract.callTx.set_value(key, value, nowSeconds());
  logger.info(`Transaction ${finalizedTxData.public.txId} added in block ${finalizedTxData.public.blockHeight}`);
  return finalizedTxData.public;
}

export async function setMultipleValues(
  oracleContract: DeployedOracleContract,
  batch: [string, OracleValue][],
): Promise<{ txId: string; blockHeight: number }> {
  logger.info('Performing batch oracle update...');
  const finalizedTxData = await oracleContract.callTx.set_multiple_values(batch, nowSeconds());
  logger.info(`Transaction ${finalizedTxData.public.txId} added in block ${finalizedTxData.public.blockHeight}`);
  return finalizedTxData.public;
}

type TxResult = Promise<{ txId: string; blockHeight: number }>;

function logTx(finalized: { public: { txId: string; blockHeight: number } }) {
  logger.info(`Transaction ${finalized.public.txId} added in block ${finalized.public.blockHeight}`);
  return finalized.public;
}

/** Deletes a key, e.g. a test feed or a feed to reset; its next write then lands whatever its timestamp. */
export async function removeValue(oracleContract: DeployedOracleContract, key: string): TxResult {
  logger.info(`Removing ${key}...`);
  return logTx(await oracleContract.callTx.remove_value(key));
}

/** Changes the writer clock limit; the committee must have inserted set_max_clock_ahead's verifier key. */
export async function setMaxClockAhead(
  providers: OracleProviders,
  oracleContract: DeployedOracleContract,
  seconds: bigint,
): TxResult {
  const address = oracleContract.deployTxData.public.contractAddress;
  const state = await readContractState(providers, address);
  const operation = state.operation('set_max_clock_ahead');
  if (operation === undefined) {
    throw new Error(
      'The clock-limit window is closed: set_max_clock_ahead has no verifier key on chain. ' +
        'Have the committee open it first (prepare a maintenance update, option 2).',
    );
  }
  const localKey = await providers.zkConfigProvider.getVerifierKey('set_max_clock_ahead' as never);
  if (Buffer.compare(Buffer.from(operation.verifierKey), Buffer.from(localKey)) !== 0) {
    throw new Error('The verifier key of set_max_clock_ahead on chain differs from this build.');
  }
  logger.info(`Setting the writer clock limit to ${seconds} s...`);
  return logTx(await oracleContract.callTx.set_max_clock_ahead(seconds));
}

/** First step of a handover: proposes the holder of the secret behind `newCommitment` as the next updater. */
export async function proposeOracleUpdater(
  oracleContract: DeployedOracleContract,
  newCommitment: Uint8Array,
): TxResult {
  logger.info(`Proposing commitment ${toHex(newCommitment)} as the next oracle updater...`);
  return logTx(await oracleContract.callTx.propose_oracle_updater(newCommitment));
}

export async function cancelOracleUpdaterHandover(oracleContract: DeployedOracleContract): TxResult {
  logger.info('Cancelling the pending updater handover...');
  return logTx(await oracleContract.callTx.cancel_oracle_updater_handover());
}

/** Second step of a handover, run with the new updater's secret: takes over the updater role. */
export async function acceptOracleUpdater(oracleContract: DeployedOracleContract): TxResult {
  logger.info('Accepting the updater handover...');
  return logTx(await oracleContract.callTx.accept_oracle_updater());
}

export async function displayOracleValue(
  providers: OracleProviders,
  oracleContract: DeployedOracleContract,
  key: string,
) {
  const contractAddress = oracleContract.deployTxData.public.contractAddress;
  const state = await getOracleLedgerState(providers, contractAddress);
  if (!state) {
    logger.info(`There is no oracle contract deployed at ${contractAddress}.`);
  } else if (state.values.member(key)) {
    const value = state.values.lookup(key);
    logger.info(`Result: ${JSON.stringify(value)}`);
  } else {
    logger.info(`Value not found: ${key}`);
  }
  return { contractAddress, state };
}

// Midnight.js 5 hands transactions over as era-tagged handles, and the wallet facade keeps handles of its
// own; the two meet as bytes. Both providers serve ledger 9 only, the only ledger the networks accept.
// The facade signs with the seeds it was started from, so balancing no longer takes secret keys.
export function createWalletAndMidnightProvider(
  wallet: WalletFacade,
  keys: WalletKeys,
): { walletProvider: WalletProvider; midnightProvider: MidnightProvider } {
  const walletProvider = createLedger9WalletProvider({
    getCoinPublicKey: () => keys.shieldedSecretKeys.coinPublicKey,
    getEncryptionPublicKey: () => keys.shieldedSecretKeys.encryptionPublicKey,
    async balanceTx(tx, ttl) {
      const unbound = wallet.adoptTransaction(tx.serialize(), 'Unbound');
      const recipe = await wallet.balanceUnboundTransaction(unbound, { ttl: ttl ?? new Date(Date.now() + TX_TTL_MS) });
      return wallet.finalizeRecipe(recipe);
    },
  });
  const midnightProvider = createLedger9MidnightProvider((tx) =>
    wallet.submitTransaction(wallet.adoptTransaction(tx.serialize(), 'Finalized')),
  );
  return { walletProvider, midnightProvider };
}

function isSynced(state: FacadeState): boolean {
  return state.shielded.progress.isStrictlyComplete() && state.unshielded.progress.isStrictlyComplete();
}

/**
 * Renders a channel's replay cursor. On a fresh wallet the shielded and DUST channels stream the
 * chain's entire event history, which takes a long time on a network with real history - without the
 * cursor the log is indistinguishable from a hang.
 */
function channelProgress(progress: {
  appliedIndex: bigint;
  highestRelevantWalletIndex: bigint;
  isStrictlyComplete: () => boolean;
}): string {
  if (progress.isStrictlyComplete()) {
    return 'synced';
  }
  const { appliedIndex: applied, highestRelevantWalletIndex: target } = progress;
  // The target is only known once the first progress update arrives from the indexer.
  if (target <= 0n) {
    return `${applied}/? `.trim();
  }
  const percent = Number((applied * 1000n) / target) / 10;
  return `${applied}/${target} (${percent.toFixed(1)}%)`;
}

/** DUST pays the fees, so report it next to sync state. Throws while the DUST channel is still catching up. */
function dustBalance(state: FacadeState): bigint {
  try {
    return state.dust.balance(new Date());
  } catch {
    return 0n;
  }
}

function syncSummary(state: FacadeState): string {
  const unshielded = state.unshielded.progress.isStrictlyComplete()
    ? 'synced'
    : `applied ${state.unshielded.progress.appliedId}`;
  return (
    `unshielded=${unshielded}, shielded=${channelProgress(state.shielded.progress)}, ` +
    `dust=${channelProgress(state.dust.progress)}, dustBalance=${dustBalance(state)}`
  );
}

function logSyncProgress(state: FacadeState): void {
  logger.info(`Waiting for funds. ${syncSummary(state)}`);
}

/**
 * Reports sync progress for as long as the caller keeps the returned unsubscribe function unused.
 * The DUST and shielded channels keep replaying chain history after the menu appears, and fees cannot
 * be paid until DUST is spendable - without this the CLI is silent and an early write fails with
 * `Insufficient Funds: could not balance dust` for no visible reason.
 */
export function reportSyncProgress(wallet: WalletFacade, intervalMs = 30_000): () => void {
  let announced = false;
  const subscription = wallet
    .state()
    .pipe(Rx.throttleTime(intervalMs))
    .subscribe({
      next: (state) => {
        const dust = dustBalance(state);
        const synced =
          state.unshielded.progress.isStrictlyComplete() &&
          state.shielded.progress.isStrictlyComplete() &&
          state.dust.progress.isStrictlyComplete();
        if (synced && dust > 0n) {
          if (!announced) {
            announced = true;
            logger.info(`Wallet fully synced. DUST available for fees: ${dust}`);
          }
          return;
        }
        announced = false;
        logger.info(`Syncing. ${syncSummary(state)}`);
      },
      error: (e) => {
        syncFailed = true;
        logger.warn(`Wallet sync reported an error, the sync cache will not be saved: ${e}`);
      },
    });
  return () => subscription.unsubscribe();
}

export function waitForSync(wallet: WalletFacade) {
  return Rx.firstValueFrom(wallet.state().pipe(Rx.throttleTime(5_000), Rx.tap(logSyncProgress), Rx.filter(isSynced)));
}

export function waitForSyncProgress(wallet: WalletFacade) {
  return Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.throttleTime(5_000),
      Rx.tap(logSyncProgress),
      Rx.filter((state) => state.shielded.progress.isConnected || state.unshielded.progress.isConnected),
    ),
  );
}

// Every channel synced, DUST included (fee balancing spends DUST coins, so its state must be current),
// and a spendable DUST balance. The trailing throttle emission keeps the final, synced state from being
// dropped when the wallet goes quiet after catching up.
export function waitForFees(wallet: WalletFacade): Promise<FacadeState> {
  return Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.throttleTime(10_000, undefined, { leading: true, trailing: true }),
      Rx.tap(logSyncProgress),
      Rx.filter((state) => isSynced(state) && state.dust.progress.isStrictlyComplete()),
      Rx.filter((state) => {
        if (dustBalance(state) > 0n) {
          return true;
        }
        logger.info('Synced, but no DUST yet. Register NIGHT for DUST generation to this wallet.');
        return false;
      }),
    ),
  );
}

export function waitForFunds(wallet: WalletFacade) {
  return Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.throttleTime(10_000),
      Rx.tap(logSyncProgress),
      Rx.filter(isSynced),
      Rx.map((state) => state.unshielded.balances[nativeToken().raw] ?? 0n),
      Rx.filter((balance) => balance > 0n),
    ),
  );
}

type SerializedWalletState = {
  readonly shielded: string;
  readonly unshielded: string;
  readonly dust: string;
  readonly appliedId: string;
};

// Typed with `satisfies` rather than as `DefaultConfiguration`: annotating it widens away the fields the
// wallet factories in `initWallet` need to see.
function walletConfiguration({ networkId, indexer, indexerWS, node, proofServer }: Config) {
  return {
    networkId,
    // `forks` is left to the facade's default (ledger 9 from protocol version 2000000). Mainnet and preprod
    // report 1.x versions on their ledger 8 history and 2.x after the fork, so it splits them correctly.
    costParameters: { feeBlocksMargin: 5 },
    relayURL: new URL(node),
    provingServerUrl: new URL(proofServer),
    indexerClientConnection: { indexerHttpUrl: indexer, indexerWsUrl: indexerWS },
    txHistoryStorage: new NoOpTransactionHistoryStorage(),
    // A fresh wallet replays the chain's entire shielded and DUST event history. The SDK defaults
    // (size 10, timeout 1ms, spacing 4ms) apply that backlog in tiny batches behind a 4ms throttle,
    // which on a network with real history decays under GC pressure and exhausts the heap before
    // finishing. Larger batches with the inter-batch delay disabled keep memory flat and the rate up.
    batchUpdates: { size: 300_000, timeout: 100, spacing: 0 },
  } satisfies DefaultConfiguration;
}

async function initWallet(config: Config, keys: WalletKeys, serialized?: SerializedWalletState): Promise<WalletFacade> {
  const { seeds } = keys;
  const wallet = await WalletFacade.init({
    configuration: walletConfiguration(config),
    shielded: (c) =>
      serialized === undefined
        ? ShieldedWallet(c).startWithSeed(seeds.shielded)
        : ShieldedWallet(c).restore(serialized.shielded),
    unshielded: (c) =>
      serialized === undefined
        ? UnshieldedWallet(c).startWithPublicKey(PublicKey.fromKeyStore(keys.unshieldedKeystore))
        : UnshieldedWallet(c).restore(serialized.unshielded),
    dust: (c) =>
      serialized === undefined ? DustWallet(c).startWithSeed(seeds.dust) : DustWallet(c).restore(serialized.dust),
  });
  await wallet.start(seeds);
  return wallet;
}

export async function buildWalletAndWaitForFunds(
  config: Config,
  keys: WalletKeys,
  filename: string,
): Promise<WalletFacade> {
  const directoryPath = process.env.SYNC_CACHE;
  let wallet: WalletFacade;
  if (directoryPath !== undefined) {
    if (fs.existsSync(`${directoryPath}/${filename}`)) {
      logger.info(`Attempting to restore state from ${directoryPath}/${filename}`);
      try {
        const serializedStream = fs.createReadStream(`${directoryPath}/${filename}`, 'utf-8');
        const serialized = await streamToString(serializedStream);
        serializedStream.on('finish', () => {
          serializedStream.close();
        });
        const stateObject = JSON.parse(serialized) as SerializedWalletState;
        wallet = await initWallet(config, keys, stateObject);
        if ((await isAnotherChain(wallet, BigInt(stateObject.appliedId))) === true) {
          logger.warn('The chain was reset, building wallet from scratch');
          wallet = await initWallet(config, keys);
        } else {
          const newState = await waitForSync(wallet);
          if (isSynced(newState)) {
            logger.info('Wallet was able to sync from restored state');
          } else {
            logger.info(`Applied id: ${stateObject.appliedId}`);
            logger.warn('Wallet was not able to sync from restored state, building wallet from scratch');
            wallet = await initWallet(config, keys);
          }
        }
      } catch (error: unknown) {
        if (typeof error === 'string') {
          logger.error(error);
        } else if (error instanceof Error) {
          logger.error(error.message);
        } else {
          logger.error(error);
        }
        logger.warn('Wallet was not able to restore using the stored state, building wallet from scratch');
        wallet = await initWallet(config, keys);
      }
    } else {
      logger.info('Wallet save file not found, building wallet from scratch');
      wallet = await initWallet(config, keys);
    }
  } else {
    logger.info('File path for save file not found, building wallet from scratch');
    wallet = await initWallet(config, keys);
  }

  logger.info(`Your wallet address is: ${keys.unshieldedKeystore.getBech32Address()}`);
  // Fees are paid in DUST, so DUST is what has to be available, not NIGHT in this wallet: the NIGHT
  // generating its DUST can be held elsewhere (e.g. on Cardano, registered via the cNgD DApp).
  const ready = await waitForFees(wallet);
  const night = ready.unshielded.balances[nativeToken().raw] ?? 0n;
  logger.info(`Wallet synced. DUST available for fees: ${dustBalance(ready)}, NIGHT in this wallet: ${night}`);
  // Save right away, so a restart resumes from here even if the CLI is not exited via the menu.
  await saveState(wallet, filename);
  return wallet;
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  webcrypto.getRandomValues(bytes);
  return bytes;
}

// How long a built transaction stays valid. Midnight.js 5 applies it to every transaction it builds
// and passes it on to the wallet when balancing.
const TX_TTL_MS = 60 * 60 * 1000;

export async function configureProviders(
  wallet: WalletFacade,
  keys: WalletKeys,
  config: Config,
): Promise<OracleProviders> {
  const { walletProvider, midnightProvider } = createWalletAndMidnightProvider(wallet, keys);
  // Default integrity mode ('require'): Compact 0.36 writes an integrity manifest next to the keys, so
  // every key and ZKIR is checked against it before use.
  const zkConfigProvider = new NodeZkConfigProvider<OracleCircuits>(contractConfig.zkConfigPath);
  const password = privateStatePassword();
  const privateStateProvider = levelPrivateStateProvider<typeof OraclePrivateStateId>({
    privateStateStoreName: contractConfig.privateStateStoreName,
    privateStoragePasswordProvider: () => password,
    accountId: contractConfig.accountId,
  });
  await reencryptPrivateState(privateStateProvider, password);
  return createMidnightProviders({
    privateStateProvider,
    publicDataProvider: indexerPublicDataProvider({ queryURL: config.indexer, subscriptionURL: config.indexerWS }),
    zkConfigProvider,
    proofProvider: httpClientProofProvider({ url: config.proofServer, zkConfigProvider }),
    walletProvider,
    midnightProvider,
    config: { networkId: config.networkId, ttlSeconds: TX_TTL_MS / 1000 },
  });
}

/**
 * Re-encrypts the private state database (private states and maintenance authority keys) from
 * MIDNIGHT_PRIVATE_STATE_OLD_PASSWORD to the current password, once. Databases written by earlier
 * versions of this CLI use the old public default password.
 */
async function reencryptPrivateState(
  provider: ReturnType<typeof levelPrivateStateProvider>,
  password: string,
): Promise<void> {
  const oldPassword = process.env.MIDNIGHT_PRIVATE_STATE_OLD_PASSWORD;
  if (!oldPassword) {
    return;
  }
  logger.info('Re-encrypting the private state database with MIDNIGHT_PRIVATE_STATE_PASSWORD...');
  const states = await provider.changePassword(
    () => oldPassword,
    () => password,
  );
  const keys = await provider.changeSigningKeysPassword(
    () => oldPassword,
    () => password,
  );
  logger.info(
    `Re-encrypted ${states.entriesMigrated} private state(s) and ${keys.entriesMigrated} maintenance key(s). ` +
      'Remove MIDNIGHT_PRIVATE_STATE_OLD_PASSWORD now.',
  );
}

export function setLogger(_logger: Logger) {
  logger = _logger;
}

export function streamToString(stream: fs.ReadStream): Promise<string> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    stream.on('data', (chunk) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk));
    stream.on('error', (err) => {
      reject(err);
    });
    stream.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

export async function isAnotherChain(wallet: WalletFacade, appliedId: bigint) {
  const state = await waitForSyncProgress(wallet);
  const walletAppliedId = state.unshielded.progress.appliedId;
  if (walletAppliedId < appliedId - 1n) {
    logger.info(`Your applied id is: ${walletAppliedId} restored id: ${appliedId} so it is another chain`);
    return true;
  } else {
    logger.info(`Your applied id is: ${walletAppliedId} restored id: ${appliedId} ok`);
    return false;
  }
}

export async function saveState(wallet: WalletFacade, filename: string) {
  if (syncFailed) {
    logger.warn('Not saving the sync cache: the wallet reported a sync error and its state may be inconsistent');
    return;
  }
  const directoryPath = process.env.SYNC_CACHE;
  if (directoryPath !== undefined) {
    logger.info(`Saving state in ${directoryPath}/${filename}`);
    try {
      await fsAsync.mkdir(directoryPath, { recursive: true });
      const state = await Rx.firstValueFrom(wallet.state());
      const serializedState = JSON.stringify({
        shielded: await wallet.shielded.serializeState(),
        unshielded: await wallet.unshielded.serializeState(),
        dust: await wallet.dust.serializeState(),
        appliedId: state.unshielded.progress.appliedId.toString(),
      } satisfies SerializedWalletState);
      await new Promise<void>((resolve, reject) => {
        const writer = fs.createWriteStream(`${directoryPath}/${filename}`);
        writer.on('finish', () => {
          logger.info(`File '${directoryPath}/${filename}' written successfully.`);
          resolve();
        });
        writer.on('error', (err) => {
          logger.error(err);
          reject(err);
        });
        writer.write(serializedState);
        writer.end();
      });
    } catch (e) {
      if (typeof e === 'string') {
        logger.warn(e);
      } else if (e instanceof Error) {
        logger.warn(e.message);
      }
    }
  } else {
    logger.info('Not saving cache as sync cache was not defined');
  }
}
