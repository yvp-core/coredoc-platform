import { Injectable } from '@nestjs/common';
import { R2StorageService } from '../../database/r2-storage.service.js';

/** Production writes object storage under a new key per upload. */
export interface CloudAgentRunArchiveStore {
  /** Create-only: a key is never overwritten. */
  put(key: string, body: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  /** Aborting the signal stops the read. */
  getStream(key: string, signal?: AbortSignal): Promise<AsyncIterable<Uint8Array> | null>;
  delete(key: string): Promise<void>;
  /** Create-only under a key derived from the content: a repeat finds the image stored. */
  putImage(key: string, body: Buffer, contentType: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export const CLOUD_AGENT_RUN_ARCHIVE_STORE = Symbol('CLOUD_AGENT_RUN_ARCHIVE_STORE');

@Injectable()
export class ObjectStorageArchiveStore implements CloudAgentRunArchiveStore {
  constructor(private readonly storage: R2StorageService) {}

  async put(key: string, body: Buffer): Promise<void> {
    const result = await this.storage.putBufferIfAbsent(key, body, { contentType: 'application/gzip' });
    // Keys carry a fresh uuid, so an existing object means a key collision, never a retry.
    if (result === 'already_exists') throw new Error(`State archive ${key} already exists`);
  }

  get(key: string): Promise<Buffer | null> {
    return this.storage.download(key);
  }

  getStream(key: string, signal?: AbortSignal): Promise<AsyncIterable<Uint8Array> | null> {
    return this.storage.downloadStream(key, { signal });
  }

  delete(key: string): Promise<void> {
    return this.storage.delete(key);
  }

  async putImage(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.storage.putBufferIfAbsent(key, body, { contentType });
  }

  list(prefix: string): Promise<string[]> {
    return this.storage.list(prefix);
  }
}

export function stateArchiveKey(workspaceId: string, runId: string, turnId: string, nonce: string): string {
  return `${workspaceId}/agent-runs/${runId}/state/${turnId}-${nonce}.tar.gz`;
}

/** Every image a run's turns uploaded for a result's document, adopted by a document or not. */
export function documentImagePrefix(workspaceId: string, runId: string): string {
  return `${workspaceId}/agent-runs/${runId}/images/`;
}

export function documentImageKey(workspaceId: string, runId: string, sha256: string): string {
  return `${documentImagePrefix(workspaceId, runId)}${sha256}`;
}
