// Connects to a Google Cloud SQL instance through the Cloud SQL Node.js
// Connector, signing in as the IAM principal the app runs as instead of
// with a password. Plain JavaScript so that both the app and db/migrate.mjs
// (which runs before anything is compiled) share one implementation.
//
// It is used only when CLOUD_SQL_INSTANCE is set. DATABASE_URL still names
// the user and the database, so every check that a database is configured
// works as before; its host, port, password and sslmode are not used,
// because the connector opens its own TLS connection to the instance.
//
//   CLOUD_SQL_INSTANCE=project:region:instance
//   CLOUD_SQL_IP_TYPE=PRIVATE (default), PUBLIC or PSC
//   DATABASE_URL=postgres://<url-encoded IAM user>@localhost/<database>

import { normalizeDatabaseUrl } from "./database-url.mjs";

const IP_TYPES = ["PRIVATE", "PUBLIC", "PSC"];

/**
 * @typedef {{ instanceConnectionName: string, ipType: string }} CloudSqlSettings
 */

/**
 * @param {Readonly<Record<string, string | undefined>>} [env]
 * @returns {CloudSqlSettings | null}
 */
export function readCloudSqlSettings(env = process.env) {
  const instanceConnectionName = env.CLOUD_SQL_INSTANCE?.trim();

  if (!instanceConnectionName) {
    return null;
  }

  const ipType = env.CLOUD_SQL_IP_TYPE?.trim().toUpperCase() || "PRIVATE";

  if (!IP_TYPES.includes(ipType)) {
    throw new Error(
      `Unknown CLOUD_SQL_IP_TYPE "${ipType}". Use ${IP_TYPES.join(", ")}, or leave it unset for PRIVATE.`,
    );
  }

  return { instanceConnectionName, ipType };
}

/**
 * The user and database a connection string names. An IAM user contains an
 * "@", which has to be written as %40 in the URL.
 *
 * @param {string} connectionString
 * @returns {{ database: string, user: string }}
 */
export function readDatabaseIdentity(connectionString) {
  /** @type {URL} */
  let url;

  try {
    url = new URL(connectionString);
  } catch {
    throw new Error(
      "With CLOUD_SQL_INSTANCE set, the database URL must look like postgres://USER@localhost/DATABASE.",
    );
  }

  const user = decodeURIComponent(url.username);
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));

  if (!user || !database) {
    throw new Error(
      "With CLOUD_SQL_INSTANCE set, the database URL must name a user and a database: postgres://USER@localhost/DATABASE.",
    );
  }

  return { database, user };
}

/**
 * Opens the connector for an instance. `stream` makes one new, already
 * encrypted connection each time it is called; `close` stops the
 * connector's certificate refreshes so the process can exit.
 *
 * @param {CloudSqlSettings} settings
 * @returns {Promise<{ close: () => void, stream: () => import("node:stream").Duplex }>}
 */
export async function openCloudSqlConnector(settings) {
  // Loaded only here, so installs that do not use Cloud SQL never load it.
  const { AuthTypes, Connector, IpAddressTypes } =
    await import("@google-cloud/cloud-sql-connector");
  const connector = new Connector();

  try {
    const { stream } = await connector.getOptions({
      authType: AuthTypes.IAM,
      instanceConnectionName: settings.instanceConnectionName,
      ipType: IpAddressTypes[/** @type {"PRIVATE"} */ (settings.ipType)],
    });

    return { close: () => connector.close(), stream };
  } catch (error) {
    connector.close();
    throw error;
  }
}

/**
 * The pg settings for a connection string: through the connector when
 * CLOUD_SQL_INSTANCE is set, straight to the URL's host otherwise. Call
 * `close` once the connections made from them have ended.
 *
 * @param {string} connectionString
 * @param {Readonly<Record<string, string | undefined>>} [env]
 * @returns {Promise<{ close: () => void, config: import("pg").ClientConfig }>}
 */
export async function resolveConnectionConfig(
  connectionString,
  env = process.env,
) {
  const cloudSql = readCloudSqlSettings(env);

  if (!cloudSql) {
    return {
      close: () => undefined,
      config: { connectionString: normalizeDatabaseUrl(connectionString) },
    };
  }

  const identity = readDatabaseIdentity(connectionString);
  const { close, stream } = await openCloudSqlConnector(cloudSql);

  return { close, config: { ...identity, ssl: false, stream } };
}
