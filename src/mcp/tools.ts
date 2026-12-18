import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startLoginUi } from "../auth/login-ui.js";
import { openBrowser } from "../auth/open-browser.js";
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

async function runBrowserLogin(server: McpServer, client: InPostConsumerClient) {
  const session = await startLoginUi(client);
  const elicitationId = randomUUID();
  const caps = server.server.getClientCapabilities();
  const supportsUrlElicit = Boolean(caps?.elicitation?.url);

  let openedVia: "url_elicitation" | "system_browser" | "manual" = "manual";

  try {
    if (supportsUrlElicit) {
      try {
        const elicitResult = await server.server.elicitInput({
          mode: "url",
          message:
            "Sign in to InPost Consumer MCP in your browser. Enter your phone number and SMS code there — do not paste the code into chat.",
          url: session.url,
          elicitationId,
        });
        if (elicitResult.action !== "accept") {
          await session.close();
          return {
            loginResult: { status: "cancelled" as const },
            openedVia: "url_elicitation" as const,
            loginUrl: session.url,
          };
        }
        openedVia = "url_elicitation";
        const loginResult = await session.completed;
        try {
          await server.server.createElicitationCompletionNotifier(elicitationId)();
        } catch {
          /* client may have already closed the elicitation */
        }
        return { loginResult, openedVia, loginUrl: session.url };
      } catch {
        // Client advertised URL elicitation but rejected it (e.g. http localhost) — fall through.
      }
    }

    const opened = await openBrowser(session.url);
    openedVia = opened ? "system_browser" : "manual";
    try {
      await server.server.sendLoggingMessage({
        level: "info",
        data: `InPost login page: ${session.url}`,
      });
    } catch {
      /* logging capability optional */
    }
    const loginResult = await session.completed;
    return { loginResult, openedVia, loginUrl: session.url };
  } finally {
    await session.close().catch(() => undefined);
  }
}

export function registerTools(server: McpServer, client: InPostConsumerClient): void {
  server.registerTool(
    "inpost_consumer_login",
    {
      title: "Sign in (browser)",
      description:
        "Ensure you are signed in. If a saved session exists, refreshes its token (no SMS). Only opens the browser phone+SMS page when there is no usable session. Set forceSms=true to add another phone or re-authenticate via SMS. Prefer this over pasting codes into chat.",
      inputSchema: {
        forceSms: z
          .boolean()
          .optional()
          .describe(
            "Skip token refresh and open the SMS browser UI (e.g. to add another phone number)",
          ),
      },
    },
    async (args) => {
      try {
        if (!args.forceSms) {
          const existing = client.listAccounts();
          if (existing.length) {
            const { accounts, refreshed, failed } = await client.tryRefreshSessions();
            if (refreshed.length) {
              return jsonResult({
                loggedIn: true,
                method: "refreshed",
                message:
                  "Already signed in — refreshed saved session(s). No SMS needed. Pass forceSms=true to add another phone or re-authenticate.",
                accounts,
                refreshed,
                ...(failed.length ? { failed } : {}),
              });
            }
            // Saved tokens exist but none refreshed — fall through to SMS.
          }
        }

        const { loginResult, openedVia, loginUrl } = await runBrowserLogin(server, client);
        if (loginResult.status === "success") {
          return jsonResult({
            loggedIn: true,
            method: "sms",
            phoneNumber: loginResult.phoneNumber,
            accounts: loginResult.accounts,
            openedVia,
            ...(openedVia === "manual" ? { loginUrl } : {}),
          });
        }
        if (loginResult.status === "timeout") {
          return errorResult(
            new Error(
              `Login timed out. Open this URL in your browser and try again: ${loginUrl}`,
            ),
          );
        }
        if (loginResult.status === "cancelled") {
          return errorResult(new Error("Login was cancelled."));
        }
        return errorResult(new Error(loginResult.message));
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
        "List phone numbers currently signed in on this device, with when each session expires. Tokens refresh automatically when you use other tools.",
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
        "List your InPost parcels (status, locker, pickup code when available). In-progress parcels are cross-checked with public tracking. Parcels already delivered, collected, or canceled are not looked up again. Pass activeOnly=true to hide delivered, collected, canceled, returned, and expired parcels. Pass summary=true to omit QR codes and status history. Optional statuses filter (e.g. ready_to_pickup, delivered) — case does not matter. With activeOnly, a parcel must match both.",
      inputSchema: {
        phoneNumbers,
        statuses: z
          .array(z.string())
          .optional()
          .describe(
            "Only parcels in these statuses, e.g. ready_to_pickup, delivered. Case does not matter. With activeOnly, a parcel must match both.",
          ),
        activeOnly: z
          .boolean()
          .optional()
          .describe(
            "Only parcels still in progress. Hides delivered, collected, canceled, returned, and expired parcels, including ones tracking has already finished.",
          ),
        summary: z
          .boolean()
          .optional()
          .describe(
            "Shorter parcel objects: status, locker, sender, and pickup code, without QR codes or status history. Omit for the full parcel payload.",
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return jsonResult(
          await client.listParcels({
            phoneNumbers: args.phoneNumbers,
            statuses: args.statuses,
            activeOnly: args.activeOnly,
            summary: args.summary,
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
  "inpost_consumer_login",
  "inpost_consumer_logout",
  "inpost_consumer_login_sessions",
  "inpost_consumer_list_parcels",
  "inpost_consumer_get_parcel",
  "inpost_consumer_locker_open",
  "inpost_consumer_locker_finish",
  "inpost_consumer_track",
  "inpost_consumer_list_returns",
] as const;
