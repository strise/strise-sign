import type { Duplex } from "node:stream";

import { Pool, type PoolClient, type PoolConfig } from "pg";

import {
  type CloudSqlSettings,
  openCloudSqlConnector,
  readDatabaseIdentity,
} from "../../../db/cloud-sql.mjs";

export type Connector = { close: () => void; stream: () => Duplex };
type ConnectCallback = (
  error: Error | undefined,
  client: PoolClient | undefined,
  done: (release?: unknown) => void,
) => void;

/**
 * A pool whose connections go through the Cloud SQL connector. The
 * connector needs a moment to fetch the instance's certificates before the
 * first connection, and getDb() hands out a pool at once, so the pool waits
 * for it on each connect. An attempt that fails is tried again on the next
 * connect instead of breaking the pool for good.
 */
class CloudSqlPool extends Pool {
  readonly #state: { connector: Connector | null };
  readonly #open: () => Promise<Connector>;
  #opening: Promise<Connector> | null = null;

  constructor(config: PoolConfig, open: () => Promise<Connector>) {
    const state: { connector: Connector | null } = { connector: null };

    super({
      ...config,
      ssl: false,
      // Called by pg for each new connection, once #ready has resolved.
      stream: () => {
        if (!state.connector) {
          throw new Error("The Cloud SQL connector is not ready.");
        }

        return state.connector.stream();
      },
    });
    this.#state = state;
    this.#open = open;
  }

  #ready(): Promise<Connector> {
    this.#opening ??= this.#open().then(
      (connector) => (this.#state.connector = connector),
      (error: unknown) => {
        this.#opening = null;
        throw error;
      },
    );

    return this.#opening;
  }

  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    if (!callback) {
      return this.#ready().then(() => super.connect());
    }

    this.#ready().then(
      () => super.connect(callback),
      (error: unknown) =>
        callback(
          error instanceof Error ? error : new Error(String(error)),
          undefined,
          () => undefined,
        ),
    );
  }

  override end(): Promise<void>;
  override end(callback: () => void): void;
  override end(callback?: () => void): Promise<void> | void {
    const ended = super.end().finally(() => this.#state.connector?.close());

    if (!callback) {
      return ended;
    }

    ended.then(callback, callback);
  }
}

export function createCloudSqlPool(
  settings: CloudSqlSettings,
  connectionString: string,
  config: Omit<PoolConfig, "connectionString">,
  /** Replaced in tests, where there is no Cloud SQL instance. */
  open: () => Promise<Connector> = () => openCloudSqlConnector(settings),
): Pool {
  return new CloudSqlPool(
    { ...config, ...readDatabaseIdentity(connectionString) },
    open,
  );
}
