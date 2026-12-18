import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyParcelStatus,
  isActiveParcelStatus,
  isTerminalParcelStatus,
  shouldCrossCheckParcelStatus,
} from "./status.js";

describe("parcel status classification", () => {
  it("treats delivered, collected, canceled, returned, and expired as terminal", () => {
    for (const status of [
      "DELIVERED",
      "delivered",
      "collected",
      "picked-up",
      "CANCELED",
      "cancelled",
      "returned",
      "returned-to-sender",
      "EXPIRED",
      "pickup_time_expired",
      "stack_parcel_pickup_time_expired",
      "stack-parcel-in-box-machine-pickup-time-expired",
    ]) {
      assert.equal(isTerminalParcelStatus(status), true, status);
      assert.equal(isActiveParcelStatus(status), false, status);
    }
  });

  it("keeps in-progress and unknown statuses active", () => {
    for (const status of [
      "CONFIRMED",
      "created",
      "READY_TO_PICKUP",
      "ready-to-pickup",
      "out_for_delivery",
      "collected_from_sender",
      "avizo",
      "claimed",
      undefined,
      "",
      "   ",
    ]) {
      assert.equal(isActiveParcelStatus(status), true, String(status));
      assert.equal(isTerminalParcelStatus(status), false, String(status));
      assert.equal(classifyParcelStatus(status), "in_progress", String(status));
    }
  });

  it("splits closed finals from statuses that can still move", () => {
    assert.equal(classifyParcelStatus("DELIVERED"), "closed");
    assert.equal(classifyParcelStatus("cancelled"), "closed");
    assert.equal(classifyParcelStatus("returned_to_sender"), "open_terminal");
    assert.equal(classifyParcelStatus("pickup_time_expired"), "open_terminal");
  });

  it("skips ShipX for closed parcels, and for returned/expired only when activeOnly is set", () => {
    assert.equal(shouldCrossCheckParcelStatus("DELIVERED"), false);
    assert.equal(shouldCrossCheckParcelStatus("DELIVERED", { activeOnly: true }), false);
    assert.equal(shouldCrossCheckParcelStatus("READY_TO_PICKUP", { activeOnly: true }), true);
    assert.equal(shouldCrossCheckParcelStatus("collected_from_sender"), true);
    assert.equal(shouldCrossCheckParcelStatus("returned_to_sender"), true);
    assert.equal(shouldCrossCheckParcelStatus("returned_to_sender", { activeOnly: true }), false);
    assert.equal(shouldCrossCheckParcelStatus("pickup_time_expired"), true);
    assert.equal(shouldCrossCheckParcelStatus("EXPIRED", { activeOnly: true }), false);
    assert.equal(shouldCrossCheckParcelStatus(undefined), true);
  });
});
