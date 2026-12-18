/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The example consumer (contract/src/consumer.compact): a contract that reads a price from the oracle
 * with a cross-contract call to get_value. Deploying it and calling read_price shows how integrators
 * read the oracle on chain.
 *
 * A cross-contract call needs, besides the consumer's own artifacts:
 * - the oracle's generated module, to run get_value locally (contractModuleProvider). The runtime
 *   checks it against the verifier key of get_value on chain;
 * - the oracle's keys and ZKIR, to prove get_value. The ZKConfigRegistry picks the bundle whose
 *   verifier key matches the deployed one, so both bundles are given to it.
 */
import { ContractStateValue, Oracle } from '@dia/midnight-oracle-contract';
import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { deployContract, findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { loadLedgerEra } from '@midnight-ntwrk/midnight-js-protocol';
import { ZKConfigRegistry } from '@midnight-ntwrk/midnight-js-types';
import { assertIsContractAddress } from '@midnight-ntwrk/midnight-js-utils';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Logger } from 'pino';
import { type OracleProviders } from './common-types';
import { type Config, contractConfig } from './config';

let logger: Logger;

export function setConsumerLogger(l: Logger) {
  logger = l;
}

/** compactc output of consumer.compact (npm run compact:consumer --workspace contract). */
const consumerPath = path.resolve(contractConfig.zkConfigPath, '..', 'consumer');

async function loadConsumerModule(): Promise<any> {
  const modulePath = path.join(consumerPath, 'contract', 'index.js');
  if (!fs.existsSync(path.join(consumerPath, 'keys'))) {
    throw new Error(
      `No compiled consumer with keys at ${consumerPath}: run "npm run compact:consumer --workspace contract" first`,
    );
  }
  return import(pathToFileURL(modulePath).href);
}

async function compiledConsumer() {
  const Consumer = await loadConsumerModule();
  const compiled = CompiledContract.make('OracleConsumer', Consumer.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(consumerPath),
  );
  return { Consumer, compiled };
}

/**
 * Providers for the consumer: its own ZK config for deploying and calling, a proof provider that can
 * prove both the consumer's and the oracle's circuits, and the oracle's module for `oracleAddress`.
 */
function consumerProviders(providers: OracleProviders, config: Config, oracleAddress: string): any {
  const consumerZk = new NodeZkConfigProvider<string>(consumerPath);
  const oracleZk = new NodeZkConfigProvider<string>(contractConfig.zkConfigPath);
  const registry = new ZKConfigRegistry([consumerZk, oracleZk]);
  const oracle = oracleAddress.toLowerCase();
  return {
    ...providers,
    zkConfigProvider: consumerZk,
    proofProvider: httpClientProofProvider({ url: config.proofServer, zkConfigProvider: registry }),
    contractModuleProvider: {
      resolve: (address: string) =>
        String(address).toLowerCase() === oracle ? () => Promise.resolve(Oracle) : undefined,
    },
  };
}

/** The oracle address as the consumer's constructor takes it (a contract reference). */
function oracleRef(oracleAddress: string) {
  assertIsContractAddress(oracleAddress);
  return { bytes: new Uint8Array(Buffer.from(oracleAddress, 'hex')) };
}

export async function deployConsumer(providers: OracleProviders, config: Config, oracleAddress: string) {
  const { compiled } = await compiledConsumer();
  logger.info(`Deploying the example consumer, reading the oracle at ${oracleAddress}...`);
  const deployed = await deployContract(consumerProviders(providers, config, oracleAddress), {
    compiledContract: compiled,
    args: [oracleRef(oracleAddress)],
  } as any);
  const pub = deployed.deployTxData.public as any;
  logger.info(
    `Deployed the example consumer at ${pub.contractAddress}: transaction ${pub.txId} in block ${pub.blockHeight}`,
  );
  return pub.contractAddress as string;
}

/** The oracle address stored in a deployed consumer's ledger. */
async function readConsumerLedger(providers: OracleProviders, consumerAddress: string) {
  const { Consumer } = await compiledConsumer();
  const read = await providers.publicDataProvider.queryContractState(consumerAddress);
  if (read == null) {
    throw new Error(`There is no contract at ${consumerAddress}`);
  }
  const era = await loadLedgerEra(read.contractState.era);
  const encoded = era.extractState(read.contractState.serialize());
  return Consumer.ledger(ContractStateValue.decode(encoded as Parameters<typeof ContractStateValue.decode>[0]));
}

/** Calls read_price on a deployed consumer: one transaction with the consumer's and the oracle's proofs. */
export async function readPrice(providers: OracleProviders, config: Config, consumerAddress: string, key: string) {
  assertIsContractAddress(consumerAddress);
  const before = await readConsumerLedger(providers, consumerAddress);
  const oracleAddress = Buffer.from(before.oracle.bytes).toString('hex');
  logger.info(`The consumer at ${consumerAddress} reads the oracle at ${oracleAddress}`);
  const { compiled } = await compiledConsumer();
  const consumer = await findDeployedContract(consumerProviders(providers, config, oracleAddress), {
    contractAddress: consumerAddress,
    compiledContract: compiled,
  } as any);
  logger.info(`Calling read_price("${key}"): proving the consumer's and the oracle's circuits...`);
  const finalized = await (consumer.callTx as any).read_price(key);
  const value = finalized.private.result as { value: bigint; timestamp: bigint };
  logger.info(
    `read_price("${key}") returned value ${value.value} (18 decimals) and timestamp ${value.timestamp} ` +
      `(${value.timestamp > 0n ? new Date(Number(value.timestamp)).toISOString() : 'never written'})`,
  );
  logger.info(`Transaction ${finalized.public.txId} in block ${finalized.public.blockHeight}`);
  const after = await readConsumerLedger(providers, consumerAddress);
  logger.info(
    `Consumer ledger now: last_key "${after.last_key}", last_value ${after.last_value.value} at ${after.last_value.timestamp}`,
  );
  return finalized.public;
}
