import { createReadStream } from 'node:fs';
import { mkdir, rm, writeFile, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import type { Config } from '../config.js';

export interface FileStorage {
  readonly driver: string;
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Readable>;
  delete(key: string): Promise<void>;
}

export class LocalDiskStorage implements FileStorage {
  readonly driver = 'local';
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }
  private pathFor(key: string): string {
    const p = resolve(join(this.root, key));
    if (!p.startsWith(this.root + sep)) throw new Error('Invalid storage key');
    return p;
  }
  async put(key: string, data: Buffer): Promise<void> {
    const p = this.pathFor(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, data);
  }
  async get(key: string): Promise<Readable> {
    const p = this.pathFor(key);
    await stat(p);
    return createReadStream(p);
  }
  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }
}

/** Azure Blob driver. Uses a connection string, or the account URL + managed identity (DefaultAzureCredential). */
export class AzureBlobStorage implements FileStorage {
  readonly driver = 'azure';
  private containerPromise: Promise<import('@azure/storage-blob').ContainerClient>;
  constructor(opts: { connectionString?: string; accountUrl?: string; container: string }) {
    this.containerPromise = (async () => {
      const { BlobServiceClient } = await import('@azure/storage-blob');
      let service: import('@azure/storage-blob').BlobServiceClient;
      if (opts.connectionString) service = BlobServiceClient.fromConnectionString(opts.connectionString);
      else if (opts.accountUrl) {
        const { DefaultAzureCredential } = await import('@azure/identity');
        service = new BlobServiceClient(opts.accountUrl, new DefaultAzureCredential());
      } else throw new Error('Azure storage requires AZURE_STORAGE_CONNECTION_STRING or AZURE_STORAGE_ACCOUNT_URL');
      const container = service.getContainerClient(opts.container);
      await container.createIfNotExists();
      return container;
    })();
    this.containerPromise.catch(() => undefined);
  }
  async put(key: string, data: Buffer, contentType: string): Promise<void> {
    const c = await this.containerPromise;
    await c.getBlockBlobClient(key).uploadData(data, { blobHTTPHeaders: { blobContentType: contentType } });
  }
  async get(key: string): Promise<Readable> {
    const c = await this.containerPromise;
    const res = await c.getBlockBlobClient(key).download();
    if (!res.readableStreamBody) throw new Error('Empty blob body');
    return Readable.from(res.readableStreamBody as AsyncIterable<Buffer>);
  }
  async delete(key: string): Promise<void> {
    const c = await this.containerPromise;
    await c.getBlockBlobClient(key).deleteIfExists();
  }
}

export function createStorage(cfg: Config['storage']): FileStorage {
  if (cfg.driver === 'azure') {
    return new AzureBlobStorage({ connectionString: cfg.azureConnectionString, accountUrl: cfg.azureAccountUrl, container: cfg.container });
  }
  return new LocalDiskStorage(cfg.localDir);
}
