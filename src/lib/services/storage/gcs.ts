import { Readable } from "node:stream";

import { type File, Storage } from "@google-cloud/storage";

import { type EnvSource, readEnv } from "../../utils/env.ts";
import { ServiceConfigurationError } from "../service-config.ts";
import {
  normalizeStorageKey,
  type StorageObjectHead,
  StorageObjectNotFoundError,
  type StorageService,
} from "./types.ts";

// Google Cloud Storage, in a bucket that should not be public: every read
// goes through the app, which checks who is asking first.
//
// The client finds its own credentials (Application Default Credentials):
// the service account of the Cloud Run service or VM it runs on, or
// GOOGLE_APPLICATION_CREDENTIALS elsewhere.

type GcsFile = Pick<
  File,
  "createReadStream" | "delete" | "download" | "getMetadata" | "save"
>;

/** The part of the Storage SDK this driver uses. Replaced by a fake in tests. */
export type GcsBucket = {
  file(name: string, options?: { generation?: number | string }): GcsFile;
  name: string;
};

type CreateGcsStorageServiceOptions = {
  bucket?: GcsBucket;
  env?: EnvSource;
};

let sharedClient: Storage | null = null;

function openBucket(bucketName: string): GcsBucket {
  sharedClient ??= new Storage();

  return sharedClient.bucket(bucketName);
}

function hasStatus(error: unknown, status: number): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === status
  );
}

export function createGcsStorageService({
  bucket,
  env = process.env,
}: CreateGcsStorageServiceOptions = {}): StorageService {
  if (!bucket) {
    const bucketName = readEnv(env, "GCS_BUCKET");

    if (!bucketName) {
      throw new ServiceConfigurationError("storage", ["GCS_BUCKET"]);
    }

    bucket = openBucket(bucketName);
  }

  const store = bucket;

  // Reads are pinned to the generation the metadata came from, so the body
  // always matches the size and type reported with it, even when the key is
  // written again in between.
  async function readMetadata(key: string) {
    const normalizedKey = normalizeStorageKey(key);

    try {
      const [metadata] = await store.file(normalizedKey).getMetadata();

      return { metadata, normalizedKey };
    } catch (error) {
      if (hasStatus(error, 404)) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      throw error;
    }
  }

  async function headObject(key: string): Promise<StorageObjectHead> {
    try {
      const { metadata, normalizedKey } = await readMetadata(key);

      return {
        bucketName: store.name,
        contentLength: Number(metadata.size),
        contentType: metadata.contentType,
        etag: metadata.etag,
        exists: true,
        key: normalizedKey,
      };
    } catch (error) {
      if (error instanceof StorageObjectNotFoundError) {
        return {
          bucketName: store.name,
          exists: false,
          key: normalizeStorageKey(key),
        };
      }

      throw error;
    }
  }

  return {
    async deleteObject(key) {
      await store.file(normalizeStorageKey(key)).delete({
        ignoreNotFound: true,
      });
    },
    async getObject(key) {
      const { metadata, normalizedKey } = await readMetadata(key);

      try {
        const [contents] = await store
          .file(normalizedKey, { generation: metadata.generation })
          .download();
        const body = new Uint8Array(
          contents.buffer,
          contents.byteOffset,
          contents.byteLength,
        );

        return {
          body,
          bucketName: store.name,
          contentLength: body.byteLength,
          contentType: metadata.contentType,
          etag: metadata.etag,
          key: normalizedKey,
        };
      } catch (error) {
        if (hasStatus(error, 404)) {
          throw new StorageObjectNotFoundError(normalizedKey);
        }

        throw error;
      }
    },
    async getObjectStream(key) {
      const { metadata, normalizedKey } = await readMetadata(key);
      const stream = store
        .file(normalizedKey, { generation: metadata.generation })
        .createReadStream();

      return {
        bucketName: store.name,
        contentLength: Number(metadata.size),
        contentType: metadata.contentType,
        key: normalizedKey,
        stream: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
      };
    },
    headObject,
    async putObject(input) {
      const normalizedKey = normalizeStorageKey(input.key);

      try {
        await store
          .file(normalizedKey)
          .save(
            Buffer.from(
              input.body.buffer,
              input.body.byteOffset,
              input.body.byteLength,
            ),
            {
              contentType: input.contentType,
              // Generation 0 means "no object yet": the bucket itself refuses
              // the write when one is there, so of two writers that arrive
              // together exactly one is kept.
              preconditionOpts: input.keepExisting
                ? { ifGenerationMatch: 0 }
                : undefined,
              resumable: false,
            },
          );
      } catch (error) {
        if (!input.keepExisting || !hasStatus(error, 412)) {
          throw error;
        }
      }

      return {
        bucketName: store.name,
        key: normalizedKey,
      };
    },
  };
}
