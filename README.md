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
npm run test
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

Writes (`set_value`, `set_multiple_values`, `change_oracle_updater`) are authorized by a 32-byte updater
secret. The contract stores only its commitment (`updater_commitment`, a domain-separated
`persistentHash` of the secret), and a writer proves it knows the secret through the `updater_secret`
witness, which is never disclosed.

Earlier versions compared `ownPublicKey()` with a stored coin public key. That check is not an
authorization: `ownPublicKey()` is a value the caller supplies to its own proof, not bound to the wallet
that signs the transaction, so anyone could write to those deployments. Do not use them.

- **Deploying:** the CLI uses `MIDNIGHT_UPDATER_SECRET` from `oracle-cli/.env` if set, otherwise it
  creates a random secret and writes it to `updater-secret-<network>-deploy-<time>.hex` (readable only by
  you) before deploying. Move it to your secret manager and delete the file.
- **Writing:** the feeder and the CLI need the secret as `MIDNIGHT_UPDATER_SECRET` (64 hex characters).
  Without it the CLI can join and read, but not write. On joining, the CLI says whether the secret
  matches the contract.
- **Rotating:** "Change the oracle updater" in the CLI creates a new secret, writes it to a file and
  hands the role to it. The old secret stops working at once, so update the feeder right after.
- **Maintenance authority:** deploying also creates the contract's maintenance authority key, which can
  replace or remove verifier keys, so whoever holds it controls the contract. The CLI keeps it in its
  private state database, `midnight-level-db` in the directory the CLI was started from, encrypted with
  `MIDNIGHT_PRIVATE_STATE_PASSWORD` (required). Keep the database and its backups offline, and the
  password in your secret manager.
- **Databases from earlier CLI versions** are encrypted with the public password
  `Oracle-Private-State-Password-1!`. Re-encrypt them once: start the CLI with
  `MIDNIGHT_PRIVATE_STATE_OLD_PASSWORD=Oracle-Private-State-Password-1!` and your new
  `MIDNIGHT_PRIVATE_STATE_PASSWORD`, then remove the old one from `.env`. Treat any copy made before
  that as exposed.
- **Retiring a deployment:** "Retire an oracle contract" removes the verifier keys of all its circuits
  with the maintenance authority: first the write circuits, then `get_value`. Nobody can write to it
  again, and contracts that call `get_value` on it fail instead of reading its last values. Those
  values stay visible in the chain state.

## Important notes

- Timestamps only move forward: a write whose timestamp is not newer than the stored one for its key is
  skipped (without failing the transaction), so old values cannot be written back over newer ones. A
  timestamp in the future therefore blocks further updates of that key until that time; writers must
  use a correct clock.

- We highly recommend to use different admin accounts for every oracle smart contract you deploy.
- Key/value oracle batch update size is fixed (10 entries), because Compact language doesn't support dynamic vectors as circuit arguments at the moment of this writing.
