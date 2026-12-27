#!/usr/bin/env node
// dev/v2-smoke.mjs — end-to-end check of the SoraDesk v2 client translation
// against the real desktop bridge speaking Sora Protocol v2.
//
//   npm run smoke
//
// Node's native type stripping imports src/protocolV2.ts directly, so no build
// step is needed. Requires SoraAgent installed in an environment the script can
// invoke; set SORA_AGENT_PYTHON to override the default sibling venv path.

import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";

import { fromV2Frame, toV2Request } from "../src/protocolV2.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const PYTHON =
  process.env.SORA_AGENT_PYTHON ||
  path.join(ROOT, "..", "SoraAgent", ".venv", "bin", "python");

let checks = 0;
const failures = [];

function check(label, condition, detail) {
  checks += 1;
  if (condition) {
    console.log(`ok ${checks} — ${label}`);
  } else {
    failures.push(label);
    console.error(`FAIL ${checks} — ${label}${detail ? `: ${detail}` : ""}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function connect(url, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await new Promise((resolve, reject) => {
        const socket = new WebSocket(url);
        socket.onopen = () => resolve(socket);
        socket.onerror = () => reject(new Error(`cannot reach ${url}`));
      });
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

class Client {
  constructor(socket) {
    this.socket = socket;
    this.queue = [];
    this.waiters = [];
    this.closed = new Promise((resolve) => {
      socket.onclose = resolve;
    });
    socket.onmessage = (message) => this.receive(JSON.parse(message.data));
  }

  receive(raw) {
    const frame = fromV2Frame(raw);
    const waiter = this.waiters.shift();
    if (waiter) waiter(frame);
    else this.queue.push(frame);
  }

  next(timeoutMs = 12000) {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for a frame")), timeoutMs);
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  async request(frame, timeoutMs = 12000) {
    const outbound = toV2Request(frame);
    this.socket.send(JSON.stringify(outbound));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const incoming = await this.next(Math.max(1, deadline - Date.now()));
      if (incoming === null) continue;
      if (incoming.id === frame.id) return incoming;
    }
  }

  async collectTurn(turnId, timeoutMs = 15000) {
    const events = [];
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const frame = await this.next(Math.max(1, deadline - Date.now()));
      if (frame === null) continue;
      if ("event" in frame) {
        events.push(frame);
        if (frame.type === "turn.end" && frame.event.turn_id === turnId) return events;
      }
    }
  }
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "soradesk-v2-node-"));
let child = null;
let socket = null;

try {
  check(
    "untranslatable events are dropped",
    fromV2Frame({ v: 2, type: "core.unknown", event: {} }) === null,
  );

  const port = await freePort();
  const env = {
    ...process.env,
    PYTHONPATH: path.join(ROOT, "bridge"),
    SORA_DESKTOP_ROOT: path.join(tmp, "desktop"),
    SORA_DESKTOP_RUN_ROOT: path.join(tmp, "run"),
    SORA_SESSION_ROOT: path.join(tmp, "session"),
    SORA_CALENDAR_DB: path.join(tmp, "calendar.db"),
    SORA_DELEGATIONS_ROOT: path.join(tmp, "delegations"),
    SORA_PROVIDER: "mock",
    SORA_TOOLS: "demo",
    SORA_MEMORY: "0",
    SORA_APPROVAL: "off",
    SORA_FILES: "0",
  };
  child = spawn(PYTHON, ["-m", "sora_desktop", "serve", "--port", String(port)], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => process.stderr.write(`[bridge] ${chunk}`));

  socket = await connect(`ws://127.0.0.1:${port}`);
  const client = new Client(socket);
  console.log(`connected to bridge on :${port}`);

  const hello = await client.request({
    v: 1,
    id: "h1",
    type: "hello",
    device_token: null,
    client: { name: "node-v2-smoke", version: "0", platform: "node" },
  });
  check("hello response ok", hello?.ok === true, JSON.stringify(hello));
  const result = hello?.result ?? {};
  check("translated hello reports protocol 2", result.protocol === 2, String(result.protocol));
  check("trusted loopback is paired", result.paired === true);
  check("trusted loopback needs no stored token", result.device_token === null);
  check("gateway version translated", typeof result.gateway?.version === "string");
  check("bridge version translated", typeof result.bridge_version === "string");
  check("limits translated", typeof result.limits?.max_upload_bytes === "number");
  check("specialists feature derived", result.features?.includes("specialists") === true);
  check("framework_update feature derived", result.features?.includes("framework_update") === true);
  check("chat_history feature derived", result.features?.includes("chat_history") === true);

  const ping = await client.request({ v: 1, id: "p1", type: "ping" });
  check("ping round-trips through v2", ping?.ok === true, JSON.stringify(ping));

  const sent = await client.request({
    v: 1,
    id: "c1",
    type: "chat.send",
    text: "hello v2 from node",
  });
  check("chat.send accepted", sent?.ok === true, JSON.stringify(sent));
  const turnId = sent?.result?.turn_id;
  check("chat.send returns a turn id", typeof turnId === "string", String(turnId));

  if (typeof turnId === "string") {
    const events = await client.collectTurn(turnId);
    const types = events.map((frame) => frame.type);
    check("turn produced deltas", types.includes("delta"), types.join(","));
    check("turn produced messages", types.includes("message"), types.join(","));
    check("turn ended", types.includes("turn.end"), types.join(","));
    check(
      "internal frames carry no wire version",
      events.every((frame) => !("v" in frame)),
    );
  }

  const history = await client.request({ v: 1, id: "h1", type: "chat.history", limit: 100 });
  check(
    "chat.history responds",
    history?.ok === true && Array.isArray(history?.result?.messages),
    JSON.stringify(history),
  );

  socket.close();
  socket = null;
} catch (error) {
  failures.push(error.message);
  console.error(`FAIL — ${error.stack ?? error}`);
} finally {
  if (socket) socket.close();
  if (child) {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  await rm(tmp, { recursive: true, force: true });
}

console.log(`\n${checks - failures.length}/${checks} checks passed`);
process.exit(failures.length === 0 ? 0 : 1);
