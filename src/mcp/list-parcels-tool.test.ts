import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { InPostConsumerClient } from "../client/client.js";
import type { ListParcelsOptions } from "../client/client.js";
import { registerTools } from "./tools.js";

describe("inpost_consumer_list_parcels tool", () => {
  it("exposes activeOnly and summary and forwards them with ShipX cross-check still on", async () => {
    const seen: ListParcelsOptions[] = [];
    const client = {
      listParcels: async (opts: ListParcelsOptions) => {
        seen.push(opts);
        return [
          {
            shipmentNumber: "620000000000000000000099",
            status: "CONFIRMED",
            recipientPhoneNumber: "+48111111111",
          },
        ];
      },
    };
    const tools = new Map<string, { description?: string; inputSchema: Record<string, unknown>; cb: Function }>();
    const server = {
      registerTool(name: string, config: { description?: string; inputSchema: Record<string, unknown> }, cb: Function) {
        tools.set(name, { description: config.description, inputSchema: config.inputSchema, cb });
      },
    };

    registerTools(server as unknown as McpServer, client as unknown as InPostConsumerClient);

    const tool = tools.get("inpost_consumer_list_parcels");
    assert.ok(tool);
    assert.match(tool.description ?? "", /activeOnly/);
    assert.ok(tool.inputSchema.statuses);
    assert.ok(tool.inputSchema.activeOnly);
    assert.ok(tool.inputSchema.summary);

    const result = await tool.cb({
      phoneNumbers: ["+48111111111"],
      statuses: ["confirmed"],
      activeOnly: true,
      summary: true,
    });

    assert.deepEqual(seen, [
      {
        phoneNumbers: ["+48111111111"],
        statuses: ["confirmed"],
        activeOnly: true,
        summary: true,
        crossCheckShipX: true,
      },
    ]);
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /CONFIRMED/);
    const parsed = JSON.parse(result.content[0].text) as Array<{ shipmentNumber: string }>;
    assert.equal(parsed[0]?.shipmentNumber, "620000000000000000000099");
  });
});
