import { pureCircuits, type Witnesses } from "./managed/oracle/contract/index.js";

// The oracle keeps no private state: the updater secret is held by the app (oracle-cli, feeder) and
// handed to the contract through the `updater_secret` witness, so it is never stored by Midnight.js.
export type OraclePrivateState = {};

export const UPDATER_SECRET_BYTES = 32;

/**
 * Witnesses for an app that writes to the oracle with `secret`. Without a secret, only `get_value`
 * can be called; a write fails before anything is proven.
 */
export function createWitnesses(secret?: Uint8Array): Witnesses<OraclePrivateState> {
  if (secret !== undefined && secret.length !== UPDATER_SECRET_BYTES) {
    throw new Error(`The oracle updater secret must be ${UPDATER_SECRET_BYTES} bytes`);
  }
  return {
    updater_secret: ({ privateState }) => {
      if (secret === undefined) {
        throw new Error(
          "No oracle updater secret is configured, so this app cannot write to the oracle"
        );
      }
      return [privateState, secret];
    }
  };
}

// Read-only witnesses, for apps that only call `get_value`.
export const witnesses = createWitnesses();

/** The commitment the contract stores for `secret` (its `updater_commitment` ledger field). */
export function updaterCommitment(secret: Uint8Array): Uint8Array {
  return pureCircuits.updater_commitment_of(secret);
}

/** Parses a 32-byte updater secret given as 64 hex characters (an optional 0x prefix is allowed). */
export function parseUpdaterSecret(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error("The oracle updater secret must be 64 hex characters (32 bytes)");
  }
  return Uint8Array.from(Buffer.from(clean, "hex"));
}

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
