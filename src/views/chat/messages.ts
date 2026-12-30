// Message bubble rendering for the chat view: Markdown bodies, reasoning blocks,
// tool/file-edit chips, attachments, and the edit affordances on user messages.

import { el } from "../../app";
import { formatClock } from "../../format";
import { renderMarkdown } from "../../markdown";
import {
  formatBytes,
  formatDuration,
  previewFor,
} from "../../media";
import type { AttachmentMeta } from "../../protocol";
import type { ChatMessage } from "../../store";

export interface MessageActions {
  /** The bridge advertises `chat.edit`; hide editing entirely otherwise. */
  editAvailable(): boolean;
  /** Whether this stored message can be edited right now (e.g. idle). */
  canEdit(message: ChatMessage): boolean;
  onEdit(message: ChatMessage): void;
  /** Mobile long-press on a user message opens the edit/copy sheet. */
  onLongPress(message: ChatMessage): void;
}

interface RenderedMessage {
  el: HTMLElement;
  roleEl: HTMLElement;
  timeEl: HTMLElement;
  editBtn: HTMLButtonElement;
  reasoningEl: HTMLElement;
  attachmentsEl: HTMLElement;
  bodyEl: HTMLElement;
  toolsEl: HTMLElement;
  progressEl: HTMLElement;
  role: string;
  text: string;
  ts: number;
  streaming: boolean;
  reasoningEls: HTMLElement[];
  toolKeys: Map<string, string>;
  fileKeys: Map<string, string>;
  attachmentSignature: string;
  progress: string | null;
  message: ChatMessage;
}

function roleLabel(role: string): string {
  if (role === "user") return "You";
  if (role === "system") return "System";
  return "Sora";
}

function toolKey(name: string, phase: string, ok: boolean | undefined, summary?: string): string {
  return `${name}|${phase}|${ok ?? ""}|${summary ?? ""}`;
}

function fileKey(chip: { phase: string; ok?: boolean }): string {
  return `${chip.phase}|${chip.ok ?? ""}`;
}

/** One attachment chip inside a message box: thumbnail/player plus name and size. */
function attachmentNode(attachment: AttachmentMeta): HTMLElement {
  const node = el("div", `attach ${attachment.kind}`);
  const preview = previewFor(attachment.attachment_id);
  if (attachment.kind === "image" && preview) {
    const image = el("img", "attach-thumb");
    image.src = preview;
    image.alt = attachment.name;
    image.loading = "lazy";
    image.onclick = () => window.open(preview, "_blank");
    node.append(image);
  } else if (attachment.kind === "video" && preview) {
    const video = el("video", "attach-video");
    video.src = preview;
    video.controls = true;
    video.preload = "metadata";
    node.append(video);
  } else if (attachment.kind === "audio" && preview) {
    const audio = el("audio", "attach-audio");
    audio.src = preview;
    audio.controls = true;
    audio.preload = "metadata";
    node.append(audio);
  } else {
    // Reloaded from history (or a kind without a preview): metadata only.
    node.classList.add("no-preview");
    node.append(el("span", "attach-kind", attachment.kind));
  }
  const meta = el("div", "attach-meta");
  meta.append(el("span", "attach-name", attachment.name));
  const detail = [formatBytes(attachment.size)];
  if (attachment.duration_ms) detail.unshift(formatDuration(attachment.duration_ms));
  meta.append(el("span", "attach-size", detail.join(" · ")));
  node.append(meta);
  return node;
}

export class MessageList {
  private readonly rendered = new Map<string, RenderedMessage>();

  constructor(
    private readonly container: HTMLElement,
    private readonly actions: MessageActions,
  ) {}

  sync(messages: ChatMessage[]): void {
    const seen = new Set<string>();
    for (const message of messages) {
      seen.add(message.messageId);
      let entry = this.rendered.get(message.messageId);
      if (!entry) {
        entry = this.createMessageNode(message);
        this.rendered.set(message.messageId, entry);
      }
      this.updateMessageNode(entry, message);
    }
    for (const [id, entry] of this.rendered) {
      if (!seen.has(id)) {
        entry.el.remove();
        this.rendered.delete(id);
      }
    }
  }

  clear(): void {
    this.container.replaceChildren();
    this.rendered.clear();
  }

  private createMessageNode(message: ChatMessage): RenderedMessage {
    const article = el("article", `msg msg-${message.role} streaming`);

    const msgHead = el("div", "msg-head");
    const roleEl = el("span", "msg-role", roleLabel(message.role));
    const timeEl = el("span", "msg-time", formatClock(message.ts));
    const editBtn = el("button", "msg-action hidden", "Edit");
    editBtn.type = "button";
    editBtn.title = "Edit this message";
    msgHead.append(roleEl, timeEl, editBtn);

    const reasoningEl = el("div", "msg-reasoning");
    const attachmentsEl = el("div", "msg-attachments");
    const bodyEl = el("div", "msg-body");
    const toolsEl = el("div", "msg-tools");
    const progressEl = el("div", "msg-progress hidden");
    article.append(msgHead, reasoningEl, attachmentsEl, bodyEl, toolsEl, progressEl);

    const entry: RenderedMessage = {
      el: article,
      roleEl,
      timeEl,
      editBtn,
      reasoningEl,
      attachmentsEl,
      bodyEl,
      toolsEl,
      progressEl,
      role: message.role,
      text: "",
      ts: message.ts,
      streaming: !message.streaming,
      reasoningEls: [],
      toolKeys: new Map(),
      fileKeys: new Map(),
      attachmentSignature: "",
      progress: null,
      message,
    };
    editBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (this.actions.editAvailable() && this.actions.canEdit(entry.message)) {
        this.actions.onEdit(entry.message);
      }
    });
    this.bindLongPress(article, entry);
    this.container.append(article);
    return entry;
  }

  private bindLongPress(article: HTMLElement, entry: RenderedMessage): void {
    let pressTimer: ReturnType<typeof setTimeout> | null = null;
    let startX = 0;
    let startY = 0;
    const cancel = (): void => {
      if (pressTimer !== null) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
    };
    article.addEventListener(
      "touchstart",
      (event) => {
        if (!this.actions.editAvailable() || entry.message.role !== "user") return;
        const touch = event.touches[0];
        if (!touch) return;
        startX = touch.clientX;
        startY = touch.clientY;
        cancel();
        pressTimer = setTimeout(() => {
          pressTimer = null;
          this.actions.onLongPress(entry.message);
        }, 500);
      },
      { passive: true },
    );
    article.addEventListener(
      "touchmove",
      (event) => {
        const touch = event.touches[0];
        if (!touch) return;
        if (
          Math.abs(touch.clientX - startX) > 8 ||
          Math.abs(touch.clientY - startY) > 8
        ) {
          cancel();
        }
      },
      { passive: true },
    );
    article.addEventListener("touchend", cancel);
    article.addEventListener("touchcancel", cancel);
  }

  private rebuildReasoning(entry: RenderedMessage, message: ChatMessage): void {
    entry.reasoningEl.replaceChildren();
    entry.reasoningEls = [];
    for (const block of message.reasoning) {
      const details = el("details", `reasoning${block.done ? " done" : ""}`);
      const summary = el("summary", undefined, block.done ? "Reasoning" : "Reasoning…");
      const pre = el("pre", undefined, block.text);
      details.append(summary, pre);
      entry.reasoningEl.append(details);
      entry.reasoningEls.push(details);
    }
  }

  private updateMessageNode(entry: RenderedMessage, message: ChatMessage): void {
    entry.message = message;
    if (entry.role !== message.role) {
      entry.role = message.role;
      entry.el.className = `msg msg-${message.role}${message.streaming ? " streaming" : ""}`;
      entry.roleEl.textContent = roleLabel(message.role);
    }
    if (entry.ts !== message.ts) {
      entry.ts = message.ts;
      entry.timeEl.textContent = formatClock(message.ts);
    }
    if (entry.text !== message.text) {
      entry.text = message.text;
      entry.bodyEl.innerHTML = message.text
        ? renderMarkdown(message.text)
        : "";
    }
    if (entry.streaming !== message.streaming) {
      entry.streaming = message.streaming;
      entry.el.classList.toggle("streaming", message.streaming);
    }

    const editable = this.actions.editAvailable() && message.role === "user";
    entry.editBtn.classList.toggle("hidden", !editable);
    entry.editBtn.disabled = !editable || !this.actions.canEdit(message);

    // Reasoning blocks: rebuild on structural change, patch otherwise.
    if (entry.reasoningEls.length !== message.reasoning.length) {
      this.rebuildReasoning(entry, message);
    } else {
      for (let index = 0; index < message.reasoning.length; index += 1) {
        const block = message.reasoning[index];
        const details = entry.reasoningEls[index];
        const pre = details.querySelector("pre");
        if (pre && pre.textContent !== block.text) pre.textContent = block.text;
        const wantsDone = block.done;
        if (details.classList.contains("done") !== wantsDone) {
          details.classList.toggle("done", wantsDone);
          const summary = details.querySelector("summary");
          if (summary) summary.textContent = wantsDone ? "Reasoning" : "Reasoning…";
        }
      }
    }

    // Tool chips.
    for (const chip of message.tools) {
      const key = toolKey(chip.name, chip.phase, chip.ok, chip.summary);
      const existing = entry.toolKeys.get(chip.id);
      if (existing === key) continue;
      entry.toolKeys.set(chip.id, key);
      let chipEl = entry.toolsEl.querySelector<HTMLElement>(`[data-tool="${CSS.escape(chip.id)}"]`);
      if (!chipEl) {
        chipEl = el("span", "chip tool");
        chipEl.dataset.tool = chip.id;
        entry.toolsEl.append(chipEl);
      }
      chipEl.className = `chip tool ${chip.phase}${chip.ok === false ? " err" : ""}`;
      chipEl.textContent = chip.summary ? `${chip.name} · ${chip.summary}` : chip.name;
    }

    // File edit chips.
    for (const chip of message.fileEdits) {
      const key = fileKey(chip);
      const existing = entry.fileKeys.get(chip.path);
      if (existing === key) continue;
      entry.fileKeys.set(chip.path, key);
      let chipEl = entry.toolsEl.querySelector<HTMLElement>(`[data-file="${CSS.escape(chip.path)}"]`);
      if (!chipEl) {
        chipEl = el("span", "chip file");
        chipEl.dataset.file = chip.path;
        entry.toolsEl.append(chipEl);
      }
      chipEl.className = `chip file ${chip.phase}${chip.ok === false ? " err" : ""}`;
      chipEl.textContent = chip.path;
    }

    const progress = message.progress;
    if (entry.progress !== progress) {
      entry.progress = progress;
      entry.progressEl.classList.toggle("hidden", !progress);
      entry.progressEl.textContent = progress ?? "";
    }

    // Attachments (user turns that carried media). The preview marker makes a
    // strip rebuild once fetched bytes arrive after a reload.
    const attachmentSignature = message.attachments
      .map(
        (attachment) =>
          `${attachment.attachment_id}|${attachment.size}|${previewFor(attachment.attachment_id) ? "preview" : "chip"}`,
      )
      .join("\u0000");
    if (entry.attachmentSignature !== attachmentSignature) {
      entry.attachmentSignature = attachmentSignature;
      entry.attachmentsEl.replaceChildren();
      for (const attachment of message.attachments) {
        entry.attachmentsEl.append(attachmentNode(attachment));
      }
    }
  }
}
