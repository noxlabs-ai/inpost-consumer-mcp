import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InPostConsumerClient, type ConsumerClientOptions } from "../client/client.js";
import { registerTools } from "./tools.js";

export function createMcpServer(
  clientOrOpts: InPostConsumerClient | ConsumerClientOptions = {},
): McpServer {
  const client =
    clientOrOpts instanceof InPostConsumerClient
      ? clientOrOpts
      : new InPostConsumerClient(clientOrOpts);

  const server = new McpServer({
    name: "inpost-consumer-mcp",
    version: "0.1.0",
  });
  registerTools(server, client);
  return server;
}
