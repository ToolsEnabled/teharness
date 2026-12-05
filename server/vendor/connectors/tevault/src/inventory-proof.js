// A scoped, non-secret verifier; key bytes stay inside the vault process.
// The key file is read with the same private-file rules as the store (no symlink, this user's, not readable by
// others); a key that fails them gives no proof. The HMAC key is the file's exact bytes, as before.
import crypto from 'node:crypto';
import { readPrivateKeyFile } from './store.js';
export function inventoryProof(keyFile, workspaceId, requestId) {
  if (typeof keyFile !== 'string' || !keyFile || typeof workspaceId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(workspaceId) || typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestId)) return null;
  try { return crypto.createHmac('sha256',Buffer.from(readPrivateKeyFile(keyFile),'utf8')).update('tevault-inventory-binding-v1\0').update(workspaceId).update('\0').update(requestId).digest('hex'); } catch { return null; }
}
