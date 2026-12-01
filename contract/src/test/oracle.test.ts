import { describe, it, expect } from "vitest";
import { type OracleValue, pureCircuits } from "../managed/oracle/contract/index.js";
import { createWitnesses, parseUpdaterSecret, toHex, updaterCommitment } from "../witnesses";
import { OracleSimulator, randomCoinPublicKey, randomSecret } from "./oracle-simulator";

const ORACLE_UPDATER_ERR = "failed assert: Caller is not the oracle updater";

const now = () => BigInt(Date.now());

describe("DIA Oracle smart contract", () => {
  const key = "NIGHT/USD";
  const value: OracleValue = { value: 123n, timestamp: now() };
  const batch = Array.from({ length: 10 }, (_, idx): [string, OracleValue] => [
    `key-${idx + 1}`,
    { value: BigInt(idx * 100), timestamp: now() }
  ]);

  describe("constructor", () => {
    it("stores the commitment of the updater secret, not the secret", async () => {
      const secret = randomSecret();
      const simulator = await OracleSimulator.deploy(secret);
      const state = simulator.getLedger();
      expect(state.values.isEmpty()).toBe(true);
      expect(toHex(state.updater_commitment)).toBe(toHex(updaterCommitment(secret)));
      expect(toHex(state.updater_commitment)).not.toBe(toHex(secret));
    });
  });

  describe("get value", () => {
    it("retrieves the oracle value stored at key", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await simulator.setValue(key, value);
      expect(await simulator.getValue(key)).toEqual(value);
    });

    it("returns a default value if the key does not exist", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      expect(await simulator.getValue(key)).toEqual({ value: 0n, timestamp: 0n });
    });

    it("can be called without the updater secret", async () => {
      const secret = randomSecret();
      const simulator = await OracleSimulator.deploy(secret);
      await simulator.setValue(key, value);
      expect(await simulator.as(undefined).getValue(key)).toEqual(value);
    });
  });

  describe("set value", () => {
    it("updates the oracle value stored at key", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      const state = await simulator.setValue(key, value);
      expect(state.values.lookup(key)).toEqual(value);
    });

    it("rejects a caller with another secret", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await expect(simulator.as(randomSecret()).setValue(key, value)).rejects.toThrow(
        ORACLE_UPDATER_ERR
      );
    });

    it("rejects a caller without a secret", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await expect(simulator.as(undefined).setValue(key, value)).rejects.toThrow(
        "No oracle updater secret"
      );
    });

    it("rejects a caller reporting the deployer's coin public key (the ownPublicKey() bypass)", async () => {
      const deployer = randomCoinPublicKey();
      const simulator = await OracleSimulator.deploy(randomSecret(), deployer);
      await expect(simulator.as(randomSecret(), deployer).setValue(key, value)).rejects.toThrow(
        ORACLE_UPDATER_ERR
      );
    });

    it("rejects a caller presenting the public commitment as the secret", async () => {
      const secret = randomSecret();
      const simulator = await OracleSimulator.deploy(secret);
      const commitment = simulator.getLedger().updater_commitment;
      await expect(simulator.as(commitment).setValue(key, value)).rejects.toThrow(
        ORACLE_UPDATER_ERR
      );
    });

    it("accepts the updater whatever coin public key it reports", async () => {
      const secret = randomSecret();
      const simulator = await OracleSimulator.deploy(secret);
      const state = await simulator.as(secret, randomCoinPublicKey()).setValue(key, value);
      expect(state.values.lookup(key)).toEqual(value);
    });
  });

  describe("timestamps only move forward", () => {
    it("skips an entry that is not newer than the stored one", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await simulator.setValue(key, { value: 100n, timestamp: 2_000n });
      let state = await simulator.setValue(key, { value: 1n, timestamp: 1_000n });
      expect(state.values.lookup(key)).toEqual({ value: 100n, timestamp: 2_000n });
      state = await simulator.setValue(key, { value: 2n, timestamp: 2_000n });
      expect(state.values.lookup(key)).toEqual({ value: 100n, timestamp: 2_000n });
      state = await simulator.setValue(key, { value: 3n, timestamp: 2_001n });
      expect(state.values.lookup(key)).toEqual({ value: 3n, timestamp: 2_001n });
    });

    it("applies the newer entries of a batch and skips the older ones", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await simulator.setValue("key-1", { value: 7n, timestamp: 5_000n });
      const stale: [string, OracleValue][] = batch.map(([k], idx) => [
        k,
        { value: BigInt(1_000 + idx), timestamp: idx === 0 ? 4_000n : 6_000n }
      ]);
      const state = await simulator.setMultipleValues(stale);
      expect(state.values.lookup("key-1")).toEqual({ value: 7n, timestamp: 5_000n });
      expect(state.values.lookup("key-2")).toEqual({ value: 1_001n, timestamp: 6_000n });
    });

    it("keeps the first of repeated entries with the same timestamp", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      const repeated = Array.from({ length: 10 }, (_, idx): [string, OracleValue] => [
        key,
        { value: BigInt(idx + 1), timestamp: 9_000n }
      ]);
      const state = await simulator.setMultipleValues(repeated);
      expect(state.values.lookup(key)).toEqual({ value: 1n, timestamp: 9_000n });
    });
  });

  describe("set multiple values", () => {
    it("performs a batch update of oracle values", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      const state = await simulator.setMultipleValues(batch);
      for (const [k, v] of batch) {
        expect(state.values.lookup(k)).toEqual(v);
      }
    });

    it("rejects a caller with another secret", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await expect(simulator.as(randomSecret()).setMultipleValues(batch)).rejects.toThrow(
        ORACLE_UPDATER_ERR
      );
    });
  });

  describe("change oracle updater", () => {
    it("hands the role to the new secret and locks out the old one", async () => {
      const oldSecret = randomSecret();
      const newSecret = randomSecret();
      const simulator = await OracleSimulator.deploy(oldSecret);

      const state = await simulator.changeOracleUpdater(updaterCommitment(newSecret));
      expect(toHex(state.updater_commitment)).toBe(toHex(updaterCommitment(newSecret)));

      await expect(simulator.as(oldSecret).setValue(key, value)).rejects.toThrow(
        ORACLE_UPDATER_ERR
      );
      const after = await simulator.as(newSecret).setValue(key, value);
      expect(after.values.lookup(key)).toEqual(value);
    });

    it("rejects a caller with another secret", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      const attacker = randomSecret();
      await expect(
        simulator.as(attacker).changeOracleUpdater(updaterCommitment(attacker))
      ).rejects.toThrow(ORACLE_UPDATER_ERR);
    });
  });

  describe("helpers", () => {
    it("derives the same commitment as the contract's pure circuit", () => {
      const secret = randomSecret();
      expect(toHex(updaterCommitment(secret))).toBe(
        toHex(pureCircuits.updater_commitment_of(secret))
      );
    });

    it("parses hex secrets and rejects anything else", () => {
      const secret = randomSecret();
      expect(toHex(parseUpdaterSecret(toHex(secret)))).toBe(toHex(secret));
      expect(toHex(parseUpdaterSecret(`0x${toHex(secret)}`))).toBe(toHex(secret));
      expect(() => parseUpdaterSecret("abcd")).toThrow();
      expect(() => createWitnesses(new Uint8Array(31))).toThrow();
    });
  });
});
