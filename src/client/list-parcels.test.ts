import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ConfigStore } from "../auth/config-store.js";
import { InPostConsumerClient } from "./client.js";
import type { ListedParcel } from "./types.js";

function makeJwt(expOffsetSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ sub: "+48111111111", exp: Math.floor(Date.now() / 1000) + expOffsetSec }),
  ).toString("base64url");
  return `${header}.${payload}.x`;
}

function shipment(n: number): string {
  return String(n).padStart(24, "6");
}

interface ShipXSpec {
  status?: string;
  httpStatus?: number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("listParcels active filter and ShipX skip", () => {
  let dir = "";

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "inpost-parcels-"));
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function createClient(parcels: Array<Record<string, unknown>>, shipx: Record<string, ShipXSpec> = {}): {
    client: InPostConsumerClient;
    tracked: string[];
    listCalls: { count: number };
  } {
    const tracked: string[] = [];
    const listCalls = { count: 0 };
    const store = new ConfigStore(join(dir, `cfg-${Math.random().toString(16).slice(2)}.json`));
    store.upsertAccount({
      phoneNumber: "+48111111111",
      authToken: makeJwt(3600),
      refreshToken: "refresh",
    });
    const client = new InPostConsumerClient({
      configStore: store,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/v4/parcels/tracked") && !url.includes("/v4/parcels/tracked/")) {
          listCalls.count += 1;
          return json({ parcels });
        }
        const match = url.match(/\/v1\/tracking\/([^/?]+)/);
        if (match?.[1]) {
          const number = decodeURIComponent(match[1]);
          tracked.push(number);
          const spec = shipx[number];
          if (!spec || (spec.httpStatus !== undefined && spec.httpStatus >= 400)) {
            return json({ message: "missing" }, spec?.httpStatus ?? 404);
          }
          return json({ tracking_number: number, status: spec.status ?? "confirmed" });
        }
        return json({});
      },
    });
    return { client, tracked, listCalls };
  }

  it("does not call ShipX for delivered parcels and still returns them", async () => {
    const delivered = Array.from({ length: 11 }, (_, i) => ({
      shipmentNumber: shipment(i + 1),
      status: i % 2 === 0 ? "DELIVERED" : "delivered",
      senderName: `Done ${i}`,
      qrCode: "x".repeat(200),
      statusHistory: [{ status: "DELIVERED", date: "2026-01-01T00:00:00Z" }],
    }));
    const activeNumber = shipment(12);
    const { client, tracked, listCalls } = createClient(
      [...delivered, { shipmentNumber: activeNumber, status: "CONFIRMED", senderName: "Live" }],
      { [activeNumber]: { status: "confirmed" } },
    );

    const parcels = await client.listParcels();

    assert.equal(listCalls.count, 1);
    assert.deepEqual(tracked, [activeNumber]);
    assert.equal(parcels.length, 12);
    const live = parcels.find((p) => p.shipmentNumber === activeNumber);
    assert.equal(live?.status, "CONFIRMED");
    assert.equal(live?.shipxChecked, true);
    assert.equal(live?.shipxStatus, "confirmed");
    for (const parcel of parcels.filter((p) => p.shipmentNumber !== activeNumber)) {
      assert.equal(parcel.status, "DELIVERED");
      assert.equal(parcel.shipxChecked, false);
      assert.equal(parcel.shipxStatus, undefined);
    }
  });

  it("activeOnly returns the in-progress parcel and skips terminal tracking calls", async () => {
    const activeNumber = shipment(20);
    const parcels = [
      { shipmentNumber: shipment(21), status: "DELIVERED" },
      { shipmentNumber: shipment(22), status: "collected" },
      { shipmentNumber: shipment(23), status: "picked-up" },
      { shipmentNumber: shipment(24), status: "CANCELED" },
      { shipmentNumber: shipment(25), status: "cancelled" },
      { shipmentNumber: shipment(26), status: "returned" },
      { shipmentNumber: shipment(27), status: "returned_to_sender" },
      { shipmentNumber: shipment(28), status: "EXPIRED" },
      { shipmentNumber: shipment(29), status: "pickup_time_expired" },
      { shipmentNumber: activeNumber, status: "CONFIRMED", openCode: "999111" },
    ];
    const { client, tracked } = createClient(parcels, { [activeNumber]: { status: "confirmed" } });

    const active = await client.listParcels({ activeOnly: true });

    assert.deepEqual(tracked, [activeNumber]);
    assert.equal(active.length, 1);
    assert.equal(active[0]?.shipmentNumber, activeNumber);
    assert.equal(active[0]?.status, "CONFIRMED");
    assert.equal(active[0]?.openCode, "999111");
  });

  it("drops a parcel whose mobile status is still in progress after ShipX says delivered", async () => {
    const stale = shipment(30);
    const ready = shipment(31);
    const { client, tracked } = createClient(
      [
        { shipmentNumber: stale, status: "READY_TO_PICKUP" },
        { shipmentNumber: ready, status: "READY_TO_PICKUP" },
        { shipmentNumber: shipment(32), status: "DELIVERED" },
      ],
      {
        [stale]: { status: "delivered" },
        [ready]: { status: "ready_to_pickup" },
      },
    );

    const active = await client.listParcels({ activeOnly: true });

    assert.deepEqual(tracked.sort(), [ready, stale].sort());
    assert.equal(active.length, 1);
    assert.equal(active[0]?.shipmentNumber, ready);
    assert.equal(active[0]?.status, "READY_TO_PICKUP");
  });

  it("keeps statuses filtering, including a lagging mobile status, without tracking closed parcels", async () => {
    const stale = shipment(40);
    const ready = shipment(41);
    const done = shipment(42);
    const { client, tracked } = createClient(
      [
        { shipmentNumber: stale, status: "READY_TO_PICKUP" },
        { shipmentNumber: ready, status: "ready_to_pickup" },
        { shipmentNumber: done, status: "DELIVERED" },
      ],
      {
        [stale]: { status: "delivered" },
        [ready]: { status: "ready_to_pickup" },
      },
    );

    const waiting = await client.listParcels({ statuses: ["ready_to_pickup"] });
    const delivered = await client.listParcels({ statuses: ["delivered"] });

    assert.deepEqual(tracked, [stale, ready, stale, ready]);
    assert.deepEqual(
      waiting.map((p) => p.shipmentNumber),
      [ready],
    );
    assert.deepEqual(
      delivered.map((p) => p.shipmentNumber).sort(),
      [done, stale].sort(),
    );
    assert.equal(delivered.find((p) => p.shipmentNumber === done)?.shipxChecked, false);
    assert.equal(delivered.find((p) => p.shipmentNumber === stale)?.shipxStatus, "delivered");
  });

  it("still refreshes returned and expired parcels when a status filter can change membership", async () => {
    const expired = shipment(50);
    const returned = shipment(51);
    const { client, tracked } = createClient(
      [
        { shipmentNumber: expired, status: "pickup_time_expired" },
        { shipmentNumber: returned, status: "returned_to_sender" },
      ],
      {
        [expired]: { status: "delivered" },
        [returned]: { status: "returned_to_sender" },
      },
    );

    const found = await client.listParcels({ statuses: ["delivered"] });

    assert.deepEqual(tracked.sort(), [expired, returned].sort());
    assert.deepEqual(
      found.map((p) => p.shipmentNumber),
      [expired],
    );
    assert.equal(found[0]?.status, "DELIVERED");
    assert.equal(found[0]?.mobileStatus, "pickup_time_expired");
  });

  it("does not refresh returned or expired parcels when activeOnly will exclude them anyway", async () => {
    const { client, tracked } = createClient([
      { shipmentNumber: shipment(60), status: "returned-to-sender" },
      { shipmentNumber: shipment(61), status: "EXPIRED" },
      { shipmentNumber: shipment(62), status: "DELIVERED" },
    ]);

    const active = await client.listParcels({ activeOnly: true, statuses: ["delivered", "confirmed"] });

    assert.deepEqual(tracked, []);
    assert.deepEqual(active, []);
  });

  it("activeOnly and statuses both have to match", async () => {
    const confirmed = shipment(70);
    const ready = shipment(71);
    const { client, tracked } = createClient(
      [
        { shipmentNumber: confirmed, status: "CONFIRMED" },
        { shipmentNumber: ready, status: "READY_TO_PICKUP" },
        { shipmentNumber: shipment(72), status: "DELIVERED" },
      ],
      {
        [confirmed]: { status: "confirmed" },
        [ready]: { status: "ready_to_pickup" },
      },
    );

    const onlyReady = await client.listParcels({ activeOnly: true, statuses: ["ready_to_pickup"] });

    assert.deepEqual(tracked.sort(), [confirmed, ready].sort());
    assert.equal(onlyReady.length, 1);
    assert.equal(onlyReady[0]?.shipmentNumber, ready);
  });

  it("filters active parcels from the mobile status when ShipX is disabled", async () => {
    const { client, tracked } = createClient([
      { shipmentNumber: shipment(80), status: "delivered" },
      { shipmentNumber: shipment(81), status: "READY_TO_PICKUP", senderName: "Waiting" },
    ]);

    const active = await client.listParcels({ activeOnly: true, crossCheckShipX: false });

    assert.deepEqual(tracked, []);
    assert.equal(active.length, 1);
    assert.equal(active[0]?.status, "READY_TO_PICKUP");
    assert.equal(active[0]?.shipxChecked, undefined);
  });

  it("keeps an in-progress parcel when ShipX fails and still tracks collected_from_sender", async () => {
    const failed = shipment(90);
    const pickedUpFromSender = shipment(91);
    const { client, tracked } = createClient(
      [
        { shipmentNumber: failed, status: "CONFIRMED" },
        { shipmentNumber: pickedUpFromSender, status: "collected_from_sender" },
      ],
      {
        [failed]: { httpStatus: 500 },
        [pickedUpFromSender]: { status: "adopted_at_sorting_center" },
      },
    );

    const active = await client.listParcels({ activeOnly: true });

    assert.deepEqual(tracked.sort(), [failed, pickedUpFromSender].sort());
    assert.equal(active.length, 2);
    const broken = active.find((p) => p.shipmentNumber === failed);
    assert.equal(broken?.status, "CONFIRMED");
    assert.equal(broken?.shipxChecked, true);
    assert.match(broken?.shipxError ?? "", /HTTP 500/);
    assert.equal(active.find((p) => p.shipmentNumber === pickedUpFromSender)?.status, "ADOPTED_AT_SORTING_CENTER");
  });

  it("summary drops bulky fields and the default list keeps them", async () => {
    const number = shipment(100);
    const fullParcel = {
      shipmentNumber: number,
      status: "CONFIRMED",
      senderName: "Shop",
      openCode: "123456",
      qrCode: "A".repeat(4000),
      statusHistory: Array.from({ length: 30 }, (_, i) => ({ status: "CONFIRMED", date: `2026-01-${i + 1}` })),
      events: [{ name: "big", payload: "B".repeat(2000) }],
      pickupPoint: {
        name: "WAW01M",
        openingHours: "24/7 ".repeat(40),
        locationDescription: "By the entrance",
        addressDetails: { city: "Warszawa", street: "Prosta" },
        location: { latitude: 52.23, longitude: 21.01 },
      },
      cashOnDelivery: { price: "12.50", currency: "PLN" },
    };
    const { client, tracked } = createClient([fullParcel], { [number]: { status: "confirmed" } });

    const full = await client.listParcels();
    const summary = await client.listParcels({ summary: true, activeOnly: true });

    assert.deepEqual(tracked, [number, number]);
    const fullRow = full[0] as ListedParcel & { events?: unknown; qrCode?: string };
    assert.equal(fullRow.qrCode?.length, 4000);
    assert.equal(fullRow.statusHistory?.length, 30);
    assert.ok(fullRow.events);
    assert.equal(fullRow.pickupPoint?.openingHours?.includes("24/7"), true);

    const row = summary[0] as ListedParcel & { events?: unknown; qrCode?: string };
    assert.equal(summary.length, 1);
    assert.equal(row.shipmentNumber, number);
    assert.equal(row.status, "CONFIRMED");
    assert.equal(row.openCode, "123456");
    assert.equal(row.senderName, "Shop");
    assert.equal(row.recipientPhoneNumber, "+48111111111");
    assert.equal(row.pickupPoint?.name, "WAW01M");
    assert.equal(row.pickupPoint?.addressDetails?.city, "Warszawa");
    assert.equal(row.pickupPoint?.location?.latitude, 52.23);
    assert.equal(row.pickupPoint?.openingHours, undefined);
    assert.equal(row.qrCode, undefined);
    assert.equal(row.statusHistory, undefined);
    assert.equal(row.events, undefined);
    assert.equal(row.cashOnDelivery?.currency, "PLN");
    assert.ok(JSON.stringify(summary).length < JSON.stringify(full).length / 5);
  });

  it("leaves a parcel without a shipment number unchecked", async () => {
    const { client, tracked } = createClient([{ status: "DELIVERED", senderName: "NoNumber" }]);
    const parcels = await client.listParcels();
    assert.deepEqual(tracked, []);
    assert.equal(parcels.length, 1);
    assert.equal(parcels[0]?.shipxChecked, false);
    assert.equal(parcels[0]?.status, "DELIVERED");
  });

  it("retries an empty 304 from the parcel list and returns the snapshot", async () => {
    const number = shipment(110);
    const store = new ConfigStore(join(dir, `cfg-${Math.random().toString(16).slice(2)}.json`));
    store.upsertAccount({
      phoneNumber: "+48111111111",
      authToken: makeJwt(3600),
      refreshToken: "refresh",
    });
    let listCalls = 0;
    const client = new InPostConsumerClient({
      configStore: store,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/v4/parcels/tracked")) {
          listCalls += 1;
          if (listCalls === 1) return new Response(null, { status: 304 });
          return json({ parcels: [{ shipmentNumber: number, status: "CONFIRMED", senderName: "Live" }] });
        }
        if (url.includes("/v1/tracking/")) return json({ status: "confirmed" });
        return json({});
      },
    });

    const parcels = await client.listParcels({ activeOnly: true });

    assert.equal(listCalls, 2);
    assert.equal(parcels.length, 1);
    assert.equal(parcels[0]?.shipmentNumber, number);
    assert.equal(parcels[0]?.status, "CONFIRMED");
  });
});
