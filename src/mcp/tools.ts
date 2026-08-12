import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InPostConsumerApiError } from "../auth/types.js";
import type { InPostConsumerClient } from "../client/client.js";

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(err: unknown) {
  if (err instanceof InPostConsumerApiError) {
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            { error: true, message: err.message, status: err.status, body: err.body },
            null,
            2,
          ),
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify({ error: true, message }, null, 2) }],
  };
}

const phoneNumbers = z
  .array(z.string())
  .optional()
  .describe("Only include parcels for these phone numbers (e.g. +48123123123). Omit to use all signed-in numbers.");

export function registerTools(server: McpServer, client: InPostConsumerClient): void {
  server.registerTool(
    "inpost_consumer_login_send_sms",
    {
      title: "Send login code",
      description:
        "Send a one-time login code by SMS to your phone. Next: inpost_consumer_login_confirm with the code from the message.",
      inputSchema: {
        phoneNumber: z.string().describe("Your phone number with country code, e.g. +48123456789"),
      },
    },
    async (args) => {
      try {
        await client.sendSmsCode(args.phoneNumber);
        return jsonResult({ sent: true, phoneNumber: args.phoneNumber });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "inpost_consumer_login_confirm",
    {
      title: "Confirm login code",
      description:
        "Enter the SMS code to sign in. Saves your session on this device so you can list parcels and open lockers.",
      inputSchema: {
        phoneNumber: z.string().describe("Same phone number used for the SMS"),
        smsCode: z.string().describe("The code from the SMS"),
      },
    },
    async (args) => {
      try {
        const account = await client.confirmSmsCode(args.phoneNumber, args.smsCode);
        return jsonResult({
          loggedIn: true,
          phoneNumber: account.phoneNumber,
          accounts: client.listAccounts(),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "inpost_consumer_logout",
    {
      title: "Sign out",
      description: "Sign out and remove saved login(s) from this device. Does not change anything in the InPost app.",
      inputSchema: {
        phoneNumber: z.string().optional().describe("Phone number to sign out. Omit if using all=true."),
        all: z.boolean().optional().describe("Sign out every saved phone number"),
      },
    },
    async (args) => {
      try {
        client.logout({ phoneNumber: args.phoneNumber, all: args.all });
        return jsonResult({ accounts: client.listAccounts() });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "inpost_consumer_login_sessions",
    {
      title: "Show signed-in phones",
      description:
        "List phone numbers currently signed in on this device, with when each session expires. Login codes refresh automatically when you use other tools.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return jsonResult({
          configPath: client.store.path,
          accounts: client.listAccounts(),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "inpost_consumer_list_parcels",
    {
      title: "List my parcels",
      description:
        "List your InPost parcels (status, locker, pickup code when available). Statuses are kept up to date with public tracking. Optional filter by status (e.g. ready_to_pickup, delivered) — case does not matter.",
      inputSchema: {
        phoneNumbers,
        statuses: z
          .array(z.string())
          .optional()
          .describe("Only parcels in these statuses, e.g. ready_to_pickup, delivered"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return jsonResult(
          await client.listParcels({
            phoneNumbers: args.phoneNumbers,
            statuses: args.statuses,
            crossCheckShipX: true,
          }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "inpost_consumer_get_parcel",
    {
      title: "Parcel details",
      description:
        "Get details for one parcel by shipment number (or a unique short prefix): status, locker, pickup code, and QR payload for the app/scanner.",
      inputSchema: {
        shipmentNumber: z.string().describe("Full shipment number or unique prefix"),
        phoneNumbers,
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return jsonResult(await client.getParcel(args.shipmentNumber, {
          phoneNumbers: args.phoneNumbers,
        }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "inpost_consumer_locker_open",
    {
      title: "Open locker",
      description:
        "Remotely open the Paczkomat compartment for a parcel. Anyone standing at the machine can take it — only use when you are there. Set confirm=true to proceed. Prefer picking up in person at the correct locker.",
      inputSchema: {
        shipmentNumber: z.string().describe("Shipment number of the parcel to collect"),
        openCode: z
          .string()
          .optional()
          .describe("Pickup code — needed if this is not your signed-in account's parcel"),
        phoneNumbers,
        confirm: z
          .boolean()
          .describe("Must be true to open the locker remotely"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (args) => {
      try {
        return jsonResult(
          await client.openCompartment({
            shipmentNumber: args.shipmentNumber,
            openCode: args.openCode,
            phoneNumbers: args.phoneNumbers,
            confirm: args.confirm,
          }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "inpost_consumer_locker_finish",
    {
      title: "Finish locker session",
      description:
        "End a Paczkomat pickup session after opening (or if you need to tear it down). Use the session id returned by inpost_consumer_locker_open.",
      inputSchema: {
        sessionUuid: z.string().describe("Session id from inpost_consumer_locker_open"),
        phoneNumbers: z
          .array(z.string())
          .length(1)
          .optional()
          .describe("Required if more than one phone is signed in — pass that one number"),
      },
    },
    async (args) => {
      try {
        await client.terminateSession(args.sessionUuid, { phoneNumbers: args.phoneNumbers });
        return jsonResult({ finished: true, sessionUuid: args.sessionUuid });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "inpost_consumer_track",
    {
      title: "Track a parcel",
      description:
        "Public tracking for any InPost shipment number (no login required for full numbers). If you pass a short prefix, it is matched against your signed-in parcels when needed.",
      inputSchema: {
        shipmentNumber: z.string().describe("Shipment number to track"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return jsonResult(await client.track(args.shipmentNumber));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "inpost_consumer_list_returns",
    {
      title: "List my returns",
      description: "List your InPost return tickets. Optionally filter by status.",
      inputSchema: {
        phoneNumbers,
        statuses: z.array(z.string()).optional().describe("Only returns in these statuses"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return jsonResult(
          await client.listReturns({
            phoneNumbers: args.phoneNumbers,
            statuses: args.statuses,
          }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

export const TOOL_NAMES = [
  "inpost_consumer_login_send_sms",
  "inpost_consumer_login_confirm",
  "inpost_consumer_logout",
  "inpost_consumer_login_sessions",
  "inpost_consumer_list_parcels",
  "inpost_consumer_get_parcel",
  "inpost_consumer_locker_open",
  "inpost_consumer_locker_finish",
  "inpost_consumer_track",
  "inpost_consumer_list_returns",
] as const;
