import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const captureId = "full-body-smoke";
const requestBody = `request-start:${"q".repeat(310_000)}:request-end`;
const responseBody = `response-start:${"a".repeat(330_000)}:response-end`;

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  cwd: process.cwd(),
  stderr: "pipe",
});

const client = new Client({ name: "packetcapture-full-body-smoke", version: "0.1.0" });
let tempDir;

try {
  tempDir = await mkdtemp(join(tmpdir(), "packetcapture-full-body-"));
  const capturePath = join(tempDir, "full-body.har");
  await writeFile(capturePath, JSON.stringify(buildHar()), "utf8");

  await client.connect(transport);
  const imported = await callJson("import_capture_file", {
    path: capturePath,
    format: "har",
    captureId,
  });
  assertEqual(imported.sessionCount, 1, "imported session count");

  const sessions = await callJson("list_sessions", { captureId, limit: 1 });
  const sessionId = sessions.sessions[0]?.id;
  assert(sessionId, "missing session id");

  const limited = await callJson("get_http_exchange", {
    captureId,
    sessionId,
    includeBodies: true,
    bodyLimit: 32,
    includeRawText: true,
    redactSensitive: false,
  });
  assertEqual(limited.exchange.request.bodyTruncated, true, "limited request body should truncate");
  assertEqual(limited.exchange.response.bodyTruncated, true, "limited response body should truncate");

  const full = await callJson("get_http_exchange", {
    captureId,
    sessionId,
    includeBodies: true,
    fullBodies: true,
    includeRawText: true,
    redactSensitive: false,
  });
  assertEqual(full.exchange.request.body, requestBody, "full request body");
  assertEqual(full.exchange.response.body, responseBody, "full response body");
  assert(full.exchange.request.rawText.endsWith(requestBody), "full raw request text missing complete body tail");
  assert(full.exchange.response.rawText.endsWith(responseBody), "full raw response text missing complete body tail");

  const session = await callJson("get_session", {
    captureId,
    sessionId,
    includeBodies: true,
    fullBodies: true,
    redactSensitive: false,
  });
  assertEqual(session.session.requestBody, requestBody, "get_session full request body");
  assertEqual(session.session.responseBody, responseBody, "get_session full response body");

  console.log("full body smoke ok: imported and returned complete request and response bodies");
} finally {
  await Promise.allSettled([
    client.close(),
    tempDir ? rm(tempDir, { recursive: true, force: true }) : undefined,
  ]);
}

function buildHar() {
  return {
    log: {
      version: "1.2",
      creator: { name: "full-body-smoke", version: "0.1.0" },
      entries: [
        {
          startedDateTime: "2026-05-23T00:00:00.000Z",
          time: 42,
          request: {
            method: "POST",
            url: "https://api.example.test/full-body",
            httpVersion: "HTTP/1.1",
            headers: [{ name: "Content-Type", value: "text/plain" }],
            postData: { mimeType: "text/plain", text: requestBody },
            bodySize: Buffer.byteLength(requestBody),
          },
          response: {
            status: 200,
            statusText: "OK",
            httpVersion: "HTTP/1.1",
            headers: [{ name: "Content-Type", value: "text/plain" }],
            content: { size: Buffer.byteLength(responseBody), mimeType: "text/plain", text: responseBody },
            bodySize: Buffer.byteLength(responseBody),
          },
        },
      ],
    },
  };
}

async function callJson(name, args) {
  const result = await client.callTool({ name, arguments: args });
  const item = result.content[0];
  assert(item?.type === "text", `tool ${name} did not return text content`);
  return JSON.parse(item.text);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${expected.length ?? expected}, got ${actual.length ?? actual}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
