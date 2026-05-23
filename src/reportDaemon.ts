#!/usr/bin/env node
import { startReportServer } from "./reportServer.js";

async function main(): Promise<void> {
  const host = process.env.REQABLE_MCP_REPORT_HOST ?? "127.0.0.1";
  const port = Number(process.env.REQABLE_MCP_REPORT_PORT ?? 9419);
  const captureId = process.env.REQABLE_MCP_REPORT_CAPTURE_ID ?? "reqable-report-live";
  const token = process.env.REQABLE_MCP_REPORT_TOKEN ?? "packetcapture";
  const maxBytes = Number(process.env.REQABLE_MCP_REPORT_MAX_BYTES ?? 25 * 1024 * 1024);
  const maxDecodedBytes = process.env.REQABLE_MCP_REPORT_MAX_DECODED_BYTES ? Number(process.env.REQABLE_MCP_REPORT_MAX_DECODED_BYTES) : undefined;
  const recentLimit = Number(process.env.REQABLE_MCP_REPORT_RECENT_LIMIT ?? 500);

  const status = await startReportServer({
    host,
    port,
    token,
    captureId,
    maxBytes,
    maxDecodedBytes,
    recentLimit,
  });

  console.error(`PacketCapture-MCP report server listening at ${status.receiverUrl}`);
  console.error(`captureId=${status.captureId}`);
  console.error(`ingest.har=${status.ingestUrls?.har}`);
  console.error(`ingest.bridge=${status.ingestUrls?.bridge}`);

  const shutdown = async () => {
    const { stopReportServer } = await import("./reportServer.js");
    await stopReportServer();
    process.exit(0);
  };

  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
