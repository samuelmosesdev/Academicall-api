/** Future private encrypted-blob backend contract. Not enabled or migrated yet. */
export interface EncryptedVaultBlob {
  data: Uint8Array;
  iv: Uint8Array;
  authTag: Uint8Array;
}
export interface VaultBlobStore {
  /** Stable opaque key, scoped to owner/file; never a public URL. */
  put(key: string, blob: EncryptedVaultBlob): Promise<void>;
  get(key: string): Promise<EncryptedVaultBlob>;
  delete(key: string): Promise<void>;
}
// Current persistence remains the VaultFile inline Postgres byte columns.
// An R2 adapter needs a private bucket, additive object-key schema and a separate
// verified migration/rollback plan. It must never store plaintext or change AAD.
