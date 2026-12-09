// Sora Protocol v2 adaptation for the SoraDesk client.
//
// The views and connection state machine are written against the frozen v1
// frame shapes. This module translates between those shapes and v2 so a profile
// can opt into v2 without rewriting every view.

import type {
  EventFrame,
  GatewayLimits,
  HelloResult,
  ProtocolError,
  RequestFrame,
  ResponseFrame,
} from "./protocol";

export type ProtocolMode = "auto" | "v1" | "v2";

const REQUEST_TYPES: Partial<Record<string, string>> = {
  hello: "core.hello",
  ping: "core.ping",
  "turn.interrupt": "chat.interrupt",
  approve: "chat.approve",
  deny: "chat.deny",
  "framework.update": "core.update",
};

const EVENT_TYPES: Record<string, string> = {
  "chat.message": "message",
  "chat.delta": "delta",
  "chat.reasoning.delta": "reasoning_delta",
  "chat.reasoning.end": "reasoning_end",
  "chat.tool": "tool",
  "chat.file_edit": "file_edit",
  "chat.progress": "progress",
  "chat.approval": "approval",
  "chat.turn.end": "turn.end",
  "sessions.updated": "session.updated",
  "core.pairing.approved": "pairing.approved",
  "core.pairing.denied": "pairing.denied",
  "core.error": "error",
};

const ERROR_CODES: Record<string, string> = {
  "core.protocol_mismatch": "protocol_mismatch",
  "core.unauthorized": "unauthorized",
  "core.not_paired": "not_paired",
  "core.bad_request": "bad_request",
  "core.unsupported": "unsupported",
  "chat.busy": "busy",
  "sessions.not_found": "no_session",
  "chat.no_turn": "no_turn",
  "chat.no_approval": "no_approval",
  "media.not_found": "no_attachment",
  "media.gone": "media_gone",
  "media.too_large": "too_large",
  "core.rate_limited": "rate_limited",
  "core.internal": "internal",
};

const V2_CAPABILITIES = [
  "core.hello",
  "core.ping",
  "core.cancel",
  "core.resume",
  "core.update",
  "chat.send",
  "chat.streaming",
  "chat.approvals",
  "sessions.list",
  "sessions.history",
  "memory.stats",
  "calendar.list",
  "specialists.list",
  "media.upload",
  "media.fetch",
];

/** Resolve the wire protocol for a profile. Auto stays on v1 until Phase 5. */
export function resolveProtocol(value: ProtocolMode | null | undefined): "v1" | "v2" {
  return value === "v2" ? "v2" : "v1";
}

/** Translate a v1 request frame into the v2 envelope. */
export function toV2Request(frame: RequestFrame): Record<string, unknown> {
  const params: Record<string, unknown> = { ...frame };
  delete params.v;
  delete params.id;
  delete params.type;

  const type = REQUEST_TYPES[frame.type] ?? frame.type;
  if (frame.type === "hello") {
    const client =
      typeof params.client === "object" && params.client !== null
        ? (params.client as Record<string, unknown>)
        : {};
    const token = typeof params.device_token === "string" ? params.device_token : null;
    return {
      v: 2,
      id: frame.id,
      type,
      params: {
        client: { ...client, product: "soradesk" },
        protocol: { min: 2, max: 2 },
        capabilities: V2_CAPABILITIES,
        auth: { token },
      },
    };
  }
  return { v: 2, id: frame.id, type, params };
}

/** Translate a v2 response or event into the v1 frame shapes the UI consumes. */
export function fromV2Frame(value: unknown): ResponseFrame | EventFrame | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;

  if (typeof raw.event === "object" && raw.event !== null) {
    const type = typeof raw.type === "string" ? raw.type : "";
    const mapped = EVENT_TYPES[type];
    if (!mapped) return null;
    return { v: 1, type: mapped, event: raw.event as Record<string, unknown> };
  }

  if (typeof raw.ok !== "boolean") return null;
  const id = typeof raw.id === "string" ? raw.id : String(raw.id ?? "");

  if (raw.ok) {
    const result = raw.result;
    if (isHelloResult(result)) {
      return { v: 1, id, ok: true, result: translateHello(result) };
    }
    return { v: 1, id, ok: true, result };
  }

  const rawError =
    typeof raw.error === "object" && raw.error !== null
      ? (raw.error as Record<string, unknown>)
      : {};
  const code = typeof rawError.code === "string" ? rawError.code : "internal";
  const error: ProtocolError = {
    code: ERROR_CODES[code] ?? code,
    message: typeof rawError.message === "string" ? rawError.message : "request failed",
  };
  if (typeof rawError.details === "object" && rawError.details !== null) {
    error.details = rawError.details as Record<string, unknown>;
  }
  return { v: 1, id, ok: false, error };
}

function isHelloResult(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return "protocol" in record && "auth" in record && "server" in record;
}

function translateHello(result: Record<string, unknown>): HelloResult {
  const auth = asRecord(result.auth);
  const server = asRecord(result.server);
  const rawLimits = asRecord(result.limits);
  const pairing = asRecord(auth.pairing);
  const capabilities = Array.isArray(result.capabilities)
    ? result.capabilities.filter((item): item is string => typeof item === "string")
    : [];

  const features: string[] = [];
  if (capabilities.some((item) => item.startsWith("specialists."))) {
    features.push("specialists");
  }
  if (capabilities.includes("core.update")) features.push("framework_update");

  const limits: GatewayLimits = {};
  if (typeof rawLimits.max_upload_bytes === "number") {
    limits.max_upload_bytes = rawLimits.max_upload_bytes;
  }
  if (typeof rawLimits.max_fetch_bytes === "number") {
    limits.max_fetch_bytes = rawLimits.max_fetch_bytes;
  }

  const startedAt = server.started_at;
  return {
    protocol: 2,
    paired: auth.paired === true,
    device_token: typeof auth.token === "string" ? auth.token : null,
    pairing:
      Object.keys(pairing).length > 0
        ? {
            code: typeof pairing.code === "string" ? pairing.code : "",
            expires_at: typeof pairing.expires_at === "number" ? pairing.expires_at : 0,
          }
        : null,
    gateway: {
      version: typeof server.version === "string" ? server.version : "",
      started_at:
        typeof startedAt === "string" || typeof startedAt === "number" ? startedAt : null,
    },
    bridge_version:
      typeof server.adapter_version === "string"
        ? server.adapter_version
        : typeof server.version === "string"
          ? server.version
          : "",
    reason: typeof auth.reason === "string" ? auth.reason : null,
    limits,
    features,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}
