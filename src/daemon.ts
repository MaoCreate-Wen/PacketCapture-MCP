#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createPacketCaptureMcpServer } from "./index.js";
import { startReportServer } from "./reportServer.js";
import { isTruthy } from "./safety.js";
import { startGuiServer } from "./guiServer.js";

const DEFAULT_DAEMON_HOST = "127.0.0.1";
const DEFAULT_DAEMON_PORT = 9430;
const DEFAULT_MCP_PATH = "/mcp";
const DEFAULT_REPORT_RETRY_MS = 3000;
const transports = new Map<string, StreamableHTTPServerTransport>();

process.env.PACKETCAPTURE_DAEMON_PROCESS = "1";

async function main(): Promise<void> {
  const host = process.env.PACKETCAPTURE_DAEMON_HOST ?? DEFAULT_DAEMON_HOST;
  const port = Number(process.env.PACKETCAPTURE_DAEMON_PORT ?? DEFAULT_DAEMON_PORT);
  const mcpPath = normalizePath(process.env.PACKETCAPTURE_DAEMON_MCP_PATH ?? DEFAULT_MCP_PATH);

  if (isTruthy(process.env.PACKETCAPTURE_DAEMON_START_REPORT ?? "1")) startReportServerWithRetry();

  if (isTruthy(process.env.PACKETCAPTURE_GUI ?? "0")) {
    const gui = await startGuiServer();
    console.error(`PacketCapture-MCP GUI listening at ${gui.url}`);
  }

  const server = createServer((request, response) => {
    void handleRequest(request, response, mcpPath);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  console.error(`PacketCapture-MCP daemon MCP endpoint listening at http://${host}:${port}${mcpPath}`);
}

function isAddressInUse(error: unknown): boolean {
  return error instanceof Error && (error as Error & { code?: string }).code === "EADDRINUSE";
}

function startReportServerWithRetry(): void {
  const retryMs = Number(process.env.PACKETCAPTURE_DAEMON_REPORT_RETRY_MS ?? DEFAULT_REPORT_RETRY_MS);
  let retryTimer: NodeJS.Timeout | undefined;

  const attempt = async () => {
    try {
      const report = await startReportServer({
        host: process.env.REQABLE_MCP_REPORT_HOST ?? "127.0.0.1",
        port: Number(process.env.REQABLE_MCP_REPORT_PORT ?? 9419),
        path: process.env.REQABLE_MCP_REPORT_PATH,
        captureId: process.env.REQABLE_MCP_REPORT_CAPTURE_ID ?? "reqable-report-live",
        recentLimit: Number(process.env.REQABLE_MCP_REPORT_RECENT_LIMIT ?? 500),
      });
      console.error(`PacketCapture-MCP report receiver listening at ${report.receiverUrl}`);
    } catch (error) {
      if (!isAddressInUse(error)) {
        console.error(error instanceof Error ? error.stack ?? error.message : String(error));
        return;
      }

      console.error(`PacketCapture-MCP report receiver port is already in use; retrying in ${retryMs}ms.`);
      retryTimer = setTimeout(attempt, retryMs);
      retryTimer.unref();
    }
  };

  void attempt();
}

async function handleRequest(request: IncomingMessage, response: ServerResponse, mcpPath: string): Promise<void> {
  try {
    const path = requestPath(request.url);
    if (path === "/health" && request.method === "GET") {
      writeJson(response, 200, { ok: true, name: "packetcapture-mcp-daemon" });
      return;
    }

    if (path !== mcpPath) {
      writeJson(response, 404, { error: "Not found." });
      return;
    }

    const sessionId = headerText(request.headers["mcp-session-id"]);
    let transport = sessionId ? transports.get(sessionId) : undefined;
    const body = request.method === "POST" ? await readJsonBody(request) : undefined;

    if (!transport) {
      if (request.method !== "POST" || !isInitializeRequest(body)) {
        writeJson(response, 400, {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Bad Request: initialize first or provide a valid mcp-session-id." },
          id: null,
        });
        return;
      }

      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          if (transport) transports.set(newSessionId, transport);
        },
      });
      transport.onclose = () => {
        const currentSessionId = transport?.sessionId;
        if (currentSessionId) transports.delete(currentSessionId);
      };

      await createPacketCaptureMcpServer().connect(transport);
    }

    await transport.handleRequest(request, response, body);
  } catch (error) {
    if (!response.headersSent) {
      writeJson(response, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        id: null,
      });
    }
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : undefined;
}

function requestPath(url: string | undefined): string {
  if (!url) return "/";
  try {
    return new URL(url, "http://localhost").pathname;
  } catch {
    return url.split("?")[0] || "/";
  }
}

function normalizePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return DEFAULT_MCP_PATH;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function headerText(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function writeJson(response: ServerResponse, statusCode: number, value: unknown): void {
  const text = JSON.stringify(value, null, 2);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
