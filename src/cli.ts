import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConsumerOptionsFromEnv } from "./mcp/config.js";
import { createMcpServer } from "./mcp/server.js";

async function main(): Promise<void> {
  const server = createMcpServer(loadConsumerOptionsFromEnv());
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
