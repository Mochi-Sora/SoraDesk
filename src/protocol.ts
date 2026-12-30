// Internal UI frame shapes. The wire protocol is Sora Protocol v2; protocolV2.ts
// translates between these shapes and the v2 envelope. Both transports and every
// view go through this module.

export const APP_VERSION = "0.3.7";

export type RequestType =
  | "hello"
  | "chat.send"
  | "chat.options"
  | "chat.options.set"
  | "chat.edit"
  | "events.subscribe"
  | "media.upload"
  | "media.fetch"
  | "turn.interrupt"
  | "chat.history"
  | "memory.stats"
  | "calendar.list"
  | "specialists.list"
  | "specialists.set_status"
  | "specialists.delete"
  | "specialists.promote"
  | "framework.update"
  | "approve"
  | "deny"
  | "ping";

export type EventType =
  | "pairing.approved"
  | "pairing.denied"
  | "message"
  | "delta"
  | "reasoning_delta"
  | "reasoning_end"
  | "tool"
  | "file_edit"
  | "progress"
  | "approval"
  | "turn.end"
  | "options.updated"
  | "message.edited";

export interface RequestFrame {
  id: string;
  type: RequestType;
  [key: string]: unknown;
}

export interface ProtocolError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ResponseFrame {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: ProtocolError;
}

export interface EventFrame {
  type: string;
  event: Record<string, unknown>;
}

export function makeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function makeRequest(
  type: RequestType,
  params: Record<string, unknown> = {},
): RequestFrame {
  return { id: makeId(), type, ...params };
}

export function isResponse(value: unknown): value is ResponseFrame {
  if (typeof value !== "object" || value === null) return false;
  const frame = value as ResponseFrame;
  return typeof frame.id === "string" && typeof frame.ok === "boolean";
}

export function isEvent(value: unknown): value is EventFrame {
  if (typeof value !== "object" || value === null) return false;
  const frame = value as EventFrame;
  return typeof frame.type === "string" && typeof frame.event === "object" && frame.event !== null;
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Cast an event payload to its typed shape; every reader validates the fields it uses. */
export function payload<T>(event: Record<string, unknown>): T {
  return event as unknown as T;
}

// --- hello ------------------------------------------------------------------

export interface PairingInfo {
  code: string;
  expires_at: number;
}

export interface GatewayInfo {
  version?: string;
  started_at?: number | string | null;
}

/** Advertised server limits (absent on older gateways). */
export interface GatewayLimits {
  /** Largest accepted `media.upload` payload, decoded. */
  max_upload_bytes?: number;
  /**
   * Present only when the gateway understands `media.fetch`; its absence
   * is the client's feature detection — fall back to metadata-only rendering.
   */
  max_fetch_bytes?: number;
}

export interface HelloResult {
  protocol: number;
  paired: boolean;
  device_token?: string | null;
  pairing?: PairingInfo | null;
  gateway?: GatewayInfo | null;
  bridge_version?: string;
  reason?: string | null;
  limits?: GatewayLimits | null;
  /** Additive request frames the bridge understands. SoraAgent advertises none. */
  features?: string[];
  /** Capability strings negotiated with the server (2.3.0+). */
  capabilities?: string[];
}

// --- history / calendar / memory -------------------------------------------

export interface HistoryTool {
  name: string;
  ok?: boolean;
  summary?: string;
}

export interface HistoryFileEdit {
  path: string;
  ok?: boolean;
}

export interface HistoryMessage {
  message_id: string;
  role: string;
  text: string;
  ts: number;
  reasoning?: { text: string }[];
  tools?: HistoryTool[];
  file_edits?: HistoryFileEdit[];
  /** This assistant entry continues the previous answer (recovery segment). */
  continued?: boolean;
  attachments?: AttachmentMeta[];
}

export interface ChatHistoryResult {
  session_id: string;
  messages: HistoryMessage[];
  next_cursor?: string | null;
}

export interface MemoryDailyStats {
  days: number;
  messages: number;
  oldest: string;
  newest: string;
  bytes: number;
}

export interface MemoryBackupStats {
  count: number;
  active: number;
  daily: number;
  bytes: number;
  latest: string;
}

export interface MemorySidecarStats {
  enabled: boolean;
  binary_present: boolean;
  running: boolean;
  healthy: boolean;
  http_addr: string;
  grpc_addr: string;
  db_path: string;
  backup_dir: string;
  version: string;
  log: string;
}

export interface MemoryStats {
  enabled: boolean;
  root: string;
  db_path: string;
  db_bytes: number;
  daily: MemoryDailyStats;
  backup: MemoryBackupStats;
  sidecar: MemorySidecarStats;
  config: {
    recall_mode?: string;
    auto_dream?: boolean;
    scheduler_running?: boolean;
    dream_hour_utc?: number;
  };
}

/** One event or to-do in SoraAgent's local calendar (read-only here). */
export interface CalendarItem {
  id: number;
  kind: "event" | "todo" | string;
  title: string;
  starts_at: string;
  ends_at: string;
  due_at: string;
  notes: string;
  importance: string;
  importance_rank: number;
  done: boolean;
  created_at: string;
  updated_at: string;
  completed_at: string;
}

export interface CalendarListResult {
  items: CalendarItem[];
  enabled?: boolean;
  error?: string | null;
}

/** A persistent specialist (delegation agent) from SoraAgent's registry. */
export interface SpecialistSummary {
  id: string;
  name: string;
  description: string;
  when_to_use: string;
  status: "active" | "paused" | string;
  provider: string;
  model: string;
  tools: string[];
  created_by: string;
  provisional: boolean;
  version: number;
}

export interface SpecialistsListResult {
  specialists: SpecialistSummary[];
  store: string;
}

// --- chat events ---------------------------------------------------------------

export interface MessageEvent {
  session_id: string;
  turn_id: string;
  message_id: string;
  role: string;
  text: string;
  ts: number;
  /** Present on the user-turn echo when the send carried attachments (§3.1). */
  attachments?: AttachmentMeta[];
  /**
   * The server discarded the text streamed for this `message_id` and will
   * regenerate the answer into the same box (`text` is empty). Clients drop
   * what they rendered for the id and keep rendering into it.
   */
  replaced?: boolean;
}

export interface DeltaEvent {
  session_id: string;
  turn_id: string;
  message_id: string;
  text_delta: string;
}

export interface ReasoningEndEvent {
  session_id: string;
  turn_id: string;
  message_id: string;
}

export interface ToolEventPayload {
  session_id: string;
  turn_id: string;
  tool_call_id: string;
  name: string;
  phase: string;
  summary?: string;
  args_preview?: string;
  ok?: boolean;
}

export interface FileEditPayload {
  session_id: string;
  turn_id: string;
  path: string;
  phase: string;
  ok?: boolean;
  diff_preview?: string;
}

export interface ProgressPayload {
  session_id: string;
  turn_id?: string;
  kind?: string;
  text: string;
}

export interface ApprovalPayload {
  session_id: string;
  turn_id: string;
  approval_id: string;
  tool: string;
  summary: string;
  args_preview?: string;
  deadline?: number;
}

export interface TurnEndPayload {
  session_id: string;
  turn_id: string;
  status: string;
  error?: string;
}

export interface ChatSendResult {
  session_id: string;
  turn_id: string;
}

export interface ChatModelOption {
  id: string;
  label: string;
  context_window: number;
  vision: boolean;
  reasoning_efforts: string[];
  default_reasoning_effort: string;
}

/** `chat.options` result: active provider/model/reasoning plus the model catalog. */
export interface ChatOptionsResult {
  provider: string;
  provider_label: string;
  model: string;
  reasoning_effort: string | null;
  effective_reasoning_effort: string | null;
  default_reasoning_effort: string | null;
  supported_efforts: string[];
  models: ChatModelOption[];
}

/** `chat.edit` result: the turn started from the edited user message. */
export interface ChatEditResult {
  session_id: string;
  turn_id: string;
  message_id: string;
}

/** `chat.message.edited` event: drop messages after `message_id` and show `text`. */
export interface MessageEditedEvent {
  session_id: string;
  message_id: string;
  text: string;
  ts: number;
}

/** An attachment as the server reports it: upload result and user-echo metadata. */
export interface AttachmentMeta {
  attachment_id: string;
  name: string;
  mime: string;
  kind: AttachmentKind;
  size: number;
  /** Voice notes and clips report their length; absent when unknown. */
  duration_ms?: number;
}

/** `media.fetch` result: the stored bytes of one attachment, base64. */
export interface MediaFetchResult {
  attachment_id: string;
  name: string;
  mime: string;
  kind: AttachmentKind;
  size: number;
  duration_ms?: number;
  data: string;
}

export type AttachmentKind = "image" | "audio" | "video" | "file";

export interface PingResult {
  ts: number;
  server_time: number;
}
