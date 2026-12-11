/**
 * The parts of contract maintenance that need no wallet, network or compiled contract: committee
 * checks, update and signature files, and signing. Used by the CLI and by the offline signer that
 * committee members run.
 */
import * as ledger from '@midnightntwrk/ledger-v9';
import * as fs from 'node:fs';

/**
 * BIP-341's "nothing up my sleeve" point: a valid x-only public key whose private key nobody knows,
 * so an authority made of it alone can never sign again.
 */
export const BURN_KEY: ledger.SignatureVerifyingKey = {
  tag: 'schnorr',
  value: '50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0',
};

export const UPDATE_KIND = 'dia-oracle-maintenance-update/v1';
export const SIGNATURE_KIND = 'dia-oracle-maintenance-signature/v1';
export type UpdateSpec =
  | { type: 'replace-authority'; committee: string[]; threshold: number }
  | { type: 'remove-verifier-key'; circuit: string }
  | { type: 'insert-verifier-key'; circuit: string; verifierKey: string };

/**
 * The circuit that changes the writer clock limit. The committee removes its verifier key right after
 * deployment and inserts it only while a change is due; the updater then calls it.
 */
export const CLOCK_LIMIT_CIRCUIT = 'set_max_clock_ahead';

export type UpdateFile = {
  kind: typeof UPDATE_KIND;
  networkId: string;
  contract: string;
  counter: string;
  authority: { committee: string[]; threshold: number };
  updates: UpdateSpec[];
  description: string;
  dataToSign: string;
  createdAt: string;
};

export type SignatureFile = {
  kind: typeof SIGNATURE_KIND;
  contract: string;
  counter: string;
  dataToSign: string;
  verifyingKey: string;
  signature: string;
};

export const vk = (hex: string): ledger.SignatureVerifyingKey => ({ tag: 'schnorr', value: hex.trim().toLowerCase() });
export const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/**
 * Checks a committee before it is put on chain: valid and distinct keys, a threshold of at least 2
 * (0 would let anyone change the contract, 1 is a single key) and below the committee size (equal or
 * above, one lost key, or every key, locks the contract for good).
 */
export function validateCommittee(committee: string[], threshold: number): ledger.ContractMaintenanceAuthority {
  const keys = committee.map((k) => k.trim().toLowerCase()).filter((k) => k.length > 0);
  for (const k of keys) {
    if (!/^[0-9a-f]{64}$/.test(k)) {
      throw new Error(`Committee key ${k} is not a 32-byte x-only Schnorr public key (64 hex characters)`);
    }
  }
  if (new Set(keys).size !== keys.length) {
    throw new Error('The committee lists a key more than once: each member needs their own key');
  }
  if (keys.includes(BURN_KEY.value)) {
    throw new Error('The committee contains the burn key, which nobody can sign with');
  }
  if (!Number.isInteger(threshold) || threshold < 2) {
    throw new Error(`The threshold must be at least 2, not ${threshold}`);
  }
  if (threshold >= keys.length) {
    throw new Error(
      `A ${threshold}-of-${keys.length} committee is locked as soon as one key is lost: use fewer signers than members`,
    );
  }
  // The ledger rejects malformed keys here.
  return new ledger.ContractMaintenanceAuthority(keys.map(vk), threshold, 0n);
}

export function buildUpdates(specs: UpdateSpec[], counter: bigint): ledger.SingleUpdate[] {
  return specs.map((spec) => {
    switch (spec.type) {
      case 'replace-authority': {
        validateCommittee(spec.committee, spec.threshold);
        return new ledger.ReplaceAuthority(
          new ledger.ContractMaintenanceAuthority(spec.committee.map(vk), spec.threshold, counter + 1n),
        );
      }
      case 'remove-verifier-key':
        return new ledger.VerifierKeyRemove(spec.circuit, new ledger.ContractOperationVersion('v4'));
      case 'insert-verifier-key':
        return new ledger.VerifierKeyInsert(
          spec.circuit,
          new ledger.ContractOperationVersionedVerifierKey('v4', Buffer.from(spec.verifierKey, 'hex')),
        );
    }
  });
}

export function buildUpdate(file: Pick<UpdateFile, 'contract' | 'counter' | 'updates'>): ledger.MaintenanceUpdate {
  const counter = BigInt(file.counter);
  return new ledger.MaintenanceUpdate(file.contract, buildUpdates(file.updates, counter), counter);
}

export function readUpdateFile(path: string): UpdateFile {
  const file = JSON.parse(fs.readFileSync(path, 'utf8')) as UpdateFile;
  if (file.kind !== UPDATE_KIND) {
    throw new Error(`${path} is not a maintenance update file`);
  }
  if (hex(buildUpdate(file).dataToSign) !== file.dataToSign) {
    throw new Error(`${path}: its updates do not produce its dataToSign; the file was changed`);
  }
  return file;
}

/** Signs an update file with a member's key, offline. Returns the signature file's content. */
export function signUpdate(update: UpdateFile, signingKeyHex: string): SignatureFile {
  const sk: ledger.SigningKey = { tag: 'schnorr', value: signingKeyHex.trim().toLowerCase() };
  const data = Buffer.from(update.dataToSign, 'hex');
  const pub = ledger.signatureVerifyingKey(sk).value;
  if (!update.authority.committee.includes(pub)) {
    throw new Error(`This key (${pub}) is not a member of the contract's committee`);
  }
  return {
    kind: SIGNATURE_KIND,
    contract: update.contract,
    counter: update.counter,
    dataToSign: update.dataToSign,
    verifyingKey: pub,
    signature: ledger.signData(sk, data).value,
  };
}
