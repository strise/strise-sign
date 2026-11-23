import assert from "node:assert/strict";
import { createServer, Socket } from "node:net";
import { test } from "node:test";

import { createCloudSqlPool, type Connector } from "./cloud-sql-pool.ts";
import { resolvePoolMax } from "./connection.ts";

const settings = {
  instanceConnectionName: "project:region:instance",
  ipType: "PRIVATE",
};
const URL = "postgres://app-runner%40project.iam@localhost/signudoc";

test("a connector that cannot be opened fails the connect, and is tried again next time", async () => {
  let opened = 0;
  const pool = createCloudSqlPool(
    settings,
    URL,
    { connectionTimeoutMillis: 1_000 },
    async () => {
      opened += 1;
      throw new Error("Cloud SQL Admin API: permission denied");
    },
  );

  await assert.rejects(pool.connect(), /permission denied/);
  // The callback form, which pool.query() uses, gets the error too.
  await assert.rejects(pool.query("select 1"), /permission denied/);
  assert.equal(opened, 2);
  await pool.end();
});

test("connections are opened through the connector once it is ready", async (t) => {
  // A server that only notes that someone connected: enough to see that pg
  // dialled through the connector's stream rather than on its own.
  const accepted: Socket[] = [];
  const server = createServer((socket) => {
    accepted.push(socket);
    socket.destroy();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const { port } = server.address() as { port: number };
  let streams = 0;
  let closed = 0;
  let ready = false;
  const connector: Connector = {
    close: () => {
      closed += 1;
    },
    stream: () => {
      assert.ok(ready, "no connection is made before the connector is ready");
      streams += 1;

      const socket = new Socket();
      const dial = socket.connect.bind(socket);

      // pg calls connect(port, host) itself, as it does with the real
      // connector's socket; point it at the test server.
      socket.connect = (() => dial(port, "127.0.0.1")) as never;

      return socket;
    },
  };
  const pool = createCloudSqlPool(
    settings,
    URL,
    { connectionTimeoutMillis: 1_000 },
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      ready = true;

      return connector;
    },
  );

  await assert.rejects(pool.connect());
  assert.equal(streams, 1);
  assert.equal(accepted.length, 1);

  await pool.end();
  assert.equal(closed, 1);
});

test("the pool size can be set, and keeps its defaults otherwise", () => {
  assert.equal(resolvePoolMax({ NODE_ENV: "production" }), 10);
  assert.equal(resolvePoolMax({ NODE_ENV: "development" }), 5);
  assert.equal(
    resolvePoolMax({ DATABASE_POOL_MAX: "3", NODE_ENV: "production" }),
    3,
  );
  assert.equal(
    resolvePoolMax({ DATABASE_POOL_MAX: "0", NODE_ENV: "production" }),
    10,
  );
});
