import { readFile, stat } from "node:fs/promises";

const DEFAULT_IMPORT_MAX_BYTES = 100 * 1024 * 1024;

export async function readUtf8FileLimited(path: string, options: { maxBytes?: number; label?: string } = {}): Promise<string> {
  const maxBytes = normalizePositiveInteger(options.maxBytes ?? process.env.PACKETCAPTURE_IMPORT_MAX_BYTES, DEFAULT_IMPORT_MAX_BYTES);
  const fileStat = await stat(path);
  if (!fileStat.isFile()) {
    throw new Error(`${options.label ?? "Input"} is not a regular file: ${path}`);
  }
  if (fileStat.size > maxBytes) {
    throw new Error(`${options.label ?? "Input"} exceeds max size ${maxBytes} bytes: ${path}`);
  }
  return await readFile(path, "utf8");
}

export function assertLocalBindHost(host: string, envName: string, component: string): void {
  if (isLocalBindHost(host) || isTruthy(process.env[envName])) return;
  throw new Error(`${component} refuses to bind non-local host ${host}. Set ${envName}=1 only on a trusted network.`);
}

export function isTruthy(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

export function normalizePositiveInteger(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : fallback;
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function isLocalBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  return normalized === "127.0.0.1"
    || normalized === "localhost"
    || normalized === "::1"
    || normalized === "0:0:0:0:0:0:0:1";
}
