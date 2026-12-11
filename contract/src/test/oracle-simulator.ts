import {
  type CircuitContext,
  type CoinPublicKey,
  createCircuitContext,
  createConstructorContext,
  decodeCoinPublicKey,
  sampleContractAddress
} from "@midnight-ntwrk/compact-runtime";
import crypto from "node:crypto";
import { Contract, ledger, type OracleValue } from "../managed/oracle/contract/index.js";
import { createWitnesses, type OraclePrivateState, updaterCommitment } from "../witnesses";

export function randomSecret(): Uint8Array {
  return new Uint8Array(crypto.randomBytes(32));
}

export function randomCoinPublicKey(): CoinPublicKey {
  return decodeCoinPublicKey(new Uint8Array(crypto.randomBytes(32)));
}

/** Block time used by the simulator, in Unix seconds. */
export const BLOCK_TIME_S = 1_800_000_000;

/**
 * Runs the oracle's circuits locally against one ledger state. Each caller is an app holding some
 * secret (or none) and reporting some coin public key; both can be switched with `as`. The block time
 * is fixed (BLOCK_TIME_S) unless changed with `atBlockTime`.
 */
export class OracleSimulator {
  #context: CircuitContext<OraclePrivateState>;
  #contract: Contract<OraclePrivateState>;
  #coinPublicKey: CoinPublicKey;
  #time: number;

  private constructor(
    context: CircuitContext<OraclePrivateState>,
    contract: Contract<OraclePrivateState>,
    coinPublicKey: CoinPublicKey,
    time: number
  ) {
    this.#context = context;
    this.#contract = contract;
    this.#coinPublicKey = coinPublicKey;
    this.#time = time;
  }

  static async deploy(
    updaterSecret: Uint8Array,
    deployer: CoinPublicKey = randomCoinPublicKey(),
    maxClockAheadS: bigint = 300n
  ) {
    const contract = new Contract<OraclePrivateState>(createWitnesses(updaterSecret));
    const { currentContractState } = await contract.initialState(
      createConstructorContext({}, deployer),
      updaterCommitment(updaterSecret),
      maxClockAheadS
    );
    const context = createCircuitContext<OraclePrivateState>({
      circuitId: "set_value",
      contractAddress: sampleContractAddress(),
      coinPublicKeyOrZswapState: deployer,
      contractState: currentContractState,
      privateState: {},
      time: BLOCK_TIME_S
    });
    return new OracleSimulator(context, contract, deployer, BLOCK_TIME_S);
  }

  #rebuild() {
    this.#context = createCircuitContext<OraclePrivateState>({
      circuitId: "set_value",
      contractAddress: this.#context.callContext.contractAddress,
      coinPublicKeyOrZswapState: this.#coinPublicKey,
      contractState: this.#context.callContext.currentQueryContext.state,
      privateState: {},
      time: this.#time
    });
  }

  /** Continue as an app holding `secret` (undefined: no secret), optionally reporting `coinPublicKey`. */
  as(secret: Uint8Array | undefined, coinPublicKey?: CoinPublicKey) {
    this.#contract = new Contract<OraclePrivateState>(createWitnesses(secret));
    if (coinPublicKey !== undefined) {
      this.#coinPublicKey = coinPublicKey;
      this.#rebuild();
    }
    return this;
  }

  /** Continue with the block time set to `seconds`. */
  atBlockTime(seconds: number) {
    this.#time = seconds;
    this.#rebuild();
    return this;
  }

  getLedger() {
    return ledger(this.#context.callContext.currentQueryContext.state);
  }

  async getValue(key: string) {
    return (await this.#contract.circuits.get_value(this.#context, key)).result;
  }

  async setValue(key: string, value: OracleValue, nowS: bigint = BigInt(this.#time)) {
    this.#context = (
      await this.#contract.impureCircuits.set_value(this.#context, key, value, nowS)
    ).context;
    return this.getLedger();
  }

  async setMultipleValues(batch: [string, OracleValue][], nowS: bigint = BigInt(this.#time)) {
    this.#context = (
      await this.#contract.impureCircuits.set_multiple_values(this.#context, batch, nowS)
    ).context;
    return this.getLedger();
  }

  async setMaxClockAhead(seconds: bigint) {
    this.#context = (
      await this.#contract.impureCircuits.set_max_clock_ahead(this.#context, seconds)
    ).context;
    return this.getLedger();
  }

  async removeValue(key: string) {
    this.#context = (await this.#contract.impureCircuits.remove_value(this.#context, key)).context;
    return this.getLedger();
  }

  async proposeOracleUpdater(newCommitment: Uint8Array) {
    this.#context = (
      await this.#contract.impureCircuits.propose_oracle_updater(this.#context, newCommitment)
    ).context;
    return this.getLedger();
  }

  async cancelOracleUpdaterHandover() {
    this.#context = (
      await this.#contract.impureCircuits.cancel_oracle_updater_handover(this.#context)
    ).context;
    return this.getLedger();
  }

  async acceptOracleUpdater() {
    this.#context = (
      await this.#contract.impureCircuits.accept_oracle_updater(this.#context)
    ).context;
    return this.getLedger();
  }
}
