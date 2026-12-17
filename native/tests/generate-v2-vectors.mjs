import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { deriveRoomKeys } from '../../src/room.js';

// Public, deterministic test inputs only. Never reuse these values in a real room.
const room = 'cpp-interop-test';
const passphrase = 'test-only-not-a-secret';
const id = '01020304';
const from = '11'.repeat(32);
const ts = 1735689600000;
const plaintext = 'WhaleLink v2 C++ interoperability vector';
const nonce = Buffer.from('000102030405060708090a0b', 'hex');
const keys = deriveRoomKeys(room, passphrase);
const aad = Buffer.from(`whalelink/2\0chat\0${id}\0${from}\0${ts}`, 'utf8');
const cipher = crypto.createCipheriv('aes-256-gcm', keys.chatKey, nonce);
cipher.setAAD(aad);
const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
const tag = cipher.getAuthTag();

const actual = {
  note: 'TEST FIXTURE ONLY; not a real room secret',
  input: { room, passphrase, id, from, ts, plaintext, nonceHex: nonce.toString('hex') },
  output: {
    topicHex: keys.topic.toString('hex'),
    authKeyHex: keys.authKey.toString('hex'),
    chatKeyHex: keys.chatKey.toString('hex'),
    aadHex: aad.toString('hex'),
    ciphertextHex: ciphertext.toString('hex'),
    tagHex: tag.toString('hex'),
  },
};
const expected = JSON.parse(await readFile(new URL('./v2-vectors.json', import.meta.url), 'utf8'));
assert.deepEqual(actual, expected);
console.log('PASS: Node.js v2 crypto matches checked-in test vector');
console.log(JSON.stringify(actual, null, 2));
