import type { CaptureDataset } from "./types.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const captures = new Map<string, CaptureDataset>();
const storeDir = process.env.PACKETCAPTURE_STORE_DIR
  ? resolve(process.env.PACKETCAPTURE_STORE_DIR)
  : resolve(process.env.LOCALAPPDATA ?? join(homedir(), ".packetcapture-mcp"), "PacketCapture-MCP", "captures");

export function saveCapture(capture: CaptureDataset): CaptureDataset {
  captures.set(capture.id, capture);
  writeCaptureFile(capture);
  return capture;
}

export function getCapture(id: string): CaptureDataset {
  const capture = captures.get(id) ?? readCaptureFile(id);
  if (!capture) {
    throw new Error(`Capture not found: ${id}`);
  }
  captures.set(capture.id, capture);
  return capture;
}

export function listCaptures(): Array<Omit<CaptureDataset, "sessions">> {
  loadCaptureFiles();
  return Array.from(captures.values()).map(({ sessions: _sessions, ...capture }) => capture);
}

export function clearCapture(id?: string): { cleared: number } {
  if (id) {
    const existed = captures.delete(id);
    const removed = removeCaptureFile(id);
    return { cleared: existed || removed ? 1 : 0 };
  }

  loadCaptureFiles();
  const count = captures.size;
  captures.clear();
  clearCaptureFiles();
  return { cleared: count };
}

function loadCaptureFiles(): void {
  try {
    if (!existsSync(storeDir)) return;
    for (const file of readdirSync(storeDir)) {
      if (!file.endsWith(".json")) continue;
      const capture = readCapturePath(join(storeDir, file));
      if (capture) captures.set(capture.id, capture);
    }
  } catch {
    // Shared disk cache is best effort; in-memory state remains authoritative for this process.
  }
}

function readCaptureFile(id: string): CaptureDataset | undefined {
  const safeId = sanitizeId(id);
  return readCapturePath(join(storeDir, `${safeId}.json`));
}

function readCapturePath(path: string): CaptureDataset | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as CaptureDataset;
    if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.sessions)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function writeCaptureFile(capture: CaptureDataset): void {
  try {
    mkdirSync(storeDir, { recursive: true });
    const path = join(storeDir, `${sanitizeId(capture.id)}.json`);
    const tempPath = `${path}.${process.pid}.tmp`;
    writeFileSync(tempPath, JSON.stringify(capture), "utf8");
    rmSync(path, { force: true });
    renameSync(tempPath, path);
  } catch {
    // Keep serving the in-memory capture when disk persistence is unavailable.
  }
}

function removeCaptureFile(id: string): boolean {
  try {
    const path = join(storeDir, `${sanitizeId(id)}.json`);
    if (!existsSync(path)) return false;
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

function clearCaptureFiles(): void {
  try {
    if (!existsSync(storeDir)) return;
    for (const file of readdirSync(storeDir)) {
      if (file.endsWith(".json")) rmSync(join(storeDir, basename(file)), { force: true });
    }
  } catch {
    // Best effort cleanup.
  }
}

function sanitizeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, "_") || "capture";
}
