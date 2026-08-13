# InPost Consumer MCP

Local MCP server and TypeScript client for the **InPost mobile / consumer** API (inspired by [inpost-cli](https://github.com/alufers/inpost-cli)): SMS login, list parcels, pickup codes, open a Paczkomat, returns, and tracking.

This is **not** the merchant Global API. For that, see sibling `inpost-merchant-mcp`.

```bash
npx -y inpost-consumer-mcp
```

## Auth

SMS OTP → JWT + refresh token, stored in a local config file (v2 multi-account), auto-refreshed when expired.

Auth uses the current mobile endpoints: `POST /v1/account` (send OTP) and `POST /v1/account/verification` (confirm). Parcels use `GET /v4/parcels/tracked`.

| Variable | Description |
|----------|-------------|
| `INPOST_CONSUMER_CONFIG` | Config JSON path (default: OS app-config dir `inpost-consumer-mcp/config.json`) |
| `INPOST_CONSUMER_BASE_URL` | Override mobile API base |
| `INPOST_SHIPX_BASE_URL` | Override ShipX tracking base |

### Cursor config

```json
{
  "mcpServers": {
    "inpost-consumer": {
      "command": "npx",
      "args": ["-y", "inpost-consumer-mcp"]
    }
  }
}
```

Local (unpublished):

```json
{
  "command": "node",
  "args": ["/absolute/path/to/inpost-consumer-mcp/dist/cli.js"]
}
```

## Tools (parity with inpost-cli)

| Tool | What it does | CLI analogue |
|------|----------------|--------------|
| `inpost_consumer_login_send_sms` | Send login SMS code | `login` (send) |
| `inpost_consumer_login_confirm` | Confirm code and sign in | `login` (confirm) |
| `inpost_consumer_logout` | Sign out | `logout` |
| `inpost_consumer_login_sessions` | Show signed-in phones | `token-info` (safe) |
| `inpost_consumer_list_parcels` | List your parcels | `list-parcels` |
| `inpost_consumer_get_parcel` | Parcel details / pickup code | `parcel-info` |
| `inpost_consumer_locker_open` | Open Paczkomat (`confirm=true`) | `open-compartment` |
| `inpost_consumer_locker_finish` | End a pickup session | `terminate-open-compartment` |
| `inpost_consumer_track` | Track a shipment | `track` (ShipX) |
| `inpost_consumer_list_returns` | List return tickets | `list-returns` |

Token refresh is automatic (proactive expiry check + one 401 retry) and is not exposed as an MCP tool.

## Library

```ts
import { InPostConsumerClient } from "inpost-consumer-mcp";

const client = new InPostConsumerClient();
await client.sendSmsCode("+48123456789");
await client.confirmSmsCode("+48123456789", "123456");
const parcels = await client.listParcels({ statuses: ["ready_to_pickup"] });
```

## Develop

```bash
npm install
npm run gen   # optional: types from openapi/inpost-mobile.yml
npm run typecheck
npm run build
npm run smoke
```

OpenAPI under `openapi/inpost-mobile.yml` is vendored from inpost-cli’s swagger extract.

## License

MIT (independent of InPost). Not affiliated with InPost.
