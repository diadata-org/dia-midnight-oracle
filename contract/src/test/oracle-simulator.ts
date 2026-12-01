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

/**
 * Runs the oracle's circuits locally against one ledger state. Each caller is an app holding some
 * secret (or none) and reporting some coin public key; both can be switched with `as`.
 */
export class OracleSimulator {
  #context: CircuitContext<OraclePrivateState>;
  #contract: Contract<OraclePrivateState>;

  private constructor(
    context: CircuitContext<OraclePrivateState>,
    contract: Contract<OraclePrivateState>
  ) {
    this.#context = context;
    this.#contract = contract;
  }

  static async deploy(updaterSecret: Uint8Array, deployer: CoinPublicKey = randomCoinPublicKey()) {
    const contract = new Contract<OraclePrivateState>(createWitnesses(updaterSecret));
    const { currentPrivateState, currentContractState, currentZswapLocalState } =
      await contract.initialState(
        createConstructorContext({}, deployer),
        updaterCommitment(updaterSecret)
      );
    const context = createCircuitContext<OraclePrivateState>({
      circuitId: "set_value",
      contractAddress: sampleContractAddress(),
      coinPublicKeyOrZswapState: currentZswapLocalState,
      contractState: currentContractState,
      privateState: currentPrivateState
    });
    return new OracleSimulator(context, contract);
  }

  /** Continue as an app holding `secret` (undefined: no secret), optionally reporting `coinPublicKey`. */
  as(secret: Uint8Array | undefined, coinPublicKey?: CoinPublicKey) {
    this.#contract = new Contract<OraclePrivateState>(createWitnesses(secret));
    if (coinPublicKey !== undefined) {
      this.#context = createCircuitContext<OraclePrivateState>({
        circuitId: "set_value",
        contractAddress: this.#context.callContext.contractAddress,
        coinPublicKeyOrZswapState: coinPublicKey,
        contractState: this.#context.callContext.currentQueryContext.state,
        privateState: {}
      });
    }
    return this;
  }

  getLedger() {
    return ledger(this.#context.callContext.currentQueryContext.state);
  }

  async getValue(key: string) {
    return (await this.#contract.circuits.get_value(this.#context, key)).result;
  }

  async setValue(key: string, value: OracleValue) {
    this.#context = (
      await this.#contract.impureCircuits.set_value(this.#context, key, value)
    ).context;
    return this.getLedger();
  }

  async setMultipleValues(batch: [string, OracleValue][]) {
    this.#context = (
      await this.#contract.impureCircuits.set_multiple_values(this.#context, batch)
    ).context;
    return this.getLedger();
  }

  async changeOracleUpdater(newCommitment: Uint8Array) {
    this.#context = (
      await this.#contract.impureCircuits.change_oracle_updater(this.#context, newCommitment)
    ).context;
    return this.getLedger();
  }
}
