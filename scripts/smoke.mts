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
    if (TOOL_NAMES.length !== 9) throw new Error(`expected 9 tools, got ${TOOL_NAMES.length}`);
    if (!TOOL_NAMES.includes("inpost_consumer_login")) throw new Error("missing login tool");
    if ((TOOL_NAMES as readonly string[]).includes("inpost_consumer_login_send_sms")) {
      throw new Error("legacy send_sms tool should be removed");
    }
    if (!server.server) throw new Error("missing server");

    // Login UI: bind localhost, reject bad token, accept mocked SMS confirm
    const { startLoginUi } = await import("../src/auth/login-ui.js");
    let smsCalls = 0;
    let confirmCalls = 0;
    const loginClient = new InPostConsumerClient({
      configStore: store,
      fetch: async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (url.includes("/v1/account/verification")) {
          confirmCalls += 1;
          if (body.smsCode !== "999999") {
            return new Response(JSON.stringify({ message: "bad code" }), { status: 400 });
          }
          return new Response(
            JSON.stringify({ authToken: makeJwt(3600), refreshToken: "refresh2" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/v1/account") || url.includes("/v1/account?")) {
          smsCalls += 1;
          return new Response(JSON.stringify({}), {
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

    const ui = await startLoginUi(loginClient, { ttlMs: 15_000 });
    const denied = await fetch(`http://127.0.0.1:${ui.port}/login`);
    if (denied.status !== 403) throw new Error("expected 403 without token");

    const page = await fetch(ui.url);
    if (!page.ok || !(await page.text()).includes("Sign in to Consumer MCP")) {
      throw new Error("login page missing");
    }

    const sendRes = await fetch(`http://127.0.0.1:${ui.port}/api/send-sms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Login-Token": ui.token },
      body: JSON.stringify({ phoneNumber: "+48222222222", token: ui.token }),
    });
    if (!sendRes.ok) throw new Error(`send-sms failed: ${await sendRes.text()}`);

    const confirmRes = await fetch(`http://127.0.0.1:${ui.port}/api/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Login-Token": ui.token },
      body: JSON.stringify({ phoneNumber: "+48222222222", smsCode: "999999", token: ui.token }),
    });
    if (!confirmRes.ok) throw new Error(`confirm failed: ${await confirmRes.text()}`);

    const loginResult = await ui.completed;
    if (loginResult.status !== "success" || loginResult.phoneNumber !== "+48222222222") {
      throw new Error(`login ui result: ${JSON.stringify(loginResult)}`);
    }
    if (smsCalls < 1 || confirmCalls < 1) throw new Error("expected SMS + confirm API calls");
    await ui.close();

    console.log(`Smoke OK: config + jwt + listParcels (fetchCalls=${calls}) + login-ui + ${TOOL_NAMES.length} tools`);
    for (const n of TOOL_NAMES) console.log(` - ${n}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
