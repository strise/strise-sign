import assert from "node:assert/strict";
import { test } from "node:test";

import {
  readCloudSqlSettings,
  readDatabaseIdentity,
  resolveConnectionConfig,
} from "./cloud-sql.mjs";

test("Cloud SQL is used only when an instance is named, over its private address by default", () => {
  assert.equal(readCloudSqlSettings({}), null);
  assert.equal(readCloudSqlSettings({ CLOUD_SQL_INSTANCE: " " }), null);
  assert.deepEqual(
    readCloudSqlSettings({ CLOUD_SQL_INSTANCE: "project:region:instance" }),
    { instanceConnectionName: "project:region:instance", ipType: "PRIVATE" },
  );
  assert.deepEqual(
    readCloudSqlSettings({
      CLOUD_SQL_INSTANCE: "project:region:instance",
      CLOUD_SQL_IP_TYPE: "public",
    }),
    { instanceConnectionName: "project:region:instance", ipType: "PUBLIC" },
  );
  assert.throws(
    () =>
      readCloudSqlSettings({
        CLOUD_SQL_INSTANCE: "project:region:instance",
        CLOUD_SQL_IP_TYPE: "internal",
      }),
    /CLOUD_SQL_IP_TYPE/,
  );
});

test("the IAM user and the database come from the database URL", () => {
  assert.deepEqual(
    readDatabaseIdentity(
      "postgres://app-runner%40project.iam@localhost/signudoc",
    ),
    { database: "signudoc", user: "app-runner@project.iam" },
  );
  assert.throws(
    () => readDatabaseIdentity("postgres://localhost/signudoc"),
    /name a user and a database/,
  );
  assert.throws(() => readDatabaseIdentity("not a url"), /postgres:\/\//);
});

test("without Cloud SQL the URL is used as it is", async () => {
  const { close, config } = await resolveConnectionConfig(
    "postgres://user:password@db.example.test/app?sslmode=require",
    {},
  );

  assert.deepEqual(config, {
    connectionString:
      "postgres://user:password@db.example.test/app?sslmode=verify-full",
  });
  close();
});
