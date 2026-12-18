/**
 * Contract maintenance with the ledger API, for what Midnight.js 5 does not cover: deploying with a
 * k-of-n maintenance committee, updates signed by several committee members, and freezing a retired
 * single-key contract. Midnight.js still proves, balances and submits the transactions.
 *
 * The ledger's rules (ledger 9): an authority is ContractMaintenanceAuthority(committee, threshold,
 * counter). A MaintenanceUpdate(address, updates, counter) needs signatures of at least `threshold`
 * distinct committee members over its `dataToSign`, in increasing committee-index order, and its
 * counter must equal the contract's current one. A ReplaceAuthority must carry counter + 1.
 */
import * as ledger from '@midnightntwrk/ledger-v9';
import { createUnprovenDeployTx, submitTx } from '@midnight-ntwrk/midnight-js-contracts';
import { LedgerTransaction } from '@midnight-ntwrk/midnight-js-types';
import { assertIsContractAddress } from '@midnight-ntwrk/midnight-js-utils';
import { toHex, updaterCommitment } from '@dia/midnight-oracle-contract';
import * as fs from 'node:fs';
import { type Logger } from 'pino';
import { type OracleProviders } from './common-types';
import {
  BURN_KEY,
  CLOCK_LIMIT_CIRCUIT,
  SIGNATURE_KIND,
  type SignatureFile,
  UPDATE_KIND,
  type UpdateFile,
  type UpdateSpec,
  buildUpdate,
  hex,
  validateCommittee,
  vk,
} from './maintenance-core';

export {
  BURN_KEY,
  CLOCK_LIMIT_CIRCUIT,
  type SignatureFile,
  type UpdateFile,
  type UpdateSpec,
  readUpdateFile,
  signUpdate,
  validateCommittee,
} from './maintenance-core';

let logger: Logger;
export function setMaintenanceLogger(_logger: Logger) {
  logger = _logger;
}

const TTL_MS = 30 * 60_000;

/** MIDNIGHT_MAX_CLOCK_AHEAD_SECONDS: how far a writer's clock may run ahead of the block time (default 300). */
export function maxClockAheadFromEnv(): bigint {
  const text = (process.env.MIDNIGHT_MAX_CLOCK_AHEAD_SECONDS ?? '').trim() || '300';
  const seconds = Number(text);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) {
    throw new Error(`MIDNIGHT_MAX_CLOCK_AHEAD_SECONDS must be 1 to 86400 seconds, not "${text}"`);
  }
  return BigInt(seconds);
}

/** The committee from MIDNIGHT_MAINTENANCE_COMMITTEE (comma-separated keys) and _THRESHOLD. */
export function committeeFromEnv(): { committee: string[]; threshold: number } {
  const committee = (process.env.MIDNIGHT_MAINTENANCE_COMMITTEE ?? '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length > 0);
  const threshold = Number(process.env.MIDNIGHT_MAINTENANCE_THRESHOLD ?? '');
  if (committee.length === 0) {
    throw new Error("Set MIDNIGHT_MAINTENANCE_COMMITTEE to the members' public keys, comma-separated");
  }
  validateCommittee(committee, threshold);
  return { committee, threshold };
}

export async function readContractState(providers: OracleProviders, address: string): Promise<ledger.ContractState> {
  assertIsContractAddress(address);
  const read = await providers.publicDataProvider.queryContractState(address);
  if (read == null) {
    throw new Error(`There is no contract at ${address}`);
  }
  return read.contractState.deserialize({ v9: ledger.ContractState }) as ledger.ContractState;
}

export async function readAuthority(providers: OracleProviders, address: string) {
  const authority = (await readContractState(providers, address)).maintenanceAuthority;
  return {
    committee: authority.committee.map((k) => k.value),
    threshold: authority.threshold,
    counter: authority.counter,
  };
}

/** The entry points that still have a verifier key, by name. */
export async function readOperations(providers: OracleProviders, address: string): Promise<string[]> {
  const state = await readContractState(providers, address);
  return state.operations().map((op) => (typeof op === 'string' ? op : Buffer.from(op).toString('utf8')));
}

async function submitIntent(providers: OracleProviders, networkId: string, intent: ledger.UnprovenIntent) {
  const tx = ledger.Transaction.fromParts(networkId, undefined, undefined, intent);
  return submitTx(providers as never, { unprovenTx: LedgerTransaction.seal('v9', 'Unproven', tx) });
}

async function buildCommitteeDeploy(
  providers: OracleProviders,
  compiledContract: unknown,
  commitment: Uint8Array,
  committee: string[],
  threshold: number,
  maxClockAheadS: bigint,
): Promise<ledger.ContractDeploy> {
  const unproven = await createUnprovenDeployTx(
    providers as never,
    {
      compiledContract,
      args: [commitment, maxClockAheadS],
      initialPrivateState: {},
      // Required by Midnight.js; replaced by the committee below and never stored.
      signingKey: ledger.sampleSigningKey(),
    } as never,
  );
  const state = (unproven.public.initialContractState as any).deserialize({
    v9: ledger.ContractState,
  }) as ledger.ContractState;
  state.maintenanceAuthority = new ledger.ContractMaintenanceAuthority(committee.map(vk), threshold, 0n);
  return new ledger.ContractDeploy(state);
}

/**
 * Computes the fee of deploying the oracle with this committee under the network's current ledger
 * parameters, without submitting anything. The parameters are read along with the state of any
 * existing contract (`referenceContract`). Paying the fee adds a DUST spend, which costs a little more.
 */
export async function estimateDeployFee(
  providers: OracleProviders,
  networkId: string,
  compiledContract: unknown,
  committee: string[],
  threshold: number,
  maxClockAheadS: bigint,
  referenceContract: string,
): Promise<bigint> {
  assertIsContractAddress(referenceContract);
  const read = await providers.publicDataProvider.queryContractState(referenceContract);
  if (read == null) {
    throw new Error(`There is no contract at ${referenceContract} to read the ledger parameters with`);
  }
  const params = (read as any).ledgerParameters.deserialize({ v9: ledger.LedgerParameters }) as ledger.LedgerParameters;
  const deploy = await buildCommitteeDeploy(
    providers,
    compiledContract,
    new Uint8Array(32),
    committee,
    threshold,
    maxClockAheadS,
  );
  const tx = ledger.Transaction.fromParts(
    networkId,
    undefined,
    undefined,
    ledger.Intent.new(new Date(Date.now() + TTL_MS)).addDeploy(deploy),
  );
  const fee = tx.fees(params);
  logger.info(
    `Deploy fee under the current ledger parameters: ${Number(fee) / 1e15} DUST (${fee} specks), plus a little ` +
      'for the DUST spend that pays it. Compare with "DUST available for fees" above.',
  );
  return fee;
}

/**
 * Deploys the oracle with a k-of-n maintenance committee instead of Midnight.js's single key. No
 * maintenance key is created or stored on this machine.
 */
export async function deployWithCommittee(
  providers: OracleProviders,
  networkId: string,
  compiledContract: unknown,
  updaterSecret: Uint8Array,
  committee: string[],
  threshold: number,
  maxClockAheadS: bigint,
): Promise<string> {
  validateCommittee(committee, threshold);
  const commitment = updaterCommitment(updaterSecret);
  logger.info(
    `Deploying the oracle with updater commitment ${toHex(commitment)}, writer clock limit ${maxClockAheadS} s and ` +
      `a ${threshold}-of-${committee.length} maintenance committee: ${committee.join(', ')}`,
  );
  const deploy = await buildCommitteeDeploy(
    providers,
    compiledContract,
    commitment,
    committee,
    threshold,
    maxClockAheadS,
  );
  const result = await submitIntent(
    providers,
    networkId,
    ledger.Intent.new(new Date(Date.now() + TTL_MS)).addDeploy(deploy),
  );
  logger.info(`Deployed contract at address: ${deploy.address} (transaction ${(result as any).txId})`);

  const authority = await readAuthority(providers, deploy.address);
  if (
    authority.threshold !== threshold ||
    authority.committee.length !== committee.length ||
    authority.committee.some((k, i) => k !== committee[i])
  ) {
    throw new Error(`The deployed contract's authority does not match: ${JSON.stringify(authority)}`);
  }
  logger.info(
    `Maintenance committee confirmed on chain: ${threshold}-of-${committee.length}, counter ${authority.counter}`,
  );
  logger.info(
    `Next: have the committee close the clock-limit window (remove the verifier key of ${CLOCK_LIMIT_CIRCUIT}); ` +
      'that first update also proves the committee can sign.',
  );
  return deploy.address;
}

/**
 * Writes an update for the committee to sign, as a JSON file: the contract, its current counter and
 * authority, the updates and the bytes to sign. Members sign it offline with `maintenance-signer`.
 */
export async function prepareUpdate(
  providers: OracleProviders,
  networkId: string,
  contract: string,
  updates: UpdateSpec[],
  description: string,
  outFile: string,
): Promise<UpdateFile> {
  const authority = await readAuthority(providers, contract);
  const file: Omit<UpdateFile, 'dataToSign'> = {
    kind: UPDATE_KIND,
    networkId,
    contract,
    counter: authority.counter.toString(),
    authority: { committee: authority.committee, threshold: authority.threshold },
    updates,
    description,
    createdAt: new Date().toISOString(),
  };
  const update = buildUpdate(file);
  const full: UpdateFile = { ...file, dataToSign: hex(update.dataToSign) };
  fs.writeFileSync(outFile, `${JSON.stringify(full, null, 2)}\n`, { flag: 'wx' });
  logger.info(
    `Wrote ${outFile}: "${description}" for ${contract} at counter ${full.counter}. It needs ${authority.threshold} of ` +
      `${authority.committee.length} signatures. Members sign it with: npm run maintenance-signer -- sign ${outFile} <key file>`,
  );
  return full;
}

/**
 * Checks the collected signatures and submits the update: it must still match the contract's
 * counter and authority, every signature must verify for a committee member, and there must be at
 * least `threshold` of them.
 */
export async function submitSignedUpdate(
  providers: OracleProviders,
  networkId: string,
  update: UpdateFile,
  signatures: SignatureFile[],
): Promise<void> {
  const authority = await readAuthority(providers, update.contract);
  if (authority.counter.toString() !== update.counter) {
    throw new Error(
      `The contract's counter is now ${authority.counter}, the update was made for ${update.counter}: ` +
        'another update landed first, so prepare and sign it again',
    );
  }
  const data = Buffer.from(update.dataToSign, 'hex');
  const byIndex = new Map<number, string>();
  for (const s of signatures) {
    if (s.kind !== SIGNATURE_KIND || s.contract !== update.contract || s.dataToSign !== update.dataToSign) {
      throw new Error(`A signature by ${s.verifyingKey} is for a different update`);
    }
    const index = authority.committee.indexOf(s.verifyingKey);
    if (index < 0) {
      throw new Error(`${s.verifyingKey} is not a member of the contract's committee`);
    }
    if (!ledger.verifySignature(vk(s.verifyingKey), data, { tag: 'schnorr', value: s.signature })) {
      throw new Error(`The signature by member #${index} (${s.verifyingKey}) does not verify`);
    }
    byIndex.set(index, s.signature);
  }
  if (byIndex.size < authority.threshold) {
    throw new Error(`${byIndex.size} valid signature(s), ${authority.threshold} needed`);
  }
  let mu = buildUpdate(update);
  for (const [index, signature] of [...byIndex.entries()].sort((a, b) => a[0] - b[0])) {
    mu = mu.addSignature(BigInt(index), { tag: 'schnorr', value: signature });
  }
  logger.info(`Submitting "${update.description}" with ${byIndex.size} signature(s)...`);
  const result = await submitIntent(
    providers,
    networkId,
    ledger.Intent.new(new Date(Date.now() + TTL_MS)).addMaintenanceUpdate(mu),
  );
  logger.info(`Submitted: transaction ${(result as any).txId}`);
  const after = await readAuthority(providers, update.contract);
  logger.info(
    `Authority now: ${after.threshold}-of-${after.committee.length} (${after.committee.join(', ')}), counter ${after.counter}`,
  );
}

/** The key in this CLI's database that is the single-key maintenance authority of `contract`. */
async function storedAuthorityKey(providers: OracleProviders, contract: string) {
  const authority = await readAuthority(providers, contract);
  if (authority.committee.length === 1 && authority.committee[0] === BURN_KEY.value) {
    return { authority, signingKey: undefined, frozen: true };
  }
  if (authority.committee.length !== 1 || authority.threshold !== 1) {
    throw new Error(
      `${contract} has a ${authority.threshold}-of-${authority.committee.length} committee: change it with a signed ` +
        'update instead',
    );
  }
  const signingKey = await providers.privateStateProvider.getSigningKey(contract as never);
  if (!signingKey) {
    throw new Error(`This CLI's database holds no maintenance key for ${contract}`);
  }
  if (ledger.signatureVerifyingKey(signingKey as ledger.SigningKey).value !== authority.committee[0]) {
    throw new Error(`The key stored for ${contract} is not its maintenance authority (${authority.committee[0]})`);
  }
  return { authority, signingKey: signingKey as ledger.SigningKey, frozen: false };
}

/**
 * Retires a contract whose authority is a single key held in this CLI's database: one update, signed
 * by that key, removes the verifier keys of all its circuits as the chain lists them, so it does not
 * depend on the circuits of this build (an older contract can have others).
 */
export async function retireSingleKey(providers: OracleProviders, networkId: string, contract: string): Promise<void> {
  const operations = await readOperations(providers, contract);
  if (operations.length === 0) {
    logger.info(`${contract} has no circuits left: it is already retired.`);
    return;
  }
  const { authority, signingKey, frozen } = await storedAuthorityKey(providers, contract);
  if (frozen || signingKey === undefined) {
    throw new Error(`${contract} is frozen with circuits left (${operations.join(', ')}): nobody can remove them`);
  }
  let mu = buildUpdate({
    contract,
    counter: authority.counter.toString(),
    updates: operations.map((circuit) => ({ type: 'remove-verifier-key' as const, circuit })),
  });
  mu = mu.addSignature(0n, ledger.signData(signingKey, mu.dataToSign));
  logger.info(`Removing the verifier keys of ${operations.join(', ')} from ${contract} in one transaction...`);
  const result = await submitIntent(
    providers,
    networkId,
    ledger.Intent.new(new Date(Date.now() + TTL_MS)).addMaintenanceUpdate(mu),
  );
  logger.info(`Submitted: transaction ${(result as any).txId}`);
  const left = await readOperations(providers, contract);
  if (left.length > 0) {
    throw new Error(`Circuits still on ${contract}: ${left.join(', ')}`);
  }
  logger.info(`${contract} is retired: no circuit of it can be called any more. Freeze it next (option 7).`);
}

/**
 * Freezes a retired contract whose authority is a single key held in this CLI's database: one last
 * update, signed by that key, replaces the authority with the burn key, so nobody can restore its
 * verifier keys or change it in any other way again.
 */
export async function freezeContract(providers: OracleProviders, networkId: string, contract: string): Promise<void> {
  const { authority, signingKey, frozen } = await storedAuthorityKey(providers, contract);
  if (frozen || signingKey === undefined) {
    logger.info(`${contract} is already frozen (its authority is the burn key).`);
    return;
  }
  const left = await readOperations(providers, contract);
  if (left.length > 0) {
    throw new Error(`Retire ${contract} first (option 6): it still has the circuits ${left.join(', ')}`);
  }
  let mu = new ledger.MaintenanceUpdate(
    contract,
    [new ledger.ReplaceAuthority(new ledger.ContractMaintenanceAuthority([BURN_KEY], 1, authority.counter + 1n))],
    authority.counter,
  );
  mu = mu.addSignature(0n, ledger.signData(signingKey, mu.dataToSign));
  logger.info(`Replacing the maintenance authority of ${contract} with the burn key ${BURN_KEY.value}...`);
  const result = await submitIntent(
    providers,
    networkId,
    ledger.Intent.new(new Date(Date.now() + TTL_MS)).addMaintenanceUpdate(mu),
  );
  logger.info(`Submitted: transaction ${(result as any).txId}`);
  const after = await readAuthority(providers, contract);
  if (after.committee.length !== 1 || after.committee[0] !== BURN_KEY.value) {
    throw new Error(
      `The authority did not change as expected: ${JSON.stringify(after, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`,
    );
  }
  logger.info(
    `${contract} is frozen: its authority is the burn key (counter ${after.counter}). The old key in this database ` +
      'can no longer sign anything for it.',
  );
}
