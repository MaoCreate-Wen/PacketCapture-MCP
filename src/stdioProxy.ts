#!/usr/bin/env node
import process from "node:process";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { startPacketCaptureDaemon } from "./daemonControl.js";
import { isTruthy } from "./safety.js";

const daemonUrl = new URL(process.env.PACKETCAPTURE_DAEMON_URL ?? "http://127.0.0.1:9430/mcp");
const transport = new StreamableHTTPClientTransport(daemonUrl);
const readBuffer = new ReadBuffer();

transport.onmessage = (message: JSONRPCMessage) => {
  process.stdout.write(serializeMessage(message));
};
transport.onerror = (error: Error) => {
  console.error(error instanceof Error ? error.message : String(error));
};
transport.onclose = () => {
  process.exit(0);
};

process.stdin.on("data", (chunk: Buffer) => {
  readBuffer.append(chunk);
  void drainInput();
});

process.stdin.on("error", (error) => {
  console.error(error instanceof Error ? error.message : String(error));
});

process.once("SIGINT", () => {
  void shutdown();
});

process.once("SIGTERM", () => {
  void shutdown();
});

if (shouldAutoStartDaemon(daemonUrl)) {
  await startPacketCaptureDaemon({
    host: daemonUrl.hostname,
    port: Number(daemonUrl.port || 9430),
    mcpPath: daemonUrl.pathname,
    startReportServer: true,
    waitMs: Number(process.env.PACKETCAPTURE_DAEMON_AUTOSTART_WAIT_MS ?? 8000),
    timeoutMs: Number(process.env.PACKETCAPTURE_DAEMON_HEALTH_TIMEOUT_MS ?? 1500),
  });
}

await transport.start();

async function drainInput(): Promise<void> {
  while (true) {
    const message = readBuffer.readMessage();
    if (!message) return;
    await transport.send(message);
  }
}

async function shutdown(): Promise<void> {
  await transport.close();
  process.exit(0);
}

function shouldAutoStartDaemon(url: URL): boolean {
  if (!isTruthy(process.env.PACKETCAPTURE_DAEMON_AUTOSTART ?? "1")) return false;
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
}
