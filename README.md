# DIA Midnight oracles

This repository contains DIA oracle smart contracts for Midnight network. The following oracles are implemented:

- Key/value oracle with support for batch updates (up to 10 assets)

## Prerequisites

- [Compact compiler](https://docs.midnight.network/relnotes/compact)
- [Node.js 22.x](https://nodejs.org)
- [Docker 20.0+](https://www.docker.com)
- [docker-compose v2](https://docs.docker.com/compose)

## Installing Compact compiler

1. Download the latest version of the Compact compiler from [the compiler release page](https://docs.midnight.network/relnotes/compact) and follow the instructions to install it (in particular the instructions regarding permissions that must be set to compile the contracts).
2. Create a directory for the compiler executables, and unzip the downloaded file into that directory.
3. Add the directory to your shell's $PATH.

   For example, if you unzipped the Compact compiler in `$HOME/bin/compactc`:

```sh
export PATH=$PATH:$HOME/bin/compactc
```

## Bulding the project

This project uses NPM workspaces to manage the dependencies. First, you'll need to run:

```sh
npm install
```

Then, compile the code in the `contract` directory. Mainnet and preprod run ledger 9, which needs Compact
toolchain 0.36.0 (compact-runtime 0.21.0); older toolchains produce ledger 8 contracts that can no longer be
deployed:

```sh
compact update 0.36.0
npm run compact --workspace contract && npm run build --workspace contract
```

To run unit tests for the oracle contract:

```sh
npm test --workspace contract
```

## Deployment

We'll be using Midnight network testnet to demonstrate the process of deploying oracle contracts. First, you'll need to create a Midnight wallet. We recommend using [Lace browser extension](https://docs.midnight.network/relnotes/lace). Back up your mnemonic phrase, it'll be needed for deployment later. After creating the wallet, use [Midnight test faucet](https://midnight.network/test-faucet) to request tDUST. Then, create a `.env` file in the `oracle-cli` directory with the following content:

```properties
MIDNIGHT_SEED="<YOUR 24-WORD MNEMONIC PHRASE>"
```

After that, you will need to set up the Midnight proof server. You can use `docker-compose` (see [proof-server-testnet.yml](oracle-cli/proof-server-testnet.yml)) or you can follow the instructions in the documentation [to install and launch the proof server](https://docs.midnight.network/develop/tutorial/using/proof-server):

```sh
# In the oracle-cli directory:
docker-compose -f proof-server-testnet.yml up -d
```

Next, you can run the `oracle-cli` to deploy the oracle contract:

```
npm run start-testnet-remote
```

> You can also use the CLI to join a deployed instance of the oracle and interact with it.

## Updater authorization

Writes (`set_value`, `set_multiple_values`, `remove_value`) and the updater handover are authorized by a
32-byte updater secret. The contract stores only its commitment (`updater_commitment`, a
domain-separated `persistentHash` of the secret), and a writer proves it knows the secret through the
`updater_secret` witness, which is never disclosed.

Earlier versions compared `ownPublicKey()` with a stored coin public key. That check is not an
authorization: `ownPublicKey()` is a value the caller supplies to its own proof, not bound to the wallet
that signs the transaction, so anyone could write to those deployments. Do not use them.

- **Deploying:** the CLI uses `MIDNIGHT_UPDATER_SECRET` from `oracle-cli/.env` if set, otherwise it
  creates a random secret and writes it to `updater-secret-<network>-deploy-<time>.hex` (readable only by
  you) before deploying. Move it to your secret manager and delete the file.
- **Writing:** the feeder and the CLI need the secret as `MIDNIGHT_UPDATER_SECRET` (64 hex characters).
  Without it the CLI can join and read, but not write. On joining, the CLI says whether the secret
  matches the contract, and whether a handover is pending.
- **Handing over the updater role** takes two steps, so a mistyped commitment cannot lock the oracle:
  1. "Propose a new oracle updater" creates a new secret, writes it to a file and proposes its
     commitment. The current secret keeps working; "Cancel the pending updater handover" withdraws it.
  2. Restart the CLI with the new secret as `MIDNIGHT_UPDATER_SECRET`, join, and "Accept the updater
     handover". From then on only the new secret works, so switch the feeder to it right away.
- **Removing a key** ("Remove the value stored at <key>", `remove_value`) deletes a feed, e.g. a test
  key. Its next write then lands whatever its timestamp, which also resets a feed.

## Timestamps

`timestamp` is the time of the write in Unix milliseconds, and the contract keeps it honest:

- **Not in the future:** every write carries the writer's clock in Unix seconds (`now_s`). The
  transaction fails if that clock is more than `max_clock_ahead_s` seconds ahead of the block time, or
  if any timestamp is after it. A wrong clock therefore makes writes fail loudly; it cannot put a timestamp in the
  future that would make a feed look fresh, or block its later writes.
- **Only forward:** a write whose timestamp is not newer than the stored one for its key is skipped
  (without failing the transaction), so old values cannot be written back over newer ones.
- **The clock limit** (`max_clock_ahead_s`, 1 to 86400 seconds) is set at deployment from
  `MIDNIGHT_MAX_CLOCK_AHEAD_SECONDS` (default 300). Changing it needs both the maintenance committee and
  the updater: the circuit that changes it, `set_max_clock_ahead`, only has a verifier key while the
  committee allows it. The committee removes that key right after deployment ("Close the clock-limit
  window"). For a change, the committee inserts it ("Open the clock-limit window"), the updater runs
  "Set the writer clock limit", and the committee closes the window again. Consumers' bundled modules
  only compare circuits that have a key on chain, so opening and closing the window does not affect
  them.

## Maintenance authority

The maintenance authority can replace or remove the contract's verifier keys, so it controls the
contract. New deployments get a k-of-n committee of Schnorr keys instead of a single key: an update
needs signatures from k different members, each made on the member's own device.

- **Members** create their key on their own device and send only the public key to the coordinator.
  The signer needs Node.js 22 and `npm ci` in this repository, but no Compact compiler, contract build,
  wallet or network: `npm run maintenance-signer --workspace oracle-cli -- keygen /absolute/path/member.key`
  (`--workspace` runs it inside `oracle-cli`, so give an absolute path). Keep `member.key` offline and
  backed up.
- **Deploying:** set `MIDNIGHT_MAINTENANCE_COMMITTEE` (the public keys, comma-separated) and
  `MIDNIGHT_MAINTENANCE_THRESHOLD` (k) in `oracle-cli/.env`. The CLI refuses a threshold below 2 (0 would
  let anyone change the contract), a threshold not below the committee size (one lost key would lock
  the contract for good), and duplicate keys. It checks the committee on chain after deploying.
- **Changing the contract** ("Maintenance: prepare an update"): the CLI writes an update file for the
  contract's current counter: closing or opening the clock-limit window, a liveness check (the
  committee replaces itself, which changes nothing and proves it can sign), a new committee from
  `.env`, or retiring (removing all verifier keys, `get_value` last). Members sign it offline with
  `npm run maintenance-signer --workspace oracle-cli -- sign <update file> member.key` and send back the
  signature file; "Maintenance: submit an update" checks the signatures and submits it. Every applied
  update increments the counter, so prepare and sign one update at a time.
- **After deploying,** have the committee close the clock-limit window. That first update also proves
  the committee can sign; until it lands, don't rely on the committee.
- "Maintenance: show a contract's maintenance authority" prints the committee, threshold and counter,
  and the circuits that still have verifier keys.

Contracts deployed by earlier versions have a single maintenance key in the CLI's private state
database, `midnight-level-db` in the directory the CLI was started from, encrypted with
`MIDNIGHT_PRIVATE_STATE_PASSWORD` (required):

- **Databases from earlier CLI versions** are encrypted with the public password
  `Oracle-Private-State-Password-1!`. Re-encrypt them once: start the CLI with
  `MIDNIGHT_PRIVATE_STATE_OLD_PASSWORD=Oracle-Private-State-Password-1!` and your new
  `MIDNIGHT_PRIVATE_STATE_PASSWORD`, then remove the old one from `.env`. Treat any copy made before
  that as exposed.
- **Retiring a single-key deployment:** "Retire a single-key contract" removes the verifier keys of all
  its circuits: first the write circuits, then `get_value`. Nobody can write to it again, and contracts
  that call `get_value` on it fail instead of reading its last values. Those values stay visible in the
  chain state.
- **Freezing it:** the key could still put the verifier keys back. "Freeze a retired single-key
  contract" signs one last update with it that replaces the authority with BIP-341's "nothing up my
  sleeve" key (`50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0`), whose private key
  nobody knows. After that nothing about the contract can be changed.

## Example consumer

`contract/src/consumer.compact` is a minimal contract that reads the oracle on chain: `read_price(key)`
calls the oracle's `get_value` across contracts and stores the result in its own ledger (`last_key`,
`last_value`). The oracle address is fixed when the consumer is deployed.

```compact
contract DiaOracle { circuit get_value(key: Opaque<"string">): OracleValue; }
export ledger oracle: DiaOracle;

export circuit read_price(key: Opaque<"string">): OracleValue {
  const v = oracle.get_value(disclose(key));
  ...
}
```

1. Compile it: `npm run compact:consumer --workspace contract` (writes `contract/src/managed/consumer`).
2. In the CLI, choose "Example consumer", then "Deploy a consumer" with the oracle address.
3. Choose "Read a price through a deployed consumer" with the consumer address and a key such as
   `BTC/USD`. The CLI prints the value, the timestamp and the transaction.

The call is one transaction with two proofs, the consumer's `read_price` and the oracle's `get_value`.
The app proving it needs the oracle's generated module and its `get_value` keys from the deployed
build (`contract/src/managed/oracle`, or the published artifacts): the runtime and the prover check
them against the verifier key of `get_value` on chain.

## Important notes

- We highly recommend to use different admin accounts for every oracle smart contract you deploy.
- Key/value oracle batch update size is fixed (10 entries), because Compact language doesn't support dynamic vectors as circuit arguments at the moment of this writing.
