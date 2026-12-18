import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { InPostConsumerApiError } from "../auth/types.js";
import { MobileHttp } from "./http.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("mobile API HTTP 304", () => {
  it("retries an empty 304 on GET and returns the next 200 without sending validators", async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const httpClient = new MobileHttp("https://api.test", async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), headers });
      if (seen.length === 1) return new Response(null, { status: 304 });
      return jsonResponse({ parcels: [{ shipmentNumber: "1" }] });
    });

    const data = await httpClient.request<{ parcels: Array<{ shipmentNumber: string }> }>({
      method: "GET",
      path: "/v4/parcels/tracked",
      authToken: "token",
      deviceUid: "device",
    });

    assert.equal(seen.length, 2);
    assert.equal(data.parcels[0]?.shipmentNumber, "1");
    for (const call of seen) {
      assert.equal(call.url, "https://api.test/v4/parcels/tracked");
      assert.equal(call.url.includes("updatedAfter"), false);
      assert.equal(call.headers.get("if-none-match"), null);
      assert.equal(call.headers.get("if-modified-since"), null);
      assert.equal(call.headers.get("authorization"), "Bearer token");
      assert.equal(call.headers.get("device-uid"), "device");
    }
  });

  it("accepts a 304 that still has a JSON body without retrying", async () => {
    let calls = 0;
    const httpClient = new MobileHttp("https://api.test", async () => {
      calls += 1;
      // Fetch forbids a body on 304, but a gateway might still deliver one.
      return { status: 304, text: async () => JSON.stringify({ parcels: [{ shipmentNumber: "9" }] }) } as Response;
    });

    const data = await httpClient.request<{ parcels: Array<{ shipmentNumber: string }> }>({
      path: "/v4/parcels/tracked",
    });

    assert.equal(calls, 1);
    assert.equal(data.parcels[0]?.shipmentNumber, "9");
  });

  it("throws 304 after empty retries are exhausted and does not retry POST", async () => {
    let gets = 0;
    let posts = 0;
    const httpClient = new MobileHttp("https://api.test", async (_input, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        posts += 1;
        return new Response(null, { status: 304 });
      }
      gets += 1;
      return new Response(null, { status: 304 });
    });

    await assert.rejects(
      () => httpClient.request({ path: "/v4/parcels/tracked" }),
      (err: unknown) => {
        assert.ok(err instanceof InPostConsumerApiError);
        assert.equal(err.status, 304);
        assert.match(err.message, /not modified/);
        return true;
      },
    );
    assert.equal(gets, 3);

    await assert.rejects(
      () => httpClient.request({ method: "POST", path: "/v1/collect/compartment/open", body: { sessionUuid: "s" } }),
      (err: unknown) => err instanceof InPostConsumerApiError && err.status === 304,
    );
    assert.equal(posts, 1);
  });

  it("does not retry a non-304 error that follows a 304", async () => {
    let calls = 0;
    const httpClient = new MobileHttp("https://api.test", async () => {
      calls += 1;
      if (calls === 1) return new Response(null, { status: 304 });
      return jsonResponse({ message: "nope" }, 500);
    });

    await assert.rejects(
      () => httpClient.request({ path: "/v1/returns/tickets" }),
      (err: unknown) => err instanceof InPostConsumerApiError && err.status === 500,
    );
    assert.equal(calls, 2);
  });

  it("retries an empty 304 on the node HTTP transport", async () => {
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits += 1;
      assert.equal(req.headers["if-none-match"], undefined);
      assert.equal(req.headers["if-modified-since"], undefined);
      if (hits === 1) {
        res.writeHead(304);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      const httpClient = new MobileHttp(`http://127.0.0.1:${port}`);
      const data = await httpClient.request<{ ok: boolean; path: string }>({ path: "/v4/parcels/tracked" });
      assert.equal(data.ok, true);
      assert.equal(data.path, "/v4/parcels/tracked");
      assert.equal(hits, 2);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
