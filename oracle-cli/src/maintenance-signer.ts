/* global console */
/**
 * Offline tool for maintenance committee members. Needs no wallet and no network.
 *
 *   npm run maintenance-signer -- keygen <key file>
 *     Creates a signing key, writes it to <key file> (readable only by you) and prints the public
 *     key to send to the coordinator. Keep the key file offline; never share it.
 *
 *   npm run maintenance-signer -- sign <update file> <key file>
 *     Shows what the update does, signs it and writes <update file>.<key>.sig.json, which you send
 *     back to the coordinator.
 */
import * as ledger from '@midnightntwrk/ledger-v9';
import * as fs from 'node:fs';
import { readUpdateFile, signUpdate } from './maintenance-core';

function usage(): never {
  console.error('usage: maintenance-signer keygen <key file> | sign <update file> <key file>');
  process.exit(2);
}

const [command, ...args] = process.argv.slice(2);

if (command === 'keygen') {
  const [keyFile] = args;
  if (!keyFile) usage();
  const sk = ledger.sampleSigningKey();
  fs.writeFileSync(keyFile, `${sk.value}\n`, { mode: 0o600, flag: 'wx' });
  console.log(`Wrote your signing key to ${keyFile}. Keep it offline and back it up; never share it.`);
  console.log(`Your public key (send this to the coordinator):\n${ledger.signatureVerifyingKey(sk).value}`);
} else if (command === 'sign') {
  const [updateFile, keyFile] = args;
  if (!updateFile || !keyFile) usage();
  const update = readUpdateFile(updateFile);
  console.log(`Contract:  ${update.contract} (${update.networkId})`);
  console.log(`Counter:   ${update.counter}`);
  console.log(`Authority: ${update.authority.threshold}-of-${update.authority.committee.length}`);
  console.log(`Update:    ${update.description}`);
  for (const u of update.updates) {
    console.log(
      u.type === 'replace-authority'
        ? `  - new authority ${u.threshold}-of-${u.committee.length}: ${u.committee.join(', ')}`
        : u.type === 'remove-verifier-key'
          ? `  - remove the verifier key of ${u.circuit}`
          : `  - insert a verifier key for ${u.circuit} (${u.verifierKey.length / 2} bytes)`,
    );
  }
  const signature = signUpdate(update, fs.readFileSync(keyFile, 'utf8'));
  const out = `${updateFile}.${signature.verifyingKey.slice(0, 16)}.sig.json`;
  fs.writeFileSync(out, `${JSON.stringify(signature, null, 2)}\n`, { flag: 'wx' });
  console.log(`Signed as ${signature.verifyingKey}. Send ${out} to the coordinator.`);
} else {
  usage();
}
