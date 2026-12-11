import { describe, it, expect } from "vitest";
import { type OracleValue, pureCircuits } from "../managed/oracle/contract/index.js";
import { createWitnesses, parseUpdaterSecret, toHex, updaterCommitment } from "../witnesses";
import {
  BLOCK_TIME_S,
  OracleSimulator,
  randomCoinPublicKey,
  randomSecret
} from "./oracle-simulator";

const ORACLE_UPDATER_ERR = "failed assert: Caller is not the oracle updater";
const CLOCK_ERR = "failed assert: Writer clock is ahead of the block time";
const FUTURE_ERR = "failed assert: Timestamp is after the writer clock";

// Unix milliseconds at the simulator's block time.
const T = BigInt(BLOCK_TIME_S) * 1000n;
const NOW_S = BigInt(BLOCK_TIME_S);

describe("DIA Oracle smart contract", () => {
  const key = "NIGHT/USD";
  const value: OracleValue = { value: 123n, timestamp: T };
  const batch = Array.from({ length: 10 }, (_, idx): [string, OracleValue] => [
    `key-${idx + 1}`,
    { value: BigInt(idx * 100), timestamp: T }
  ]);

  describe("constructor", () => {
    it("stores the commitment of the updater secret, not the secret, and no pending handover", async () => {
      const secret = randomSecret();
      const simulator = await OracleSimulator.deploy(secret);
      const state = simulator.getLedger();
      expect(state.values.isEmpty()).toBe(true);
      expect(toHex(state.updater_commitment)).toBe(toHex(updaterCommitment(secret)));
      expect(toHex(state.updater_commitment)).not.toBe(toHex(secret));
      expect(state.pending_updater_commitment.is_some).toBe(false);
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
      const simulator = await OracleSimulator.deploy(randomSecret());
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
      const simulator = await OracleSimulator.deploy(randomSecret());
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

  describe("timestamps cannot be in the future", () => {
    it("accepts a writer clock up to 300 s ahead of the block time", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      const state = await simulator.setValue(
        key,
        { value: 1n, timestamp: T + 300_000n },
        NOW_S + 300n
      );
      expect(state.values.lookup(key)).toEqual({ value: 1n, timestamp: T + 300_000n });
    });

    it("rejects a writer clock more than 300 s ahead of the block time", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await expect(simulator.setValue(key, value, NOW_S + 301n)).rejects.toThrow(CLOCK_ERR);
      await expect(simulator.setMultipleValues(batch, NOW_S + 3_600n)).rejects.toThrow(CLOCK_ERR);
    });

    it("rejects a timestamp after the writer clock", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await expect(
        simulator.setValue(key, { value: 1n, timestamp: T + 1_000n }, NOW_S)
      ).rejects.toThrow(FUTURE_ERR);
      const farFuture: [string, OracleValue][] = batch.map(([k], idx) => [
        k,
        { value: 1n, timestamp: idx === 9 ? T + 10n ** 12n : T }
      ]);
      await expect(simulator.setMultipleValues(farFuture, NOW_S)).rejects.toThrow(FUTURE_ERR);
      expect(simulator.getLedger().values.isEmpty()).toBe(true);
    });

    it("accepts a timestamp within the writer clock's second", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      const state = await simulator.setValue(key, { value: 1n, timestamp: T + 999n }, NOW_S);
      expect(state.values.lookup(key).timestamp).toBe(T + 999n);
    });

    it("rejects a writer clock that is not a Unix time", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await expect(simulator.setValue(key, { value: 1n, timestamp: 1n }, 10n)).rejects.toThrow(
        "Writer clock is not a Unix time"
      );
    });
  });

  describe("clock limit", () => {
    it("is set at deployment", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret(), randomCoinPublicKey(), 60n);
      expect(simulator.getLedger().max_clock_ahead_s).toBe(60n);
      await simulator.setValue(key, value, NOW_S + 60n);
      await expect(simulator.setValue(key, value, NOW_S + 61n)).rejects.toThrow(CLOCK_ERR);
    });

    it("rejects a limit outside 1 to 86400 seconds at deployment", async () => {
      await expect(
        OracleSimulator.deploy(randomSecret(), randomCoinPublicKey(), 0n)
      ).rejects.toThrow("The clock limit must be 1 to 86400 seconds");
      await expect(
        OracleSimulator.deploy(randomSecret(), randomCoinPublicKey(), 86_401n)
      ).rejects.toThrow("The clock limit must be 1 to 86400 seconds");
    });

    it("is changed by the updater with set_max_clock_ahead", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await expect(simulator.setValue(key, value, NOW_S + 600n)).rejects.toThrow(CLOCK_ERR);
      const state = await simulator.setMaxClockAhead(900n);
      expect(state.max_clock_ahead_s).toBe(900n);
      const after = await simulator.setValue(
        key,
        { value: 1n, timestamp: T + 600_000n },
        NOW_S + 600n
      );
      expect(after.values.lookup(key).value).toBe(1n);
    });

    it("cannot be changed by anyone else, or out of range", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await expect(simulator.setMaxClockAhead(0n)).rejects.toThrow(
        "The clock limit must be 1 to 86400 seconds"
      );
      await expect(simulator.as(randomSecret()).setMaxClockAhead(900n)).rejects.toThrow(
        ORACLE_UPDATER_ERR
      );
    });
  });

  describe("timestamps only move forward", () => {
    it("skips an entry that is not newer than the stored one", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await simulator.setValue(key, { value: 100n, timestamp: T - 1_000n });
      let state = await simulator.setValue(key, { value: 1n, timestamp: T - 2_000n });
      expect(state.values.lookup(key)).toEqual({ value: 100n, timestamp: T - 1_000n });
      state = await simulator.setValue(key, { value: 2n, timestamp: T - 1_000n });
      expect(state.values.lookup(key)).toEqual({ value: 100n, timestamp: T - 1_000n });
      state = await simulator.setValue(key, { value: 3n, timestamp: T });
      expect(state.values.lookup(key)).toEqual({ value: 3n, timestamp: T });
    });

    it("applies the newer entries of a batch and skips the older ones", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await simulator.setValue("key-1", { value: 7n, timestamp: T - 1_000n });
      const mixed: [string, OracleValue][] = batch.map(([k], idx) => [
        k,
        { value: BigInt(1_000 + idx), timestamp: idx === 0 ? T - 2_000n : T }
      ]);
      const state = await simulator.setMultipleValues(mixed);
      expect(state.values.lookup("key-1")).toEqual({ value: 7n, timestamp: T - 1_000n });
      expect(state.values.lookup("key-2")).toEqual({ value: 1_001n, timestamp: T });
    });

    it("keeps the first of repeated entries with the same timestamp", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      const repeated = Array.from({ length: 10 }, (_, idx): [string, OracleValue] => [
        key,
        { value: BigInt(idx + 1), timestamp: T }
      ]);
      const state = await simulator.setMultipleValues(repeated);
      expect(state.values.lookup(key)).toEqual({ value: 1n, timestamp: T });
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

  describe("remove value", () => {
    it("deletes a key, after which get_value returns the default", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await simulator.setValue("TEST/USD", value);
      const state = await simulator.removeValue("TEST/USD");
      expect(state.values.member("TEST/USD")).toBe(false);
      expect(await simulator.getValue("TEST/USD")).toEqual({ value: 0n, timestamp: 0n });
    });

    it("lets the next write land whatever its timestamp, to reset a feed", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await simulator.setValue(key, { value: 9n, timestamp: T });
      await simulator.removeValue(key);
      const state = await simulator.setValue(key, { value: 5n, timestamp: T - 60_000n });
      expect(state.values.lookup(key)).toEqual({ value: 5n, timestamp: T - 60_000n });
    });

    it("does nothing for a missing key", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      const state = await simulator.removeValue("NOPE/USD");
      expect(state.values.isEmpty()).toBe(true);
    });

    it("rejects a caller with another secret", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      await simulator.setValue(key, value);
      await expect(simulator.as(randomSecret()).removeValue(key)).rejects.toThrow(
        ORACLE_UPDATER_ERR
      );
    });
  });

  describe("updater handover", () => {
    it("hands the role over only once the new updater accepts", async () => {
      const oldSecret = randomSecret();
      const newSecret = randomSecret();
      const simulator = await OracleSimulator.deploy(oldSecret);

      let state = await simulator.proposeOracleUpdater(updaterCommitment(newSecret));
      expect(state.pending_updater_commitment.is_some).toBe(true);
      expect(toHex(state.updater_commitment)).toBe(toHex(updaterCommitment(oldSecret)));
      // The current updater keeps writing until the handover is accepted.
      await simulator.setValue(key, value);

      state = await simulator.as(newSecret).acceptOracleUpdater();
      expect(toHex(state.updater_commitment)).toBe(toHex(updaterCommitment(newSecret)));
      expect(state.pending_updater_commitment.is_some).toBe(false);

      await expect(simulator.as(oldSecret).setValue(key, value)).rejects.toThrow(
        ORACLE_UPDATER_ERR
      );
      const after = await simulator.as(newSecret).setValue(key, { value: 2n, timestamp: T + 1n });
      expect(after.values.lookup(key)).toEqual({ value: 2n, timestamp: T + 1n });
    });

    it("keeps the current updater after a mistyped proposal, which can be replaced or cancelled", async () => {
      const secret = randomSecret();
      const simulator = await OracleSimulator.deploy(secret);
      await simulator.proposeOracleUpdater(new Uint8Array(32).fill(7));
      await expect(simulator.as(randomSecret()).acceptOracleUpdater()).rejects.toThrow(
        "failed assert: Caller is not the proposed oracle updater"
      );
      await expect(simulator.as(secret).acceptOracleUpdater()).rejects.toThrow(
        "failed assert: Caller is not the proposed oracle updater"
      );
      let state = await simulator.as(secret).cancelOracleUpdaterHandover();
      expect(state.pending_updater_commitment.is_some).toBe(false);
      state = await simulator.setValue(key, value);
      expect(state.values.lookup(key)).toEqual(value);
    });

    it("rejects accepting when no handover is pending", async () => {
      const secret = randomSecret();
      const simulator = await OracleSimulator.deploy(secret);
      await expect(simulator.acceptOracleUpdater()).rejects.toThrow(
        "failed assert: No updater handover is pending"
      );
    });

    it("lets only the current updater propose or cancel", async () => {
      const simulator = await OracleSimulator.deploy(randomSecret());
      const attacker = randomSecret();
      await expect(
        simulator.as(attacker).proposeOracleUpdater(updaterCommitment(attacker))
      ).rejects.toThrow(ORACLE_UPDATER_ERR);
      await expect(simulator.as(attacker).cancelOracleUpdaterHandover()).rejects.toThrow(
        ORACLE_UPDATER_ERR
      );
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
