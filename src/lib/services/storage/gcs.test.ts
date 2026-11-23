import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

import { ServiceConfigurationError } from "../service-config.ts";
import { resolveStorageDriver, supportsDirectUploads } from "./driver.ts";
import { createGcsStorageService, type GcsBucket } from "./gcs.ts";
import { StorageObjectNotFoundError } from "./types.ts";

type StoredObject = {
  body: Uint8Array;
  contentType: string;
  generation: number;
};

// The SDK reports HTTP failures as an ApiError carrying the status as `code`.
function apiError(code: number, message: string) {
  return Object.assign(new Error(message), { code });
}

// An in-memory stand-in for a bucket that records how it was called and,
// like Cloud Storage, keeps a generation number per object.
function createFakeBucket() {
  const objects = new Map<string, StoredObject>();
  const calls: Array<{ args: unknown[]; method: string }> = [];
  let nextGeneration = 1;

  function find(name: string, generation?: number | string) {
    const object = objects.get(name);

    if (
      !object ||
      (generation !== undefined && Number(generation) !== object.generation)
    ) {
      throw apiError(404, `No such object: test-bucket/${name}`);
    }

    return object;
  }

  const bucket = {
    file(name: string, options?: { generation?: number | string }) {
      const generation = options?.generation;

      return {
        createReadStream() {
          calls.push({ args: [name, generation], method: "createReadStream" });

          return Readable.from([Buffer.from(find(name, generation).body)]);
        },
        async delete(deleteOptions: { ignoreNotFound?: boolean }) {
          calls.push({ args: [name, deleteOptions], method: "delete" });

          if (!objects.delete(name) && !deleteOptions.ignoreNotFound) {
            throw apiError(404, "No such object");
          }

          return [{}];
        },
        async download() {
          calls.push({ args: [name, generation], method: "download" });

          return [Buffer.from(find(name, generation).body)];
        },
        async getMetadata() {
          calls.push({ args: [name], method: "getMetadata" });

          const object = find(name);

          return [
            {
              contentType: object.contentType,
              etag: `etag-${String(object.generation)}`,
              generation: String(object.generation),
              size: String(object.body.byteLength),
            },
          ];
        },
        async save(
          body: Buffer,
          saveOptions: {
            contentType: string;
            preconditionOpts?: { ifGenerationMatch?: number };
          },
        ) {
          calls.push({ args: [name, body, saveOptions], method: "save" });

          // As Cloud Storage does: generation 0 matches only a missing object.
          if (
            saveOptions.preconditionOpts?.ifGenerationMatch === 0 &&
            objects.has(name)
          ) {
            throw apiError(
              412,
              "At least one of the pre-conditions you specified did not hold.",
            );
          }

          objects.set(name, {
            body: new Uint8Array(body),
            contentType: saveOptions.contentType,
            generation: nextGeneration++,
          });
        },
      };
    },
    name: "test-bucket",
  };

  return { bucket: bucket as unknown as GcsBucket, calls, objects };
}

const KEY = "users/u1/envelopes/e1/original.pdf";

test("objects are written in one request and replace what was there", async () => {
  const { bucket, calls, objects } = createFakeBucket();
  const storage = createGcsStorageService({ bucket });
  // A view into a larger buffer: only the viewed bytes may be stored.
  const body = new Uint8Array([9, 9, 1, 2, 3, 9]).subarray(2, 5);

  const reference = await storage.putObject({
    body,
    contentType: "application/pdf",
    key: `/${KEY}`,
  });

  assert.deepEqual(reference, { bucketName: "test-bucket", key: KEY });

  const [save] = calls;

  assert.equal(save?.method, "save");
  assert.equal(save?.args[0], KEY);
  assert.deepEqual([...(save?.args[1] as Buffer)], [1, 2, 3]);
  assert.deepEqual(save?.args[2], {
    contentType: "application/pdf",
    preconditionOpts: undefined,
    resumable: false,
  });

  await storage.putObject({
    body: new Uint8Array([4, 5]),
    contentType: "application/pdf",
    key: KEY,
  });

  assert.deepEqual([...(objects.get(KEY)?.body ?? [])], [4, 5]);
});

test("an object that is to be kept is not written over", async () => {
  const { bucket, calls, objects } = createFakeBucket();
  const storage = createGcsStorageService({ bucket });

  await storage.putObject({
    body: new Uint8Array([1, 2, 3]),
    contentType: "image/jpeg",
    keepExisting: true,
    key: KEY,
  });

  // The first write carries the precondition too: it is the bucket that
  // decides, so of two writers at once only one can be kept.
  assert.deepEqual(calls[0]?.args[2], {
    contentType: "image/jpeg",
    preconditionOpts: { ifGenerationMatch: 0 },
    resumable: false,
  });

  const reference = await storage.putObject({
    body: new Uint8Array([4, 5, 6]),
    contentType: "image/jpeg",
    keepExisting: true,
    key: KEY,
  });

  assert.equal(reference.key, KEY);
  assert.deepEqual([...(objects.get(KEY)?.body ?? [])], [1, 2, 3]);
});

test("of writers that arrive together, exactly one is kept", async () => {
  const { bucket, objects } = createFakeBucket();
  const storage = createGcsStorageService({ bucket });

  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      storage.putObject({
        body: new Uint8Array(16).fill(index + 1),
        contentType: "image/jpeg",
        keepExisting: true,
        key: KEY,
      }),
    ),
  );

  const kept = objects.get(KEY);

  assert.equal(kept?.generation, 1);
  assert.ok(kept?.body.every((byte) => byte === kept.body[0]));
});

test("a write that fails for another reason is still a failure", async () => {
  const { bucket } = createFakeBucket();
  const failing = {
    file: (name: string) => ({
      ...bucket.file(name),
      save: async () => {
        throw apiError(403, "The billing account is disabled.");
      },
    }),
    name: bucket.name,
  } as unknown as GcsBucket;
  const storage = createGcsStorageService({ bucket: failing });

  await assert.rejects(
    storage.putObject({
      body: new Uint8Array([1, 2, 3]),
      contentType: "image/jpeg",
      keepExisting: true,
      key: KEY,
    }),
    /billing/,
  );
});

test("objects are read back whole or as a stream, from the generation described", async () => {
  const { bucket, calls } = createFakeBucket();
  const storage = createGcsStorageService({ bucket });

  await storage.putObject({
    body: new Uint8Array([1, 2, 3, 4]),
    contentType: "application/pdf",
    key: KEY,
  });

  const object = await storage.getObject(KEY);

  assert.deepEqual([...object.body], [1, 2, 3, 4]);
  assert.equal(object.contentLength, 4);
  assert.equal(object.contentType, "application/pdf");
  assert.equal(object.bucketName, "test-bucket");

  const streamed = await storage.getObjectStream(KEY);

  assert.equal(streamed.contentLength, 4);
  assert.equal(streamed.contentType, "application/pdf");
  assert.deepEqual(
    [...new Uint8Array(await new Response(streamed.stream).arrayBuffer())],
    [1, 2, 3, 4],
  );

  for (const call of calls.filter(({ method }) =>
    ["createReadStream", "download"].includes(method),
  )) {
    assert.deepEqual(call.args, [KEY, "1"]);
  }
});

test("a missing object is reported the way the rest of the app expects", async () => {
  const { bucket } = createFakeBucket();
  const storage = createGcsStorageService({ bucket });

  await assert.rejects(storage.getObject(KEY), StorageObjectNotFoundError);
  await assert.rejects(
    storage.getObjectStream(KEY),
    StorageObjectNotFoundError,
  );
  assert.deepEqual(await storage.headObject(KEY), {
    bucketName: "test-bucket",
    exists: false,
    key: KEY,
  });
  // Deleting what is not there is not an error.
  await storage.deleteObject(KEY);
});

test("head and delete work on stored objects", async () => {
  const { bucket, objects } = createFakeBucket();
  const storage = createGcsStorageService({ bucket });

  await storage.putObject({
    body: new Uint8Array(7),
    contentType: "image/png",
    key: KEY,
  });

  const head = await storage.headObject(KEY);

  assert.equal(head.exists, true);
  assert.equal(head.contentLength, 7);
  assert.equal(head.contentType, "image/png");

  await storage.deleteObject(KEY);

  assert.equal(objects.size, 0);
});

test("keys that could escape their folder are refused", async () => {
  const { bucket } = createFakeBucket();
  const storage = createGcsStorageService({ bucket });

  await assert.rejects(storage.getObject("users/../secrets.pdf"));
  await assert.rejects(storage.deleteObject(""));
});

test("without a bucket the driver says what is missing", () => {
  assert.throws(
    () => createGcsStorageService({ env: {} }),
    ServiceConfigurationError,
  );
});

test("Cloud Storage is used only when asked for, and uploads go through the app", () => {
  const env = { GCS_BUCKET: "documents", STORAGE_DRIVER: "gcs" };

  assert.equal(resolveStorageDriver(env), "gcs");
  assert.equal(resolveStorageDriver({ STORAGE_DRIVER: " GCS " }), "gcs");
  assert.equal(resolveStorageDriver({ GCS_BUCKET: "documents" }), "local");
  assert.equal(supportsDirectUploads(env), false);
});
