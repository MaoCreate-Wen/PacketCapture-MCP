import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isTruthy } from "./safety.js";

const DEFAULT_DAEMON_HOST = "127.0.0.1";
const DEFAULT_DAEMON_PORT = 9430;
const DEFAULT_MCP_PATH = "/mcp";
const DEFAULT_HEALTH_TIMEOUT_MS = 1500;
const DEFAULT_START_TIMEOUT_MS = 8000;

export interface DaemonStatusOptions {
  host?: string;
  port?: number;
  mcpPath?: string;
  timeoutMs?: number;
}

export interface StartDaemonOptions extends DaemonStatusOptions {
  startReportServer?: boolean;
  reportHost?: string;
  reportPort?: number;
  reportPath?: string;
  reportCaptureId?: string;
  reportRecentLimit?: number;
  startGui?: boolean;
  guiHost?: string;
  guiPort?: number;
  env?: Record<string, string>;
  waitMs?: number;
}

export interface DaemonStatus {
  running: boolean;
  daemonUrl: string;
  healthUrl: string;
  host: string;
  port: number;
  mcpPath: string;
  checkedAt: string;
  statusCode?: number;
  response?: unknown;
  error?: string;
  currentProcessIsDaemon: boolean;
}

export interface DaemonStartedResult {
  started: boolean;
  daemonUrl: string;
  healthUrl: string;
  host: string;
  port: number;
  mcpPath: string;
  checkedAt: string;
  currentProcessIsDaemon: boolean;
}

export interface StartDaemonResult {
  started: boolean;
  alreadyRunning: boolean;
  pid?: number;
  command?: string;
  args?: string[];
  cwd?: string;
  env: Record<string, string>;
  status: DaemonStatus;
  notes: string[];
}

export async function getPacketCaptureDaemonStatus(options: DaemonStatusOptions = {}): Promise<DaemonStatus> {
  const host = options.host ?? process.env.PACKETCAPTURE_DAEMON_HOST ?? DEFAULT_DAEMON_HOST;
  const port = Number(options.port ?? process.env.PACKETCAPTURE_DAEMON_PORT ?? DEFAULT_DAEMON_PORT);
  const mcpPath = normalizePath(options.mcpPath ?? process.env.PACKETCAPTURE_DAEMON_MCP_PATH ?? DEFAULT_MCP_PATH);
  const daemonUrl = `http://${host}:${port}${mcpPath}`;
  const healthUrl = `http://${host}:${port}/health`;
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS);

  try {
    const response = await fetchWithTimeout(healthUrl, timeoutMs);
    const body = await readJsonSafely(response);
    return {
      running: response.ok,
      daemonUrl,
      healthUrl,
      host,
      port,
      mcpPath,
      checkedAt: new Date().toISOString(),
      statusCode: response.status,
      response: body,
      currentProcessIsDaemon: isCurrentProcessDaemon(),
    };
  } catch (error) {
    return {
      running: false,
      daemonUrl,
      healthUrl,
      host,
      port,
      mcpPath,
      checkedAt: new Date().toISOString(),
      error: formatError(error),
      currentProcessIsDaemon: isCurrentProcessDaemon(),
    };
  }
}

export async function isPacketCaptureDaemonStarted(options: DaemonStatusOptions = {}): Promise<DaemonStartedResult> {
  const status = await getPacketCaptureDaemonStatus(options);
  return {
    started: status.running,
    daemonUrl: status.daemonUrl,
    healthUrl: status.healthUrl,
    host: status.host,
    port: status.port,
    mcpPath: status.mcpPath,
    checkedAt: status.checkedAt,
    currentProcessIsDaemon: status.currentProcessIsDaemon,
  };
}

export async function startPacketCaptureDaemon(options: StartDaemonOptions = {}): Promise<StartDaemonResult> {
  const initialStatus = await getPacketCaptureDaemonStatus(options);
  if (initialStatus.running) {
    return {
      started: false,
      alreadyRunning: true,
      env: {},
      status: initialStatus,
      notes: ["Daemon is already reachable; no new process was started."],
    };
  }

  if (isCurrentProcessDaemon()) {
    return {
      started: false,
      alreadyRunning: true,
      env: {},
      status: {
        ...initialStatus,
        running: true,
        response: initialStatus.response ?? { ok: true, name: "packetcapture-mcp-daemon", currentProcess: true },
      },
      notes: ["This MCP request is already being served by the daemon process."],
    };
  }

  const host = options.host ?? process.env.PACKETCAPTURE_DAEMON_HOST ?? DEFAULT_DAEMON_HOST;
  const port = Number(options.port ?? process.env.PACKETCAPTURE_DAEMON_PORT ?? DEFAULT_DAEMON_PORT);
  const mcpPath = normalizePath(options.mcpPath ?? process.env.PACKETCAPTURE_DAEMON_MCP_PATH ?? DEFAULT_MCP_PATH);
  const launch = buildDaemonLaunch();
  const env = buildDaemonEnv(options, host, port, mcpPath);

  const child = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      ...env,
    },
  });
  child.unref();

  const status = await waitForDaemonStatus({
    host,
    port,
    mcpPath,
    timeoutMs: options.timeoutMs,
  }, Number(options.waitMs ?? DEFAULT_START_TIMEOUT_MS));

  return {
    started: true,
    alreadyRunning: false,
    pid: child.pid,
    command: launch.command,
    args: launch.args,
    cwd: launch.cwd,
    env,
    status,
    notes: status.running
      ? ["Daemon process was started and passed health check."]
      : ["Daemon process was started, but health check did not pass before the wait timeout. Check process logs or call get_daemon_status again."],
  };
}

async function waitForDaemonStatus(options: DaemonStatusOptions, waitMs: number): Promise<DaemonStatus> {
  const deadline = Date.now() + Math.max(0, waitMs);
  let lastStatus = await getPacketCaptureDaemonStatus(options);
  while (!lastStatus.running && Date.now() < deadline) {
    await delay(250);
    lastStatus = await getPacketCaptureDaemonStatus(options);
  }
  return lastStatus;
}

function buildDaemonEnv(options: StartDaemonOptions, host: string, port: number, mcpPath: string): Record<string, string> {
  return compactEnv({
    PACKETCAPTURE_DAEMON_PROCESS: "1",
    PACKETCAPTURE_DAEMON_HOST: host,
    PACKETCAPTURE_DAEMON_PORT: String(port),
    PACKETCAPTURE_DAEMON_MCP_PATH: mcpPath,
    PACKETCAPTURE_DAEMON_START_REPORT: boolEnv(options.startReportServer, process.env.PACKETCAPTURE_DAEMON_START_REPORT ?? "1"),
    REQABLE_MCP_REPORT_HOST: options.reportHost,
    REQABLE_MCP_REPORT_PORT: options.reportPort === undefined ? undefined : String(options.reportPort),
    REQABLE_MCP_REPORT_PATH: options.reportPath,
    REQABLE_MCP_REPORT_CAPTURE_ID: options.reportCaptureId,
    REQABLE_MCP_REPORT_RECENT_LIMIT: options.reportRecentLimit === undefined ? undefined : String(options.reportRecentLimit),
    PACKETCAPTURE_GUI: boolEnv(options.startGui, process.env.PACKETCAPTURE_GUI ?? "0"),
    PACKETCAPTURE_GUI_HOST: options.guiHost,
    PACKETCAPTURE_GUI_PORT: options.guiPort === undefined ? undefined : String(options.guiPort),
    ...options.env,
  });
}

function buildDaemonLaunch(): { command: string; args: string[]; cwd: string } {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = dirname(currentFile);
  const projectRoot = resolve(currentDir, "..");
  const distDaemon = join(projectRoot, "dist", "daemon.js");
  const srcDaemon = join(projectRoot, "src", "daemon.ts");

  if (existsSync(distDaemon)) {
    return { command: process.execPath, args: [distDaemon], cwd: projectRoot };
  }

  if (existsSync(srcDaemon)) {
    const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
    return { command: npmCommand, args: ["run", "daemon:dev"], cwd: projectRoot };
  }

  throw new Error("Could not locate dist/daemon.js or src/daemon.ts.");
}

function isCurrentProcessDaemon(): boolean {
  return isTruthy(process.env.PACKETCAPTURE_DAEMON_PROCESS);
}

function normalizePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return DEFAULT_MCP_PATH;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function boolEnv(value: boolean | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  return value ? "1" : "0";
}

function compactEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function readJsonSafely(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
