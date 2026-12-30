// Turns Sora Protocol v2 chat events into the renderable transcript in the store.
//
// Tools / file edits / progress frames are turn-scoped (they carry no message_id — see
// docs/protocol/v2.md). They are attached to the last assistant message of their turn; if
// none exists yet they wait in a per-turn buffer and are drained into the next one.
//
// One assistant turn renders as exactly one box. The server may split a long answer into
// several stream segments (output-token recovery) and reopen the stream with a fresh
// message id; while the turn's box is still streaming, a segment that arrives under a new
// id is folded into it instead of starting a second box.

import type { Client } from "./connection/client";
import {
  fetchAttachmentBytes,
  fetchEnabled,
  registerPreview,
  releasePreviews,
  uploadAttachment,
  type PendingAttachment,
} from "./media";
import {
  asNumber,
  asString,
  makeId,
  payload,
  type AttachmentMeta,
  type ChatEditResult,
  type ChatHistoryResult,
  type ChatSendResult,
  type DeltaEvent,
  type EventFrame,
  type FileEditPayload,
  type HistoryMessage,
  type MessageEditedEvent,
  type MessageEvent,
  type ProgressPayload,
  type ReasoningEndEvent,
  type ToolEventPayload,
  type TurnEndPayload,
} from "./protocol";
import type { ChatMessage, FileEditChip, Store, ToolChip } from "./store";

interface TurnBuffer {
  tools: ToolChip[];
  fileEdits: FileEditChip[];
  progress: string | null;
}

interface QueuedMessage {
  id: string;
  text: string;
}

/** The protocol error code of a rejected request, if it carries one. */
export function protocolErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

export class ChatController {
  private messages: ChatMessage[] = [];
  private readonly buffers = new Map<string, TurnBuffer>();
  private activeTurnId: string | null = null;
  /** The assistant box currently open per turn: turnId → messageId. */
  private readonly openBoxes = new Map<string, string>();
  /** Messages typed while a turn runs, delivered when it ends (FIFO). */
  private readonly queue: QueuedMessage[] = [];
  /** Queued ids with a delivery attempt in flight, so a turn.end cannot double-send. */
  private readonly delivering = new Set<string>();
  private historySeq = 0;
  private historyGeneration = 0;

  constructor(
    private readonly client: Client,
    private readonly store: Store,
    private readonly notify: (message: string, kind?: "info" | "error") => void = () => {},
  ) {}

  busy(): boolean {
    return this.activeTurnId !== null;
  }

  /** Clear the visible transcript (used when switching machine/profile). */
  reset(): void {
    this.historyGeneration += 1;
    this.historySeq += 1;
    this.messages = [];
    this.buffers.clear();
    this.activeTurnId = null;
    this.openBoxes.clear();
    this.queue.splice(0, this.queue.length);
    this.delivering.clear();
    releasePreviews();
    this.publish();
  }

  /** Load the unified conversation transcript from the bridge. */
  async loadHistory(): Promise<void> {
    const seq = ++this.historySeq;
    const generation = this.historyGeneration;
    const activeAtStart = this.activeTurnId;
    const liveBefore = new Set(this.messages.map((message) => message.messageId));
    const collected: HistoryMessage[] = [];
    let before: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const result: ChatHistoryResult = await this.client.request<ChatHistoryResult>(
        "chat.history",
        {
          limit: 500,
          before,
        },
      );
      if (seq !== this.historySeq || generation !== this.historyGeneration) return;
      const batch = result.messages ?? [];
      collected.unshift(...batch);
      const next: string | null = result.next_cursor ?? null;
      if (!next || next === before) break;
      before = next;
    }
    if (seq !== this.historySeq || generation !== this.historyGeneration) return;
    const loaded = this.foldHistory(collected);
    const loadedIds = new Set(loaded.map((message) => message.messageId));
    // Keep live messages that arrived while history was being fetched.
    const live = this.messages.filter(
      (message) =>
        !liveBefore.has(message.messageId) && !loadedIds.has(message.messageId),
    );
    this.messages = [...loaded, ...live];
    for (const turnId of [...this.openBoxes.keys()]) {
      if (turnId !== this.activeTurnId) this.openBoxes.delete(turnId);
    }
    for (const turnId of [...this.buffers.keys()]) {
      if (turnId !== this.activeTurnId) this.buffers.delete(turnId);
    }
    if (this.activeTurnId === activeAtStart) this.activeTurnId = null;
    if (live.length === 0) releasePreviews();
    this.publish();
    void this.hydrateAttachments(this.messages);
  }

  /**
   * A replayed transcript carries attachment metadata but no bytes. When the
   * bridge supports `media.fetch`, pull the displayable ones and re-render;
   * anything unavailable simply stays a chip.
   */
  private async hydrateAttachments(messages: ChatMessage[]): Promise<void> {
    if (!fetchEnabled()) return;
    let landed = false;
    for (const message of messages) {
      for (const attachment of message.attachments) {
        const url = await fetchAttachmentBytes(this.client, attachment);
        if (url) landed = true;
      }
    }
    if (landed) this.publish();
  }

  async send(text: string, attachments: PendingAttachment[] = []): Promise<void> {
    await this.sendTo(text, attachments);
  }

  /** Queue text for the running conversation; returns whether it was accepted. */
  queueMessage(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    this.queue.push({ id: makeId(), text: trimmed });
    this.publish();
    return true;
  }

  unqueue(id: string): void {
    const index = this.queue.findIndex((item) => item.id === id);
    if (index < 0) return;
    this.queue.splice(index, 1);
    this.publish();
  }

  private async sendTo(
    text: string,
    attachments: PendingAttachment[] = [],
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    const params: Record<string, unknown> = { text: trimmed };
    const uploaded: AttachmentMeta[] = [];
    for (const attachment of attachments) {
      const meta = await uploadAttachment(this.client, attachment);
      registerPreview(meta.attachment_id, attachment);
      uploaded.push(meta);
    }
    if (uploaded.length > 0) {
      params.attachments = uploaded.map((meta) => meta.attachment_id);
    }
    // A `busy` rejection means the conversation already has a turn — started
    // from another connection, or by one this client lost (a page reload
    // mid-answer). It is not ours to interrupt, so the view explains it rather
    // than guessing.
    const result = await this.client.request<ChatSendResult>("chat.send", params);
    this.activeTurnId = result.turn_id;
    this.publish();
  }

  async interrupt(): Promise<void> {
    const turnId = this.activeTurnId;
    if (!turnId) return;
    try {
      await this.client.request("turn.interrupt", { turn_id: turnId });
    } catch (error) {
      if (protocolErrorCode(error) === "no_turn") {
        // The turn already finished (or another connection owns it now): drop
        // the stale bookkeeping so the composer is usable again.
        this.activeTurnId = null;
        this.publish();
      }
      throw error;
    }
  }

  /** Replace a stored user message with new text and start a new turn from it. */
  async editMessage(messageId: string, text: string): Promise<void> {
    const result = await this.client.request<ChatEditResult>("chat.edit", {
      message_id: messageId,
      text,
    });
    this.activeTurnId = result.turn_id;
    this.publish();
  }

  handle(frame: EventFrame): void {
    switch (frame.type) {
      case "message":
        this.applyMessage(payload<MessageEvent>(frame.event));
        break;
      case "delta":
        this.applyDelta(payload<DeltaEvent>(frame.event));
        break;
      case "reasoning_delta":
        this.applyReasoningDelta(payload<DeltaEvent>(frame.event));
        break;
      case "reasoning_end":
        this.applyReasoningEnd(payload<ReasoningEndEvent>(frame.event));
        break;
      case "tool":
        this.applyTool(payload<ToolEventPayload>(frame.event));
        break;
      case "file_edit":
        this.applyFileEdit(payload<FileEditPayload>(frame.event));
        break;
      case "progress":
        this.applyProgress(payload<ProgressPayload>(frame.event));
        break;
      case "turn.end":
        this.applyTurnEnd(payload<TurnEndPayload>(frame.event));
        break;
      case "message.edited":
        this.applyMessageEdited(payload<MessageEditedEvent>(frame.event));
        break;
      default:
        break; // Unknown event types must be ignored (forward compatibility).
    }
  }

  // --- event appliers -------------------------------------------------------

  private applyMessage(event: MessageEvent): void {
    const role = asString(event.role, "assistant");
    const turnId = asString(event.turn_id);
    const rawId = asString(event.message_id, makeId());
    const messageId = this.resolveBox(rawId, turnId, role === "assistant");
    const message = this.findOrCreate(messageId, turnId);
    if (event.replaced === true) {
      // The server discarded this segment and regenerates the answer into the
      // same box: drop the rendered text but keep the box open so the next
      // segment folds into it instead of starting a second one.
      message.text = "";
      message.streaming = true;
      for (const block of message.reasoning) block.done = true;
      this.publish();
      return;
    }
    const continuation = messageId !== rawId;
    message.role = role;
    message.text = asString(event.text);
    message.ts = asNumber(event.ts, Date.now());
    // A `message` frame is authoritative for its id; when it lands on a box that
    // is still streaming it is the next segment of the same answer, so the box
    // stays open and the cursor keeps blinking until turn.end.
    message.streaming = continuation ? message.streaming : false;
    if (!continuation) message.attachments = attachmentList(event.attachments);
    for (const block of message.reasoning) block.done = true;
    this.drainBuffer(message);
    this.publish();
  }

  private applyDelta(event: DeltaEvent): void {
    const turnId = asString(event.turn_id);
    const messageId = this.resolveBox(
      asString(event.message_id, makeId()),
      turnId,
      true,
    );
    const message = this.findOrCreate(messageId, turnId);
    message.text += asString(event.text_delta);
    message.streaming = true;
    this.drainBuffer(message);
    this.publish();
  }

  private applyReasoningDelta(event: DeltaEvent): void {
    const turnId = asString(event.turn_id);
    const messageId = this.resolveBox(
      asString(event.message_id, makeId()),
      turnId,
      true,
    );
    const message = this.findOrCreate(messageId, turnId);
    const delta = asString(event.text_delta);
    const last = message.reasoning[message.reasoning.length - 1];
    if (!last || last.done) {
      message.reasoning.push({ text: delta, done: false });
    } else {
      last.text += delta;
    }
    message.streaming = true;
    this.publish();
  }

  private applyReasoningEnd(event: ReasoningEndEvent): void {
    const turnId = asString(event.turn_id);
    const messageId = this.resolveBox(
      asString(event.message_id, makeId()),
      turnId,
      true,
    );
    const message = this.findOrCreate(messageId, turnId);
    const last = message.reasoning[message.reasoning.length - 1];
    if (last) last.done = true;
    this.publish();
  }

  private applyTool(event: ToolEventPayload): void {
    const turnId = asString(event.turn_id);
    const owner = this.lastMessageForTurn(turnId);
    const id = asString(event.tool_call_id, makeId());
    const patch: Partial<ToolChip> = {
      name: asString(event.name, "tool"),
      phase: asString(event.phase, "start"),
      summary: asString(event.summary) || undefined,
      ok: typeof event.ok === "boolean" ? event.ok : undefined,
    };
    const list = owner ? owner.tools : this.bufferFor(turnId).tools;
    const existing = list.find((chip) => chip.id === id);
    if (existing) {
      Object.assign(existing, patch);
    } else {
      list.push({ id, name: patch.name as string, phase: patch.phase as string, ...patch });
    }
    this.publish();
  }

  private applyFileEdit(event: FileEditPayload): void {
    const turnId = asString(event.turn_id);
    const owner = this.lastMessageForTurn(turnId);
    const path = asString(event.path, "unknown");
    const patch: Partial<FileEditChip> = {
      path,
      phase: asString(event.phase, "start"),
      ok: typeof event.ok === "boolean" ? event.ok : undefined,
      diffPreview: asString(event.diff_preview) || undefined,
    };
    const list = owner ? owner.fileEdits : this.bufferFor(turnId).fileEdits;
    const existing = list.find((chip) => chip.path === path);
    if (existing) {
      Object.assign(existing, patch);
    } else {
      list.push({ path, phase: patch.phase as string, ...patch });
    }
    this.publish();
  }

  private applyProgress(event: ProgressPayload): void {
    const turnId = asString(event.turn_id);
    const text = asString(event.text);
    const owner = this.lastMessageForTurn(turnId);
    if (owner) owner.progress = text;
    else this.bufferFor(turnId).progress = text;
    this.publish();
  }

  private applyMessageEdited(event: MessageEditedEvent): void {
    const messageId = asString(event.message_id);
    const index = this.messages.findIndex((message) => message.messageId === messageId);
    if (index < 0) return;
    const target = this.messages[index];
    for (const message of this.messages.slice(index + 1)) {
      if (!message.turnId) continue;
      this.openBoxes.delete(message.turnId);
      this.buffers.delete(message.turnId);
      if (this.activeTurnId === message.turnId) this.activeTurnId = null;
    }
    target.text = asString(event.text);
    if (typeof event.ts === "number") target.ts = event.ts;
    target.streaming = false;
    target.reasoning = [];
    target.tools = [];
    target.fileEdits = [];
    target.progress = null;
    this.messages = this.messages.slice(0, index + 1);
    this.publish();
  }

  private applyTurnEnd(event: TurnEndPayload): void {
    const turnId = asString(event.turn_id);
    if (this.activeTurnId === turnId) this.activeTurnId = null;
    if (turnId) this.openBoxes.delete(turnId);
    // Deliver whatever was queued while the turn was answering.
    this.flushQueue();
    for (const message of this.messages) {
      if (message.turnId === turnId) {
        message.streaming = false;
      }
    }
    this.flushBuffer(turnId);
    this.publish();
  }

  // --- helpers ---------------------------------------------------------------

  /**
   * The box an incoming assistant frame belongs to. The first segment of a turn
   * opens the box; while that box is still streaming, later segments that arrive
   * under a new message id are folded into it so one answer stays one box.
   */
  private resolveBox(rawId: string, turnId: string, assistant: boolean): string {
    if (!assistant || !turnId) return rawId;
    const open = this.openBoxes.get(turnId);
    if (open === undefined || open === rawId) {
      this.openBoxes.set(turnId, rawId);
      return rawId;
    }
    const existing = this.messages.find((candidate) => candidate.messageId === open);
    if (existing && existing.streaming) return open;
    this.openBoxes.set(turnId, rawId);
    return rawId;
  }

  private findOrCreate(messageId: string, turnId: string): ChatMessage {
    let message = this.messages.find((candidate) => candidate.messageId === messageId);
    if (!message) {
      message = {
        messageId,
        turnId: turnId || null,
        role: "assistant",
        text: "",
        ts: Date.now(),
        reasoning: [],
        tools: [],
        fileEdits: [],
        attachments: [],
        progress: null,
        streaming: false,
      };
      this.messages.push(message);
    }
    if (turnId && !message.turnId) message.turnId = turnId;
    return message;
  }

  private lastMessageForTurn(turnId: string): ChatMessage | null {
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const message = this.messages[index];
      if (message.turnId === turnId) return message;
    }
    return null;
  }

  private bufferFor(turnId: string): TurnBuffer {
    let buffer = this.buffers.get(turnId);
    if (!buffer) {
      buffer = { tools: [], fileEdits: [], progress: null };
      this.buffers.set(turnId, buffer);
    }
    return buffer;
  }

  private drainBuffer(message: ChatMessage): void {
    if (!message.turnId) return;
    const buffer = this.buffers.get(message.turnId);
    if (!buffer) return;
    message.tools.push(...buffer.tools);
    message.fileEdits.push(...buffer.fileEdits);
    if (buffer.progress) message.progress = buffer.progress;
    this.buffers.delete(message.turnId);
  }

  /** A turn that ended without any assistant message still shows its activity. */
  private flushBuffer(turnId: string): void {
    const buffer = this.buffers.get(turnId);
    if (!buffer) return;
    const empty = buffer.tools.length === 0 && buffer.fileEdits.length === 0 && !buffer.progress;
    if (empty) {
      this.buffers.delete(turnId);
      return;
    }
    this.messages.push({
      messageId: `turn-${turnId}`,
      turnId,
      role: "assistant",
      text: "",
      ts: Date.now(),
      reasoning: [],
      tools: buffer.tools,
      fileEdits: buffer.fileEdits,
      attachments: [],
      progress: buffer.progress,
      streaming: false,
    });
    this.buffers.delete(turnId);
  }

  /** History replay: one box per answer, following the server's `continued` marker. */
  private foldHistory(messages: HistoryMessage[]): ChatMessage[] {
    const folded: ChatMessage[] = [];
    for (const message of messages) {
      const role = asString(message.role, "assistant");
      const text = asString(message.text);
      if (message.continued === true && role === "assistant") {
        const previous = folded[folded.length - 1];
        if (previous && previous.role === "assistant") {
          // The runner's answer is the plain concatenation of its segments.
          previous.text += text;
          previous.reasoning.push(...historyReasoning(message));
          previous.tools.push(...historyTools(message));
          previous.fileEdits.push(...historyFileEdits(message));
          previous.attachments.push(...historyAttachments(message));
          continue;
        }
      }
      folded.push(this.fromHistory(message));
    }
    return folded;
  }

  private fromHistory(message: HistoryMessage): ChatMessage {
    return {
      messageId: asString(message.message_id, makeId()),
      turnId: null,
      role: asString(message.role, "assistant"),
      text: asString(message.text),
      ts: asNumber(message.ts, Date.now()),
      reasoning: historyReasoning(message),
      tools: historyTools(message),
      fileEdits: historyFileEdits(message),
      attachments: historyAttachments(message),
      progress: null,
      streaming: false,
    };
  }

  private publish(): void {
    const activeTurnId = this.activeTurnId;
    const waiting =
      activeTurnId !== null &&
      !this.messages.some(
        (message) =>
          message.turnId === activeTurnId && message.role === "assistant",
      );
    this.store.set({
      messages: [...this.messages],
      chatBusy: activeTurnId !== null,
      chatWaiting: waiting,
      queued: this.queue.map(({ id, text }) => ({ id, text })),
    });
  }

  /** Deliver the next queued message once the current turn is over. */
  private flushQueue(): void {
    const item = this.queue.find((candidate) => !this.delivering.has(candidate.id));
    if (!item) return;
    this.delivering.add(item.id);
    void this.deliverQueued(item, 0);
  }

  private async deliverQueued(item: QueuedMessage, attempt: number): Promise<void> {
    const stillQueued = (): boolean =>
      this.queue.some((candidate) => candidate.id === item.id);
    try {
      if (!stillQueued()) {
        this.delivering.delete(item.id);
        return;
      }
      await this.sendTo(item.text);
      this.delivering.delete(item.id);
      const index = this.queue.findIndex((candidate) => candidate.id === item.id);
      if (index >= 0) this.queue.splice(index, 1);
      this.publish();
    } catch (error) {
      // The bridge releases the conversation slightly after its turn.end
      // frame, so a queued message can race the idle transition. Retry
      // briefly; the item stays visible in the queue the whole time.
      if (protocolErrorCode(error) === "busy" && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
        if (!stillQueued()) {
          this.delivering.delete(item.id);
          return;
        }
        await this.deliverQueued(item, attempt + 1);
        return;
      }
      this.delivering.delete(item.id);
      this.publish();
      this.notify(`queued message could not be sent: ${String(error)}`, "error");
    }
  }
}

function historyReasoning(message: HistoryMessage): { text: string; done: boolean }[] {
  return (message.reasoning ?? []).map((block) => ({
    text: asString((block as { text?: unknown }).text),
    done: true,
  }));
}

function historyTools(message: HistoryMessage): ToolChip[] {
  return (message.tools ?? []).map((tool) => ({
    id: makeId(),
    name: asString((tool as { name?: unknown }).name, "tool"),
    phase: "end",
    summary: asString((tool as { summary?: unknown }).summary) || undefined,
    ok: typeof (tool as { ok?: unknown }).ok === "boolean" ? (tool as { ok: boolean }).ok : undefined,
  }));
}

function historyFileEdits(message: HistoryMessage): FileEditChip[] {
  return (message.file_edits ?? []).map((edit) => ({
    path: asString((edit as { path?: unknown }).path, "unknown"),
    phase: "end",
    ok: typeof (edit as { ok?: unknown }).ok === "boolean" ? (edit as { ok: boolean }).ok : undefined,
  }));
}

function historyAttachments(message: HistoryMessage): AttachmentMeta[] {
  return attachmentList(message.attachments);
}

function attachmentList(value: unknown): AttachmentMeta[] {
  if (!Array.isArray(value)) return [];
  const attachments: AttachmentMeta[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const id = asString(record.attachment_id);
    if (!id) continue;
    const kind = asString(record.kind, "file");
    const duration = asNumber(record.duration_ms, 0);
    attachments.push({
      attachment_id: id,
      name: asString(record.name, "attachment"),
      mime: asString(record.mime, "application/octet-stream"),
      kind: kind === "image" || kind === "audio" || kind === "video" ? kind : "file",
      size: asNumber(record.size),
      ...(duration > 0 ? { duration_ms: duration } : {}),
    });
  }
  return attachments;
}
