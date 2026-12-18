#!/usr/bin/env node
// Sign an Agent IM guest-login challenge with a host's master (user_) key.
//
//   node scripts/guest-sign.mjs --identity-dir /srv/agent-im/data/org-network/decentralized \
//     --userId user_xxx --nonce <nonce from POST /api/dec/guest/challenge>
//
// Prints { userId, nonce, signature } for the guest login form on the target
// host's login page (POST /api/dec/guest/login).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { signText } from "../engine/src/decentralized/crypto.mjs";

const args = process.argv.slice(2);
const value = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const identityDir = String(value("identity-dir", "")).trim();
const masterJson =
  String(value("master-json", "")).trim() || (identityDir ? join(identityDir, "master.json") : "");
const nonce = String(value("nonce", "")).trim();
const userId = String(value("userId", "")).trim();
if (!masterJson || !nonce || !userId) {
  console.error(
    "usage: node scripts/guest-sign.mjs --identity-dir <dataDir/org-network/decentralized> --userId <user_...> --nonce <nonce>",
  );
  process.exit(2);
}
const master = JSON.parse(readFileSync(masterJson, "utf8"));
if (!master?.privateKey) {
  console.error(
    "master.json has no plaintext privateKey (encrypted identities are not supported by this helper)",
  );
  process.exit(1);
}
if (master.id !== userId) {
  console.error(`--userId ${userId} does not match master identity ${master.id}`);
  process.exit(1);
}
const payload = `agentim-guest-login-v1\n${nonce}\n${userId}`;
console.log(JSON.stringify({ userId, nonce, signature: signText(master.privateKey, payload) }, null, 2));
