// A scoped, non-secret verifier; key bytes stay inside the vault process.
import fs from 'node:fs';
import crypto from 'node:crypto';
export function inventoryProof(keyFile, workspaceId, requestId) {
  if (typeof keyFile !== 'string' || !keyFile || typeof workspaceId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(workspaceId) || typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestId)) return null;
  try { return crypto.createHmac('sha256',fs.readFileSync(keyFile)).update('tevault-inventory-binding-v1\0').update(workspaceId).update('\0').update(requestId).digest('hex'); } catch { return null; }
}
