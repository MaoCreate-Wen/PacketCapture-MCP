#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { analyzeCapture } from "./analyzer.js";
import { getPacketCaptureDaemonStatus, isPacketCaptureDaemonStarted, startPacketCaptureDaemon } from "./daemonControl.js";
import { startGuiServer } from "./guiServer.js";
import { buildHttpExchange } from "./httpMessages.js";
import { parseCaptureContent, parseCurlCapture } from "./parsers.js";
import { buildReplayRequest, replayHttpRequest, type ReplayRequestOptions, type ReplayRequestPlan, type ReplayResult } from "./replay.js";
import { ensureBridgeInbox, getBridgeConfig, getInboxStatus, getReqableBridgeHttpExchange, importReqableInbox, installReqableReportServerConfig, validateReqableBridge, writeReqableBridgeConfig, writeReqableBridgeScript } from "./reqableBridge.js";
import { inspectReqableInstall } from "./reqable.js";
import { clearReportServerCache, getRealtimeTrafficEvents, getReportServerStatus, startReportServer, stopReportServer, waitForRealtimeTraffic } from "./reportServer.js";
import { renderMarkdownReport } from "./report.js";
import { isTruthy, readUtf8FileLimited } from "./safety.js";
import { findSession, filterSessions, listSessionSummaries } from "./sessions.js";
import { clearCapture, getCapture, listCaptures, saveCapture } from "./store.js";
import type { HeaderMap, HttpSession } from "./types.js";

export function createPacketCaptureMcpServer(): McpServer {
  const server = new McpServer({
    name: "packetcapture-mcp",
    version: "0.1.0",
  });

const MAX_REPLAY_TIMEOUT_MS = 120_000;
const MAX_REPLAY_RESPONSE_BYTES = 10 * 1024 * 1024;
const HTTP_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const httpTokenSchema = z.string().regex(HTTP_TOKEN_PATTERN, "Expected a valid HTTP token.");
const httpUrlSchema = z.string()
  .url()
  .refine((value) => {
    try {
      const protocol = new URL(value).protocol;
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "Expected an absolute http(s) URL.");

const httpExchangeOutputSchema = {
  includeBodies: z.boolean().default(false).describe("Include request and response bodies, truncated by bodyLimit. Defaults to false to avoid expanding captured payloads."),
  bodyLimit: z.number().int().min(0).max(200000).default(8000).describe("Maximum body characters to return per request or response body."),
  fullBodies: z.boolean().default(false).describe("Return complete request and response bodies without bodyLimit truncation. Use only for trusted, size-bounded captures."),
  redactSensitive: z.boolean().default(true).describe("Redact sensitive headers, cookies, tokens, and secret-like values from returned messages."),
  includeRawText: z.boolean().default(false).describe("Include raw HTTP message text when available. Raw text obeys includeBodies, bodyLimit, and redactSensitive."),
};

const replayRequestInputSchema = {
  captureId: z.string().describe("Capture dataset ID."),
  sessionId: z.string().describe("Session ID, or the source-file index when available."),
  urlOverride: httpUrlSchema.optional().describe("Optional absolute http(s) URL to use instead of the captured request URL."),
  methodOverride: httpTokenSchema.optional().describe("Optional HTTP method token to use instead of the captured request method."),
  headerOverrides: z.record(httpTokenSchema, z.string()).default({}).describe("Request headers to add or replace in the replayed request."),
  removeHeaders: z.array(httpTokenSchema).default([]).describe("Request header names to remove from the replayed request."),
  bodyOverride: z.string().optional().describe("Optional request body to use instead of the captured request body."),
  includeSensitiveHeaders: z.boolean().default(false).describe("Include sensitive captured headers such as Cookie and Authorization. Defaults to false."),
  timeoutMs: z.number().int().min(1).max(MAX_REPLAY_TIMEOUT_MS).default(30000).describe("Request timeout in milliseconds."),
  maxResponseBytes: z.number().int().min(0).max(MAX_REPLAY_RESPONSE_BYTES).default(256000).describe("Maximum response body bytes to retain."),
  followRedirects: z.boolean().default(false).describe("Follow HTTP redirects while replaying the request. Defaults to false for safer replay."),
  allowOriginalUrl: z.boolean().default(false).describe("Allow execution against the captured original URL when urlOverride is not provided. Defaults to false."),
  allowPrivateNetwork: z.boolean().default(false).describe("Allow replay targets that are localhost, private, link-local, or otherwise non-public network addresses. Required for local test services."),
};

server.registerTool(
  "is_daemon_started",
  {
    title: "Is Daemon Started",
    description: "Quickly check whether the shared PacketCapture daemon is already reachable.",
    inputSchema: {
      host: z.string().optional().describe("Optional daemon host override. Defaults to the configured daemon host."),
      port: z.number().int().min(0).max(65535).optional().describe("Optional daemon port override. Defaults to 9430."),
      mcpPath: z.string().optional().describe("Optional daemon MCP path override. Defaults to /mcp."),
      timeoutMs: z.number().int().min(50).max(10000).default(1000).describe("Health check timeout in milliseconds."),
    },
  },
  async ({ host, port, mcpPath, timeoutMs }) => jsonResult(await isPacketCaptureDaemonStarted({ host, port, mcpPath, timeoutMs })),
);

server.registerTool(
  "get_daemon_status",
  {
    title: "Get Daemon Status",
    description: "Return the current health of the shared PacketCapture daemon and its MCP endpoint URL.",
    inputSchema: {
      host: z.string().optional().describe("Optional daemon host override. Defaults to the configured daemon host."),
      port: z.number().int().min(0).max(65535).optional().describe("Optional daemon port override. Defaults to 9430."),
      mcpPath: z.string().optional().describe("Optional daemon MCP path override. Defaults to /mcp."),
      timeoutMs: z.number().int().min(50).max(10000).default(1500).describe("Health check timeout in milliseconds."),
    },
  },
  async ({ host, port, mcpPath, timeoutMs }) => jsonResult(await getPacketCaptureDaemonStatus({ host, port, mcpPath, timeoutMs })),
);

server.registerTool(
  "start_daemon",
  {
    title: "Start Daemon",
    description: "Start or verify the shared PacketCapture daemon so multiple CLI clients can connect to one MCP backend.",
    inputSchema: {
      host: z.string().optional().describe("Optional daemon host override. Defaults to 127.0.0.1."),
      port: z.number().int().min(0).max(65535).optional().describe("Optional daemon port override. Defaults to 9430."),
      mcpPath: z.string().optional().describe("Optional daemon MCP path override. Defaults to /mcp."),
      timeoutMs: z.number().int().min(50).max(10000).default(1500).describe("Health check timeout in milliseconds."),
      waitMs: z.number().int().min(0).max(30000).default(8000).describe("How long to wait for the daemon to pass health check after launch."),
      startReportServer: z.boolean().default(true).describe("Start the shared Reqable report listener alongside the daemon."),
      reportHost: z.string().optional().describe("Optional Reqable report host override."),
      reportPort: z.number().int().min(0).max(65535).optional().describe("Optional Reqable report port override."),
      reportPath: z.string().optional().describe("Optional Reqable report receiver path override."),
      reportCaptureId: z.string().optional().describe("Optional capture ID for live report traffic."),
      reportRecentLimit: z.number().int().min(10).max(5000).optional().describe("Optional realtime event buffer size."),
      startGui: z.boolean().default(false).describe("Also start the local GUI server in the daemon process."),
      guiHost: z.string().optional().describe("Optional GUI host override."),
      guiPort: z.number().int().min(0).max(65535).optional().describe("Optional GUI port override."),
    },
  },
  async ({ host, port, mcpPath, timeoutMs, waitMs, startReportServer, reportHost, reportPort, reportPath, reportCaptureId, reportRecentLimit, startGui, guiHost, guiPort }) =>
    jsonResult(await startPacketCaptureDaemon({
      host,
      port,
      mcpPath,
      timeoutMs,
      waitMs,
      startReportServer,
      reportHost,
      reportPort,
      reportPath,
      reportCaptureId,
      reportRecentLimit,
      startGui,
      guiHost,
      guiPort,
    })),
);

server.registerTool(
  "inspect_reqable_install",
  {
    title: "Inspect Reqable Install",
    description: "Inspect the local Reqable install path and return capability hints for automated capture analysis. This does not start Reqable or change its configuration.",
    inputSchema: {
      installPath: z.string().optional().describe("Reqable install path. Defaults to C:\\Program Files\\Reqable on Windows."),
    },
  },
  async ({ installPath }) => jsonResult(await inspectReqableInstall(installPath)),
);

server.registerTool(
  "import_capture_file",
  {
    title: "Import Capture File",
    description: "Import a local HAR 1.2 file, Reqable/common JSON export, or cURL text file, then store it in MCP process memory for later analysis.",
    inputSchema: {
      path: z.string().describe("Local capture file path, such as a .har, .json, or .txt export from Reqable."),
      format: z.enum(["auto", "har", "json", "curl"]).default("auto").describe("Input format. Use auto to detect the format from the content."),
      captureId: z.string().optional().describe("Optional custom capture dataset ID."),
    },
  },
  async ({ path, format, captureId }) => {
    const content = await readUtf8FileLimited(path, { label: "Capture file" });
    const capture = saveCapture(parseCaptureContent(content, {
      source: path,
      format: format === "auto" ? undefined : format,
      datasetId: captureId,
    }));
    return jsonResult(summarizeCapture(capture));
  },
);

server.registerTool(
  "import_curl",
  {
    title: "Import cURL",
    description: "Import a cURL command copied from Reqable or a browser and create a single HTTP session capture.",
    inputSchema: {
      command: z.string().describe("Full cURL command text."),
      captureId: z.string().optional().describe("Optional custom capture dataset ID."),
    },
  },
  async ({ command, captureId }) => {
    const capture = saveCapture(parseCurlCapture(command, { datasetId: captureId }));
    return jsonResult(summarizeCapture(capture));
  },
);

server.registerTool(
  "start_reqable_bridge",
  {
    title: "Start Reqable Bridge",
    description: "Start the fixed local Reqable Report Server bridge and write Reqable's capture_report_server config so traffic can flow without a Python script.",
    inputSchema: {
      installPath: z.string().optional().describe("Reqable install path. Defaults to C:\\Program Files\\Reqable on Windows."),
      inboxDir: z.string().optional().describe("Optional shared inbox directory for bridge NDJSON events."),
      eventsFile: z.string().optional().describe("Optional NDJSON events file name. Defaults to events.ndjson."),
      host: z.string().default("127.0.0.1").describe("Local Report Server bind host."),
      port: z.number().int().min(0).max(65535).default(9419).describe("Local Report Server port. Defaults to fixed 9419."),
      path: z.string().default("/reqable/report/packetcapture").describe("Local Report Server receiver path."),
      captureId: z.string().default("reqable-report-live").describe("Capture ID used for Report Server sessions."),
      installReqableConfig: z.boolean().default(true).describe("Write Reqable's local capture_report_server config automatically."),
      reqableConfigDir: z.string().optional().describe("Optional Reqable config directory. Defaults to %APPDATA%\\Reqable\\config."),
      configPath: z.string().optional().describe("Optional script config output path for legacy script mode."),
      scriptPath: z.string().optional().describe("Optional bridge script output path for legacy script mode."),
      receiverUrl: z.string().optional().describe("Optional Report Server receiver URL override."),
      overwriteScript: z.boolean().default(false).describe("Also replace the legacy bridge Python script."),
      overwriteConfig: z.boolean().default(false).describe("Also replace the legacy bridge script config."),
    },
  },
  async ({ installPath, inboxDir, eventsFile, host, port, path, captureId, installReqableConfig: shouldInstallReqableConfig, reqableConfigDir, configPath, scriptPath, receiverUrl, overwriteScript, overwriteConfig }) => {
    const [install, inbox, reportServer] = await Promise.all([
      inspectReqableInstall(installPath),
      ensureBridgeInbox({ inboxDir, eventsFile, receiverUrl }),
      startReportServer({ host, port, path, captureId }),
    ]);
    const activeReceiverUrl = receiverUrl ?? reportServer.receiverUrl ?? reportServer.ingestUrls?.har;
    const shouldWriteLegacyConfig = overwriteConfig || Boolean(configPath);
    const [legacyConfig, legacyScript, installedReqableConfig] = await Promise.all([
      shouldWriteLegacyConfig ? writeReqableBridgeConfig({ inboxDir, eventsFile, scriptPath, configPath, receiverUrl: activeReceiverUrl, overwrite: overwriteConfig }) : Promise.resolve(undefined),
      overwriteScript ? writeReqableBridgeScript({ inboxDir, eventsFile, scriptPath, receiverUrl: reportServer.ingestUrls?.bridge, overwrite: true }) : Promise.resolve(undefined),
      shouldInstallReqableConfig ? installReqableReportServerConfig({ receiverUrl: activeReceiverUrl, reqableConfigDir }) : Promise.resolve(undefined),
    ]);
    return jsonResult({
      install: {
        installPath: install.installPath,
        exists: install.exists,
        executable: install.executable,
        executableExists: install.executableExists,
        capabilityClues: install.capabilityClues,
      },
      inbox,
      reportServer,
      reqableConfig: installedReqableConfig,
      legacyScript,
      legacyConfig,
      stableSource: reportServer.receiverUrl,
      nextSteps: [
        "Restart Reqable or reopen Tools > Report Server if the config page was already open.",
        `Ensure Reqable Report Server is enabled and points to ${activeReceiverUrl}.`,
        "Keep Reqable capture/proxy running and generate target traffic.",
        "Call wait_for_reqable_traffic or get_reqable_realtime_events to confirm packets are arriving.",
      ],
    });
  },
);

server.registerTool(
  "validate_reqable_bridge",
  {
    title: "Validate Reqable Bridge",
    description: "Verify that Reqable's Report Server bridge points at the MCP receiver. Legacy script and inbox checks are returned as optional diagnostics.",
    inputSchema: {
      inboxDir: z.string().optional().describe("Optional shared inbox directory for bridge NDJSON events."),
      eventsFile: z.string().optional().describe("Optional NDJSON events file name. Defaults to events.ndjson."),
      configPath: z.string().optional().describe("Optional bridge script config path. Defaults to scripts/reqable-scripts.config."),
      scriptPath: z.string().optional().describe("Optional bridge script path. Defaults to scripts/reqable-mcp-bridge.py."),
      receiverUrl: z.string().optional().describe("Optional receiver URL expected in the generated bridge script."),
    },
  },
  async ({ inboxDir, eventsFile, configPath, scriptPath, receiverUrl }) => jsonResult(await validateReqableBridge({ inboxDir, eventsFile, configPath, scriptPath, receiverUrl })),
);

server.registerTool(
  "prepare_reqable_automation",
  {
    title: "Prepare Reqable Automation",
    description: "Prepare the legacy Reqable Python script and NDJSON inbox bridge for setups that still need script-based capture export.",
    inputSchema: {
      installPath: z.string().optional().describe("Reqable install path. Defaults to C:\\Program Files\\Reqable on Windows."),
      inboxDir: z.string().optional().describe("Optional inbox directory for bridge NDJSON events."),
      eventsFile: z.string().optional().describe("Optional NDJSON events file name. Defaults to events.ndjson."),
      scriptPath: z.string().optional().describe("Optional output path for the Reqable Python bridge script."),
      receiverUrl: z.string().optional().describe("Optional realtime receiver URL from start_reqable_report_server ingestUrls.bridge."),
      overwriteScript: z.boolean().default(false).describe("Replace an existing bridge script at scriptPath."),
    },
  },
  async ({ installPath, inboxDir, eventsFile, scriptPath, receiverUrl, overwriteScript }) => {
    const [install, bridge] = await Promise.all([
      inspectReqableInstall(installPath),
      writeReqableBridgeScript({ inboxDir, eventsFile, scriptPath, receiverUrl, overwrite: overwriteScript }),
    ]);
    return jsonResult({
      install,
      bridge,
      workflow: [
        "Enable Reqable capture or proxy mode and load the generated Python bridge script.",
        "Generate traffic from the target app or browser.",
        "Call get_reqable_inbox_status to confirm that the NDJSON event file is growing.",
        "Call analyze_reqable_inbox to import the events and return security, privacy, and performance findings.",
        "Call generate_report when you need Markdown or JSON evidence output.",
      ],
    });
  },
);

server.registerTool(
  "run_reqable_automation_check",
  {
    title: "Run Reqable Automation Check",
    description: "Run a read-only orchestration check for live Report Server and legacy inbox automation, including readiness and next steps.",
    inputSchema: {
      installPath: z.string().optional().describe("Reqable install path. Defaults to C:\\Program Files\\Reqable on Windows."),
      inboxDir: z.string().optional().describe("Optional inbox directory for bridge NDJSON events."),
      eventsFile: z.string().optional().describe("Optional NDJSON events file name. Defaults to events.ndjson."),
    },
  },
  async ({ installPath, inboxDir, eventsFile }) => {
    const [install, bridgeConfig, inboxStatus] = await Promise.all([
      inspectReqableInstall(installPath),
      getBridgeConfig({ inboxDir, eventsFile }),
      getInboxStatus({ inboxDir, eventsFile }),
    ]);
    const activeBytes = inboxStatus.activeFile?.sizeBytes ?? 0;
    return jsonResult({
      install,
      bridgeConfig,
      inboxStatus,
      readiness: {
        reqableInstallFound: install.exists,
        inboxExists: inboxStatus.exists,
        activeEventsFileFound: inboxStatus.activeFile !== undefined,
        activeEventsFileHasData: activeBytes > 0,
        readyToAnalyze: activeBytes > 0,
      },
      recommendedWorkflow: [
        "Preferred live path: call start_reqable_bridge to start the fixed Report Server receiver and install Reqable's capture_report_server config.",
        "After reports arrive, call analyze_reqable_report_capture or analyze_capture with the returned captureId.",
        "Use prepare_reqable_automation only for legacy Python script and NDJSON inbox mode.",
        "Generate target app or browser traffic.",
        "Call wait_for_reqable_traffic or get_reqable_realtime_events until traffic arrives.",
        "Call generate_report for Markdown or JSON output when evidence needs to be shared.",
      ],
      nextSteps: buildReqableAutomationNextSteps(install.exists, inboxStatus.exists, inboxStatus.activeFile !== undefined, activeBytes),
    });
  },
);

server.registerTool(
  "start_reqable_report_server",
  {
    title: "Start Reqable Report Server",
    description: "Start a localhost HTTP receiver for Reqable Tools > Report Server. Reqable can POST HAR JSON or bridge payloads, and the server normalizes them into in-memory capture data.",
    inputSchema: {
      host: z.string().default("127.0.0.1").describe("Bind host for the receiver. Use 127.0.0.1 by default."),
      port: z.number().int().min(0).max(65535).default(9419).describe("Bind port. Use 0 to choose an available port automatically."),
      path: z.string().optional().describe("Receiver path. Defaults to /reqable/report/packetcapture."),
      token: z.string().optional().describe("Optional token used in the default receiver path."),
      captureId: z.string().default("reqable-report-live").describe("Capture ID used for imported Report Server sessions."),
      maxBytes: z.number().int().min(1024).max(200 * 1024 * 1024).default(25 * 1024 * 1024).describe("Maximum compressed request body size accepted per report."),
      maxDecodedBytes: z.number().int().min(1024).max(500 * 1024 * 1024).optional().describe("Maximum decoded report body size accepted after decompression. Defaults to maxBytes * 4."),
      recentLimit: z.number().int().min(10).max(5000).default(200).describe("Maximum number of realtime traffic events retained for polling."),
    },
  },
  async ({ host, port, path, token, captureId, maxBytes, maxDecodedBytes, recentLimit }) => jsonResult(await startReportServer({ host, port, path, token, captureId, maxBytes, maxDecodedBytes, recentLimit })),
);

server.registerTool(
  "get_reqable_report_server_status",
  {
    title: "Get Reqable Report Server Status",
    description: "Return the current status and receiverUrl for the local Reqable Report Server HAR receiver.",
    inputSchema: {},
  },
  async () => jsonResult(getReportServerStatus()),
);

server.registerTool(
  "stop_reqable_report_server",
  {
    title: "Stop Reqable Report Server",
    description: "Stop the local Reqable Report Server HAR receiver if it is running.",
    inputSchema: {},
  },
  async () => jsonResult(await stopReportServer()),
);

server.registerTool(
  "get_reqable_realtime_events",
  {
    title: "Get Reqable Realtime Events",
    description: "Return recently received Reqable traffic events after a sequence cursor. Use this to poll live traffic without re-reading the full capture.",
    inputSchema: {
      afterSequence: z.number().int().min(0).default(0).describe("Return events with sequence greater than this cursor."),
      limit: z.number().int().min(1).max(500).default(50).describe("Maximum number of realtime events to return."),
    },
  },
  async ({ afterSequence, limit }) => jsonResult(getRealtimeTrafficEvents({ afterSequence, limit })),
);

server.registerTool(
  "wait_for_reqable_traffic",
  {
    title: "Wait For Reqable Traffic",
    description: "Long-poll the live Reqable receiver until new traffic arrives after the sequence cursor or the timeout expires.",
    inputSchema: {
      afterSequence: z.number().int().min(0).default(0).describe("Wait for events with sequence greater than this cursor."),
      timeoutMs: z.number().int().min(0).max(120000).default(30000).describe("Maximum time to wait for new traffic."),
      limit: z.number().int().min(1).max(500).default(50).describe("Maximum number of realtime events to return."),
    },
  },
  async ({ afterSequence, timeoutMs, limit }) => jsonResult(await waitForRealtimeTraffic({ afterSequence, timeoutMs, limit })),
);

server.registerTool(
  "analyze_reqable_report_capture",
  {
    title: "Analyze Reqable Report Capture",
    description: "Analyze the live capture dataset populated by the local Reqable Report Server receiver.",
    inputSchema: {
      captureId: z.string().default("reqable-report-live").describe("Capture ID used when start_reqable_report_server was called."),
      maxFindings: z.number().int().min(1).max(500).default(200).describe("Maximum number of findings to return."),
    },
  },
  async ({ captureId, maxFindings }) => {
    const capture = getCapture(captureId);
    const analysis = analyzeCapture(capture);
    return jsonResult({ capture: summarizeCapture(capture), analysis: { ...analysis, findings: analysis.findings.slice(0, maxFindings) }, reportServer: getReportServerStatus() });
  },
);

server.registerTool(
  "get_reqable_bridge_config",
  {
    title: "Get Reqable Bridge Config",
    description: "Return the legacy inbox path, event file name, and script template path used for script-based Reqable bridge integration.",
    inputSchema: {
      inboxDir: z.string().optional().describe("Optional inbox directory. Defaults to the project reqable-inbox directory or REQABLE_MCP_INBOX."),
      eventsFile: z.string().optional().describe("Optional NDJSON event file name. Defaults to events.ndjson or REQABLE_MCP_EVENTS_FILE."),
      receiverUrl: z.string().optional().describe("Optional realtime receiver URL to include in generated bridge config."),
      ensure: z.boolean().default(true).describe("Create the inbox directory and an empty event file when missing."),
    },
  },
  async ({ inboxDir, eventsFile, receiverUrl, ensure }) => jsonResult(ensure ? await ensureBridgeInbox({ inboxDir, eventsFile, receiverUrl }) : await getBridgeConfig({ inboxDir, eventsFile, receiverUrl })),
);

server.registerTool(
  "get_reqable_inbox_status",
  {
    title: "Get Reqable Inbox Status",
    description: "Return NDJSON file status for the legacy Reqable script bridge inbox.",
    inputSchema: {
      inboxDir: z.string().optional().describe("Optional inbox directory for bridge NDJSON events."),
      eventsFile: z.string().optional().describe("Optional NDJSON events file name. Defaults to events.ndjson."),
    },
  },
  async ({ inboxDir, eventsFile }) => jsonResult(await getInboxStatus({ inboxDir, eventsFile })),
);

server.registerTool(
  "write_reqable_bridge_script",
  {
    title: "Write Reqable Bridge Script",
    description: "Write the legacy Reqable Python bridge script template and create the inbox used to store HTTP transactions as MCP-importable NDJSON.",
    inputSchema: {
      inboxDir: z.string().optional().describe("Optional inbox directory for bridge NDJSON events."),
      eventsFile: z.string().optional().describe("Optional NDJSON events file name. Defaults to events.ndjson."),
      scriptPath: z.string().optional().describe("Optional script output path. Defaults to scripts/reqable-mcp-bridge.py."),
      receiverUrl: z.string().optional().describe("Optional realtime receiver URL from start_reqable_report_server ingestUrls.bridge. It is also overridable at runtime with REQABLE_MCP_RECEIVER_URL."),
      overwrite: z.boolean().default(false).describe("Replace an existing script at scriptPath."),
    },
  },
  async ({ inboxDir, eventsFile, scriptPath, receiverUrl, overwrite }) => jsonResult(await writeReqableBridgeScript({ inboxDir, eventsFile, scriptPath, receiverUrl, overwrite })),
);

server.registerTool(
  "import_reqable_inbox",
  {
    title: "Import Reqable Inbox",
    description: "Import HTTP sessions from the NDJSON inbox written by the legacy Reqable Python bridge script. Optionally archive and clear the active file after import.",
    inputSchema: {
      inboxDir: z.string().optional().describe("Optional inbox directory for bridge NDJSON events."),
      eventsFile: z.string().optional().describe("Optional NDJSON events file name. Defaults to events.ndjson."),
      captureId: z.string().optional().describe("Optional custom capture dataset ID."),
      archive: z.boolean().default(false).describe("After a successful import, archive the active event file and create a new empty file."),
    },
  },
  async ({ inboxDir, eventsFile, captureId, archive }) => {
    const capture = saveCapture(await importReqableInbox({ inboxDir, eventsFile, captureId, archive }));
    return jsonResult(summarizeCapture(capture));
  },
);

server.registerTool(
  "list_captures",
  {
    title: "List Captures",
    description: "List capture datasets imported into the current MCP server process.",
    inputSchema: {},
  },
  async () => jsonResult({ captures: listCaptures() }),
);

server.registerTool(
  "list_sessions",
  {
    title: "List Sessions",
    description: "List paginated HTTP session summaries from a capture dataset, with optional host, method, status class, and keyword filters.",
    inputSchema: {
      captureId: z.string().describe("Capture ID returned by import_capture_file, import_curl, import_reqable_inbox, or analyze_reqable_inbox."),
      offset: z.number().int().min(0).default(0).describe("Zero-based result offset."),
      limit: z.number().int().min(1).max(200).default(50).describe("Maximum number of sessions to return."),
      host: z.string().optional().describe("Filter sessions by request host."),
      method: z.string().optional().describe("Filter sessions by HTTP method."),
      statusClass: z.enum(["1xx", "2xx", "3xx", "4xx", "5xx", "unknown"]).optional().describe("Filter sessions by response status class."),
      keyword: z.string().optional().describe("Search URLs, request headers, response headers, request bodies, and response bodies."),
    },
  },
  async ({ captureId, offset, limit, host, method, statusClass, keyword }) => {
    const capture = getCapture(captureId);
    const sessions = filterSessions(capture.sessions, { host, method, statusClass, keyword });
    return jsonResult(listSessionSummaries(sessions, offset, limit));
  },
);

server.registerTool(
  "get_session",
  {
    title: "Get Session",
    description: "Return details for one HTTP session. Bodies are omitted by default to avoid sending large payloads into context.",
    inputSchema: {
      captureId: z.string().describe("Capture dataset ID."),
      sessionId: z.string().describe("Session ID, or the source-file index when available."),
      includeBodies: z.boolean().default(false).describe("Include request and response bodies, truncated by bodyLimit."),
      bodyLimit: z.number().int().min(0).max(200000).default(8000).describe("Maximum body characters to return per request or response body."),
      fullBodies: z.boolean().default(false).describe("Return complete request and response bodies without bodyLimit truncation."),
      redactSensitive: z.boolean().default(true).describe("Redact sensitive headers and body fields. Defaults to true."),
    },
  },
  async ({ captureId, sessionId, includeBodies, bodyLimit, fullBodies, redactSensitive }) => {
    const session = findSession(getCapture(captureId).sessions, sessionId);
    return jsonResult({ session: formatSessionForOutput(session, { includeBodies, bodyLimit, fullBodies, redactSensitive }) });
  },
);

server.registerTool(
  "get_http_exchange",
  {
    title: "Get HTTP Exchange",
    description: "Return one complete HTTP request and response exchange by captureId and sessionId. Bodies and raw text are omitted by default.",
    inputSchema: {
      captureId: z.string().describe("Capture dataset ID."),
      sessionId: z.string().describe("Session ID, or the source-file index when available."),
      ...httpExchangeOutputSchema,
    },
  },
  async ({ captureId, sessionId, includeBodies, bodyLimit, fullBodies, redactSensitive, includeRawText }) => {
    const capture = getCapture(captureId);
    const session = findSession(capture.sessions, sessionId);
    return jsonResult({
      capture: summarizeCapture(capture),
      exchange: buildHttpExchange(session, { includeBodies, bodyLimit, fullBodies, redactSensitive, includeRawText }),
    });
  },
);

server.registerTool(
  "build_replay_request",
  {
    title: "Build Replay Request",
    description: "Build a sanitized replay request plan for one captured HTTP session without sending network traffic.",
    inputSchema: replayRequestInputSchema,
  },
  async ({
    captureId,
    sessionId,
    urlOverride,
    methodOverride,
    headerOverrides,
    removeHeaders,
    bodyOverride,
    includeSensitiveHeaders,
    timeoutMs,
    maxResponseBytes,
    followRedirects,
    allowOriginalUrl,
    allowPrivateNetwork,
  }) => {
    const capture = getCapture(captureId);
    const session = findSession(capture.sessions, sessionId);
    const replayOptions = {
      urlOverride,
      methodOverride,
      headerOverrides,
      removeHeaders,
      bodyOverride,
      includeSensitiveHeaders,
      timeoutMs,
      maxResponseBytes,
      followRedirects,
      allowOriginalUrl,
      allowPrivateNetwork,
    };
    const plan = await buildReplayPlan(session, replayOptions);
    return jsonResult({
      capture: summarizeCapture(capture),
      session: summarizeSession(session),
      plan,
    });
  },
);

server.registerTool(
  "replay_http_request",
  {
    title: "Replay HTTP Request",
    description: "Replay one captured HTTP request. This tool only sends network traffic when execute is explicitly true.",
    inputSchema: {
      ...replayRequestInputSchema,
      execute: z.boolean().default(false).describe("Must be true to send the replayed HTTP request. When false, only the replay plan and warning are returned."),
    },
  },
  async ({
    captureId,
    sessionId,
    urlOverride,
    methodOverride,
    headerOverrides,
    removeHeaders,
    bodyOverride,
    includeSensitiveHeaders,
    timeoutMs,
    maxResponseBytes,
    followRedirects,
    allowOriginalUrl,
    allowPrivateNetwork,
    execute,
  }) => {
    const capture = getCapture(captureId);
    const session = findSession(capture.sessions, sessionId);
    const replayOptions = {
      urlOverride,
      methodOverride,
      headerOverrides,
      removeHeaders,
      bodyOverride,
      includeSensitiveHeaders,
      timeoutMs,
      maxResponseBytes,
      followRedirects,
      allowOriginalUrl,
      allowPrivateNetwork,
    };
    const plan = await buildReplayPlan(session, replayOptions);
    const base = {
      capture: summarizeCapture(capture),
      session: summarizeSession(session),
      plan,
    };

    if (!execute) {
      return jsonResult({
        ...base,
        warning: "No request was sent. Pass execute: true to replay this HTTP request.",
      });
    }

    const result = await executeReplayPlan(session, replayOptions);
    return jsonResult({ ...base, result });
  },
);

server.registerTool(
  "search_http_exchanges",
  {
    title: "Search HTTP Exchanges",
    description: "Search HTTP exchanges by keyword, host, status, body text, or header text and return matching session summaries. Bodies and raw text are omitted by default.",
    inputSchema: {
      captureId: z.string().describe("Capture dataset ID."),
      offset: z.number().int().min(0).default(0).describe("Zero-based result offset."),
      limit: z.number().int().min(1).max(100).default(50).describe("Maximum number of matching sessions to return."),
      keyword: z.string().optional().describe("Search URLs, request headers, response headers, request bodies, and response bodies."),
      host: z.string().optional().describe("Filter sessions by request host."),
      method: z.string().optional().describe("Filter sessions by HTTP method."),
      status: z.number().int().min(100).max(599).optional().describe("Filter sessions by exact HTTP response status code."),
      statusClass: z.enum(["1xx", "2xx", "3xx", "4xx", "5xx", "unknown"]).optional().describe("Filter sessions by response status class."),
      body: z.string().optional().describe("Search only request and response body text."),
      header: z.string().optional().describe("Search only request and response header names and values."),
      ...httpExchangeOutputSchema,
    },
  },
  async ({ captureId, offset, limit, keyword, host, method, status, statusClass, body, header, includeBodies, bodyLimit, fullBodies, redactSensitive, includeRawText }) => {
    const capture = getCapture(captureId);
    const baseMatches = filterSessions(capture.sessions, { host, method, statusClass, keyword });
    const matches = baseMatches.filter((session) => {
      if (status !== undefined && session.status !== status) return false;
      if (body && !containsText([session.requestBody, session.responseBody], body)) return false;
      if (header && !containsText([headersToSearchText(session.requestHeaders), headersToSearchText(session.responseHeaders)], header)) return false;
      return true;
    });
    const page = listSessionSummaries(matches, offset, limit);
    const pageSessions = matches.slice(page.offset, page.offset + page.limit);
    const includeExchange = includeBodies || includeRawText;

    return jsonResult({
      capture: summarizeCapture(capture),
      query: { keyword, host, method, status, statusClass, body, header },
      total: page.total,
      offset: page.offset,
      limit: page.limit,
      sessions: page.sessions.map((session, index) => ({
        ...session,
        match: buildSearchMatchSummary(pageSessions[index], { keyword, body, header }),
        ...(includeExchange ? { exchange: buildHttpExchange(pageSessions[index], { includeBodies, bodyLimit, fullBodies, redactSensitive, includeRawText }) } : {}),
      })),
    });
  },
);

server.registerTool(
  "analyze_http_exchange",
  {
    title: "Analyze HTTP Exchange",
    description: "Analyze one HTTP exchange and return the single-session findings with a request and response message summary. Bodies and raw text are omitted by default.",
    inputSchema: {
      captureId: z.string().describe("Capture dataset ID."),
      sessionId: z.string().describe("Session ID, or the source-file index when available."),
      maxFindings: z.number().int().min(1).max(100).default(50).describe("Maximum number of findings to return for this exchange."),
      ...httpExchangeOutputSchema,
    },
  },
  async ({ captureId, sessionId, maxFindings, includeBodies, bodyLimit, fullBodies, redactSensitive, includeRawText }) => {
    const capture = getCapture(captureId);
    const session = findSession(capture.sessions, sessionId);
    const analysis = analyzeCapture({
      ...capture,
      sessionCount: 1,
      sessions: [session],
      metadata: { ...capture.metadata, analyzedSessionId: session.id },
    });
    return jsonResult({
      capture: summarizeCapture(capture),
      session: listSessionSummaries([session], 0, 1).sessions[0],
      exchange: buildHttpExchange(session, { includeBodies, bodyLimit, fullBodies, redactSensitive, includeRawText }),
      analysis: { ...analysis, findings: analysis.findings.slice(0, maxFindings) },
    });
  },
);

server.registerTool(
  "get_reqable_bridge_http_exchange",
  {
    title: "Get Reqable Bridge HTTP Exchange",
    description: "Import the Reqable bridge inbox when needed and return one complete request and response exchange.",
    inputSchema: {
      sessionId: z.string().describe("Session ID, or the source-file index, from the Reqable bridge capture."),
      captureId: z.string().default("reqable-inbox-live").describe("Bridge capture ID to reuse or create from the shared inbox."),
      inboxDir: z.string().optional().describe("Optional shared inbox directory for bridge NDJSON events."),
      eventsFile: z.string().optional().describe("Optional NDJSON events file name. Defaults to events.ndjson."),
      includeBodies: z.boolean().default(true).describe("Include request and response bodies. Defaults to true for bridge packet inspection."),
      bodyLimit: z.number().int().min(0).max(200000).default(8000).describe("Maximum body characters when fullBodies is false."),
      fullBodies: z.boolean().default(true).describe("Return complete request and response bodies without bodyLimit truncation."),
      redactSensitive: z.boolean().default(true).describe("Redact sensitive headers, cookies, tokens, and secret-like values."),
      includeRawText: z.boolean().default(true).describe("Include raw HTTP request and response message text."),
    },
  },
  async ({ sessionId, captureId, inboxDir, eventsFile, includeBodies, bodyLimit, fullBodies, redactSensitive, includeRawText }) => jsonResult(await getReqableBridgeHttpExchange({
    sessionId,
    captureId,
    inboxDir,
    eventsFile,
    includeBodies,
    bodyLimit,
    fullBodies,
    redactSensitive,
    includeRawText,
  })),
);

server.registerTool(
  "analyze_reqable_inbox",
  {
    title: "Analyze Reqable Inbox",
    description: "Import Reqable bridge NDJSON, save it in memory, and return automated analysis results for the legacy inbox mode. Optionally archive the active event file.",
    inputSchema: {
      inboxDir: z.string().optional().describe("Optional inbox directory for bridge NDJSON events."),
      eventsFile: z.string().optional().describe("Optional NDJSON events file name. Defaults to events.ndjson."),
      captureId: z.string().optional().describe("Optional custom capture dataset ID."),
      archive: z.boolean().default(false).describe("After a successful import, archive the active event file and create a new empty file."),
      maxFindings: z.number().int().min(1).max(500).default(200).describe("Maximum number of findings to return."),
    },
  },
  async ({ inboxDir, eventsFile, captureId, archive, maxFindings }) => {
    const capture = saveCapture(await importReqableInbox({ inboxDir, eventsFile, captureId, archive }));
    const analysis = analyzeCapture(capture);
    return jsonResult({ capture: summarizeCapture(capture), analysis: { ...analysis, findings: analysis.findings.slice(0, maxFindings) } });
  },
);

server.registerTool(
  "analyze_capture",
  {
    title: "Analyze Capture",
    description: "Run automated statistics and built-in security, privacy, and performance checks for an imported capture dataset.",
    inputSchema: {
      captureId: z.string().describe("Capture dataset ID."),
      maxFindings: z.number().int().min(1).max(500).default(200).describe("Maximum number of findings to return."),
    },
  },
  async ({ captureId, maxFindings }) => {
    const analysis = analyzeCapture(getCapture(captureId));
    return jsonResult({ ...analysis, findings: analysis.findings.slice(0, maxFindings) });
  },
);

server.registerTool(
  "generate_report",
  {
    title: "Generate Report",
    description: "Generate a Markdown or JSON report for an imported capture dataset.",
    inputSchema: {
      captureId: z.string().describe("Capture dataset ID."),
      format: z.enum(["markdown", "json"]).default("markdown").describe("Report output format."),
    },
  },
  async ({ captureId, format }) => {
    const capture = getCapture(captureId);
    const analysis = analyzeCapture(capture);
    if (format === "json") return jsonResult({ capture: summarizeCapture(capture), analysis });
    return textResult(renderMarkdownReport(capture, analysis));
  },
);

server.registerTool(
  "clear_capture",
  {
    title: "Clear Capture",
    description: "Remove one capture dataset, or all capture datasets, from MCP server memory.",
    inputSchema: {
      captureId: z.string().optional().describe("Capture dataset ID. Omit this to clear every imported dataset."),
    },
  },
  async ({ captureId }) => jsonResult(clearCapture(captureId)),
);

server.registerTool(
  "clear_packet_cache",
  {
    title: "Clear Packet Cache",
    description: "Clear useless in-memory packet data. By default this clears the live Reqable Report Server capture, recent realtime event cache, and counters while keeping the listener running.",
    inputSchema: {
      captureId: z.string().optional().describe("Capture dataset ID to remove from MCP memory. Defaults to the active Reqable Report Server capture ID when available."),
      clearStoredCapture: z.boolean().default(true).describe("Remove the stored capture dataset from MCP memory."),
      clearRecentEvents: z.boolean().default(true).describe("Clear recent realtime packet events kept for polling."),
      resetCounters: z.boolean().default(true).describe("Reset Report Server counters such as receivedReports and sequence. The listener keeps running."),
      clearAllCaptures: z.boolean().default(false).describe("Also clear every stored capture dataset. Use carefully; this does not delete Reqable files on disk."),
    },
  },
  async ({ captureId, clearStoredCapture, clearRecentEvents, resetCounters, clearAllCaptures }) => {
    const reportServer = clearReportServerCache({
      captureId,
      clearStoredCapture: clearAllCaptures ? false : clearStoredCapture,
      clearRecentEvents,
      resetCounters,
    });
    const allCaptures = clearAllCaptures ? clearCapture() : { cleared: 0 };
    return jsonResult({
      reportServer,
      allCaptures,
      notes: [
        "Only MCP process memory was cleared.",
        "Reqable capture files and exported HAR/JSON files on disk were not deleted.",
        "The Report Server listener remains running when it was running before cleanup.",
      ],
    });
  },
);

  return server;
}

async function main(): Promise<void> {
  if (isGuiEnabled()) {
    const gui = await startGuiServer();
    console.error(`PacketCapture-MCP GUI listening at ${gui.url}`);
  }
  const server = createPacketCaptureMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}

function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function isGuiEnabled(): boolean {
  const value = process.env.PACKETCAPTURE_GUI ?? process.env.PACKETCAPTURE_CONSOLE;
  return isTruthy(value);
}

function textResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
  };
}

function summarizeCapture(capture: ReturnType<typeof getCapture>) {
  return {
    id: capture.id,
    source: capture.source,
    format: capture.format,
    importedAt: capture.importedAt,
    sessionCount: capture.sessionCount,
    metadata: capture.metadata,
  };
}

function summarizeSession(session: HttpSession) {
  return listSessionSummaries([session], 0, 1).sessions[0];
}

async function buildReplayPlan(session: HttpSession, options: ReplayRequestOptions): Promise<ReplayRequestPlan> {
  return await buildReplayRequest(session, options);
}

async function executeReplayPlan(session: HttpSession, options: ReplayRequestOptions): Promise<ReplayResult> {
  return await replayHttpRequest(session, options);
}

function buildReqableAutomationNextSteps(reqableInstallFound: boolean, inboxExists: boolean, activeEventsFileFound: boolean, activeBytes: number): string[] {
  if (!reqableInstallFound) {
    return [
      "Verify the Reqable install path or install Reqable before relying on live capture automation.",
      "You can still import existing HAR, JSON, or cURL exports with import_capture_file or import_curl.",
    ];
  }

  if (!inboxExists || !activeEventsFileFound) {
    return [
      "Call start_reqable_bridge for the default no-script Report Server bridge.",
      "Use prepare_reqable_automation only if you intentionally need legacy NDJSON script mode.",
    ];
  }

  if (activeBytes <= 0) {
    return [
      "The inbox is ready, but no captured events are present yet.",
      "For default live capture, call start_reqable_bridge and generate target traffic through Reqable.",
      "Call get_reqable_inbox_status again to confirm that the active NDJSON file is growing.",
    ];
  }

  return [
    "The active Reqable bridge event file has data.",
    "Call analyze_reqable_inbox to import the events and run automated findings.",
    "Call generate_report when you need a Markdown or JSON report.",
  ];
}

function formatSessionForOutput(
  session: HttpSession,
  options: { includeBodies: boolean; bodyLimit: number; fullBodies: boolean; redactSensitive: boolean },
): Omit<HttpSession, "requestBody" | "responseBody"> & { requestBody?: string; responseBody?: string } {
  const exchange = buildHttpExchange(session, {
    includeBodies: options.includeBodies,
    bodyLimit: options.bodyLimit,
    fullBodies: options.fullBodies,
    redactSensitive: options.redactSensitive,
  });
  const { requestBody: _requestBody, responseBody: _responseBody, ...summary } = session;
  return {
    ...summary,
    requestHeaders: exchange.request.headers,
    responseHeaders: exchange.response.headers,
    ...(options.includeBodies ? {
      requestBody: exchange.request.body,
      responseBody: exchange.response.body,
    } : {}),
  };
}

function containsText(values: Array<string | undefined>, keyword: string): boolean {
  const needle = keyword.toLowerCase();
  return values.some((value) => value?.toLowerCase().includes(needle));
}

function headersToSearchText(headers: HeaderMap): string {
  return Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

function buildSearchMatchSummary(session: HttpSession, query: { keyword?: string; body?: string; header?: string }) {
  return {
    keyword: query.keyword ? {
      url: containsText([session.url], query.keyword),
      requestHeaders: containsText([headersToSearchText(session.requestHeaders)], query.keyword),
      responseHeaders: containsText([headersToSearchText(session.responseHeaders)], query.keyword),
      requestBody: containsText([session.requestBody], query.keyword),
      responseBody: containsText([session.responseBody], query.keyword),
    } : undefined,
    body: query.body ? {
      requestBody: containsText([session.requestBody], query.body),
      responseBody: containsText([session.responseBody], query.body),
    } : undefined,
    header: query.header ? {
      requestHeaders: containsText([headersToSearchText(session.requestHeaders)], query.header),
      responseHeaders: containsText([headersToSearchText(session.responseHeaders)], query.header),
    } : undefined,
  };
}
