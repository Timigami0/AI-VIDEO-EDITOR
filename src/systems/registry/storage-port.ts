import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { safeResolvePath } from '../../core/security/path-guard.ts';

export type StorageBackendKind = 'local_fs' | 'google_drive';

export interface StoredObjectReceipt {
  storageBackend: StorageBackendKind;
  storageRef: string;
  sizeBytes: number;
  contentHash: string;
}

/**
 * Port implemented by local asset storage (Phase 2-5) and Google Drive storage (Phase 6).
 * Large binary media lives behind this port and NEVER inside the SQLite metadata DB.
 */
export interface AssetStoragePort {
  readonly backendKind: StorageBackendKind;
  put(relativeKey: string, data: Buffer): Promise<StoredObjectReceipt>;
  get(relativeKey: string): Promise<Buffer>;
  exists(relativeKey: string): Promise<boolean>;
  delete(relativeKey: string): Promise<void>;
}

/**
 * Local filesystem implementation of AssetStoragePort for development and tests.
 * Enforces path traversal protection via `safeResolvePath`.
 */
export class LocalAssetStore implements AssetStoragePort {
  readonly backendKind = 'local_fs' as const;
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  async put(relativeKey: string, data: Buffer): Promise<StoredObjectReceipt> {
    const targetPath = safeResolvePath(this.rootDir, relativeKey);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, data);
    const contentHash = createHash('sha256').update(data).digest('hex');
    return {
      storageBackend: this.backendKind,
      storageRef: relativeKey.replaceAll('\\', '/'),
      sizeBytes: data.byteLength,
      contentHash,
    };
  }

  async get(relativeKey: string): Promise<Buffer> {
    const targetPath = safeResolvePath(this.rootDir, relativeKey);
    return fs.readFile(targetPath);
  }

  async exists(relativeKey: string): Promise<boolean> {
    const targetPath = safeResolvePath(this.rootDir, relativeKey);
    try {
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  async delete(relativeKey: string): Promise<void> {
    const targetPath = safeResolvePath(this.rootDir, relativeKey);
    await fs.rm(targetPath, { force: true });
  }
}
