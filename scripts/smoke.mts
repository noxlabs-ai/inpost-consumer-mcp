import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/auth/config-store.js";
import { decodeJwt, isJwtExpired } from "../src/auth/jwt.js";
import { InPostConsumerClient } from "../src/client/client.js";
import { createMcpServer } from "../src/mcp/server.js";
import { TOOL_NAMES } from "../src/mcp/tools.js";

function makeJwt(expOffsetSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ sub: "+48111111111", exp: Math.floor(Date.now() / 1000) + expOffsetSec }),
  ).toString("base64url");
  return `${header}.${payload}.x`;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "inpost-consumer-"));
  const configPath = join(dir, "config.json");
  try {
    const store = new ConfigStore(configPath);
    store.upsertAccount({
      phoneNumber: "+48111111111",
      authToken: makeJwt(3600),
      refreshToken: "refresh",
    });
    if (store.load().accounts.length !== 1) throw new Error("config upsert failed");

    const jwt = makeJwt(-10);
    if (!isJwtExpired(jwt)) throw new Error("expected expired");
    if (decodeJwt(makeJwt(60)).sub !== "+48111111111") throw new Error("jwt decode failed");

    let calls = 0;
    const client = new InPostConsumerClient({
      configStore: store,
      fetch: async (input, init) => {
        calls += 1;
        const url = String(input);
        if (url.includes("/v4/parcels/tracked")) {
          return new Response(
            JSON.stringify({
              parcels: [
                {
                  shipmentNumber: "520000000000000000000001",
                  status: "READY_TO_PICKUP",
                  openCode: "123456",
                  senderName: "StaleReady",
                },
                {
                  shipmentNumber: "520000000000000000000002",
                  status: "READY_TO_PICKUP",
                  openCode: "654321",
                  senderName: "ReallyReady",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/v1/tracking/520000000000000000000001")) {
          return new Response(JSON.stringify({ tracking_number: "520000000000000000000001", status: "delivered" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/v1/tracking/520000000000000000000002")) {
          return new Response(
            JSON.stringify({ tracking_number: "520000000000000000000002", status: "ready_to_pickup" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/v1/authenticate")) {
          return new Response(JSON.stringify({ authToken: makeJwt(3600) }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const parcels = await client.listParcels();
    if (parcels.length !== 2) throw new Error(`listParcels expected 2, got ${parcels.length}`);
    const stale = parcels.find((p) => p.shipmentNumber?.endsWith("001"));
    const ready = parcels.find((p) => p.shipmentNumber?.endsWith("002"));
    if (stale?.status !== "DELIVERED" || stale?.mobileStatus !== "READY_TO_PICKUP" || stale?.shipxStatus !== "delivered") {
      throw new Error(`ShipX reconcile failed for stale parcel: ${JSON.stringify(stale)}`);
    }
    if (ready?.status !== "READY_TO_PICKUP") {
      throw new Error(`expected READY_TO_PICKUP, got ${ready?.status}`);
    }

    const waiting = await client.listParcels({ statuses: ["ready_to_pickup"] });
    if (waiting.length !== 1 || waiting[0]?.shipmentNumber !== "520000000000000000000002") {
      throw new Error(`ready_to_pickup filter failed: ${JSON.stringify(waiting)}`);
    }

    const noShipx = await client.listParcels({ crossCheckShipX: false, statuses: ["READY_TO_PICKUP"] });
    if (noShipx.length !== 2) throw new Error("crossCheckShipX=false should keep mobile statuses");

    const server = createMcpServer(client);
    if (TOOL_NAMES.length !== 10) throw new Error(`expected 10 tools, got ${TOOL_NAMES.length}`);
    if (!server.server) throw new Error("missing server");

    console.log(`Smoke OK: config + jwt + listParcels (fetchCalls=${calls}) + ${TOOL_NAMES.length} tools`);
    for (const n of TOOL_NAMES) console.log(` - ${n}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
