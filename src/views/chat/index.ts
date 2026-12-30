// The chat view: streaming text, reasoning blocks, tool/file-edit chips, approvals,
// interrupt, model/effort selection, and message editing. It renders from the store;
// the ChatController owns the transcript.
//
// Modules: `./messages` renders bubbles and edit affordances, `./model-sheet` is the
// model/reasoning picker. This file owns the composer, the render loop, and interactions.

import { button, el, type ViewContext, type ViewModule } from "../../app";
import { protocolErrorCode } from "../../chat";
import {
  createPending,
  filesFrom,
  formatBytes,
  formatDuration,
  recordingSupported,
  startVoiceNote,
  uploadLimit,
  type PendingAttachment,
  type VoiceNoteRecorder,
} from "../../media";
import type { ChatMessage, QueuedSummary } from "../../store";
import { openSheet, sheetActionRow, type SheetHandle } from "../../ui/overlay";
import { MessageList } from "./messages";
import { openModelSheet } from "./model-sheet";

export const chatView: ViewModule = {
  mount(root: HTMLElement, ctx: ViewContext): () => void {
    const view = el("div", "view chat-view");

    const head = el("header", "view-head chat-head");
    const titleWrap = el("div", "view-title");
    const heading = el("h2", undefined, "Chat");
    const subtitle = el("span", "subtle", "unified conversation");
    titleWrap.append(heading, subtitle);
    const headActions = el("div", "view-actions");
    const modelPill = button("", "model-pill");
    modelPill.classList.add("hidden");
    modelPill.title = "Choose model and reasoning effort";
    const interruptBtn = button("Stop", "btn danger");
    interruptBtn.disabled = true;
    headActions.append(modelPill, interruptBtn);
    head.append(titleWrap, headActions);

    const pairingBanner = el("div", "banner pairing hidden");
    const emptyState = el("div", "empty-state");
    const messagesEl = el("div", "messages");
    // Open rendered Markdown links in the system browser instead of navigating
    // the webview away from the app.
    messagesEl.addEventListener("click", (event) => {
      const anchor = (event.target as Element | null)?.closest("a");
      if (!anchor) return;
      const href = anchor.getAttribute("href") ?? "";
      if (!/^(https?:|mailto:)/i.test(href)) return;
      event.preventDefault();
      window.open(href, "_blank", "noopener,noreferrer");
    });
    const waitingEl = el("div", "chat-waiting hidden");
    waitingEl.append(
      el("span", "waiting-dots", "•••"),
      el("span", undefined, "Sora is thinking…"),
    );
    const approvalsEl = el("div", "approvals");
    const scrollFab = button("↓", "scroll-fab hidden");
    scrollFab.type = "button";
    scrollFab.title = "Scroll to the latest message";

    const composer = el("form", "composer");
    const editBar = el("div", "edit-bar hidden");
    const editBarText = el("span", "edit-bar-text");
    const editCancelBtn = button("Cancel", "btn ghost small");
    editBar.append(editBarText, editCancelBtn);
    const pendingStrip = el("div", "composer-attachments");
    const composerRow = el("div", "composer-row");
    const plusBtn = button("+", "btn ghost plus-btn");
    plusBtn.type = "button";
    plusBtn.title = "Add an attachment";
    const attachBtn = button("Attach", "btn ghost attach-btn");
    const fileInput = el("input", "hidden-file");
    fileInput.type = "file";
    fileInput.multiple = true;
    const recordBtn = button("Record", "btn ghost record-btn");
    const input = el("textarea", "composer-input");
    input.rows = 2;
    input.setAttribute("enterkeyhint", "send");
    const queueBtn = button("Queue", "btn ghost");
    queueBtn.classList.add("hidden");
    queueBtn.title = "Send when the running turn ends (Enter)";
    const sendBtn = button("Send", "btn primary");
    sendBtn.type = "submit";
    composerRow.append(plusBtn, attachBtn, fileInput, recordBtn, input, queueBtn, sendBtn);
    composer.append(editBar, pendingStrip, composerRow);

    view.append(
      head,
      pairingBanner,
      emptyState,
      messagesEl,
      waitingEl,
      approvalsEl,
      scrollFab,
      composer,
    );
    root.append(view);

    // --- shared state ---------------------------------------------------------

    let pending: PendingAttachment[] = [];
    let sending = false;
    let recorder: VoiceNoteRecorder | null = null;
    let recordStartedAt = 0;
    let recordTick: ReturnType<typeof setInterval> | null = null;
    let editing: { messageId: string } | null = null;
    let sendMode: "send" | "stop" = "send";
    const failures = new Map<string, string>();

    const editAvailable = (): boolean => ctx.store.get().features.includes("chat_edit");
    const canEditMessage = (message: ChatMessage): boolean =>
      editAvailable() &&
      message.role === "user" &&
      !ctx.store.get().chatBusy &&
      !sending &&
      recorder === null;

    // --- message list ---------------------------------------------------------

    const messageList = new MessageList(messagesEl, {
      editAvailable,
      canEdit: canEditMessage,
      onEdit: (message) => beginEdit(message),
      onLongPress: (message) => openMessageActions(message),
    });

    // --- edit mode ------------------------------------------------------------

    const beginEdit = (message: ChatMessage): void => {
      if (!canEditMessage(message)) return;
      editing = { messageId: message.messageId };
      input.value = message.text;
      pending = [];
      failures.clear();
      renderPending();
      syncEditBar();
      syncHeader();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    };

    const cancelEdit = (): void => {
      editing = null;
      input.value = "";
      syncEditBar();
      syncHeader();
    };

    const confirmRemoveSuffix = (): Promise<boolean> =>
      new Promise((resolve) => {
        let settled = false;
        const wrapper = el("div", "confirm-sheet");
        wrapper.append(
          el(
            "p",
            "confirm-text",
            "Editing this message removes every message after it. Continue?",
          ),
        );
        const row = el("div", "sheet-actions");
        const cancel = button("Cancel", "btn ghost");
        const confirm = button("Edit & resend", "btn primary");
        row.append(cancel, confirm);
        wrapper.append(row);
        const sheet = openSheet(wrapper, {
          title: "Edit message",
          onClose: () => {
            if (settled) return;
            settled = true;
            resolve(false);
          },
        });
        cancel.onclick = () => sheet.close();
        confirm.onclick = () => {
          settled = true;
          resolve(true);
          sheet.close();
        };
      });

    const openMessageActions = (message: ChatMessage): void => {
      let sheet: SheetHandle | null = null;
      const wrapper = el("div", "action-sheet");
      if (canEditMessage(message)) {
        wrapper.append(
          sheetActionRow(
            "Edit message",
            () => {
              sheet?.close();
              beginEdit(message);
            },
            { description: "Resend with new text; later messages are removed" },
          ),
        );
      }
      wrapper.append(
        sheetActionRow("Copy text", () => {
          sheet?.close();
          void navigator.clipboard
            ?.writeText(message.text)
            .then(() => ctx.actions.toast("copied"))
            .catch(() => ctx.actions.toast("copy failed", "error"));
        }),
      );
      sheet = openSheet(wrapper, { title: "Message" });
    };

    const syncEditBar = (): void => {
      if (
        editing &&
        !ctx.store
          .get()
          .messages.some((message) => message.messageId === editing?.messageId)
      ) {
        editing = null;
        input.value = "";
      }
      editBar.classList.toggle("hidden", editing === null);
      editBarText.textContent =
        "Editing your message — later messages are re-answered. Save to resend.";
    };

    // --- approvals ----------------------------------------------------------

    const syncApprovals = (): void => {
      const state = ctx.store.get();
      approvalsEl.replaceChildren();
      for (const approval of state.approvals) {
        const card = el("div", "approval");
        const text = el("div", "approval-text");
        text.append(el("strong", undefined, `${approval.tool} wants approval`));
        text.append(el("span", undefined, approval.summary));
        if (approval.argsPreview) {
          const pre = el("pre", "approval-args", approval.argsPreview);
          text.append(pre);
        }
        const buttons = el("div", "approval-actions");
        const approveBtn = button("Approve", "btn primary");
        const denyBtn = button("Deny", "btn ghost");
        approveBtn.onclick = () => {
          void ctx.actions.approve(approval.approvalId);
        };
        denyBtn.onclick = () => {
          void ctx.actions.deny(approval.approvalId);
        };
        buttons.append(approveBtn, denyBtn);
        card.append(text, buttons);
        approvalsEl.append(card);
      }
    };

    // --- banner / header / composer -----------------------------------------

    /** While a turn runs the primary button becomes Stop, so it is never hidden. */
    const setSendMode = (mode: "send" | "stop"): void => {
      if (mode === sendMode) return;
      sendMode = mode;
      if (mode === "stop") {
        sendBtn.textContent = "Stop";
        sendBtn.className = "btn danger";
        sendBtn.type = "button";
        sendBtn.onclick = () => void stopTurn();
      } else {
        sendBtn.textContent = "Send";
        sendBtn.className = "btn primary";
        sendBtn.type = "submit";
        sendBtn.onclick = null;
      }
    };

    const syncHeader = (): void => {
      const state = ctx.store.get();
      const connected = state.status.state === "connected";
      const canChat = connected && state.paired;
      const busy = state.chatBusy;
      const isEditing = editing !== null;
      const canCompose = canChat && !busy && !sending && recorder === null;
      setSendMode(busy ? "stop" : "send");
      if (!busy) sendBtn.textContent = isEditing ? "Save & resend" : "Send";
      interruptBtn.disabled = !connected || !busy;
      // The draft box stays editable while a turn runs, like before.
      input.disabled = !canChat;
      sendBtn.disabled = busy ? !connected : !canCompose;
      attachBtn.disabled = !canCompose || isEditing;
      recordBtn.disabled = !canCompose || isEditing;
      plusBtn.disabled = !canCompose || isEditing;
      attachBtn.classList.toggle("hidden", busy || isEditing);
      recordBtn.classList.toggle("hidden", busy || isEditing || !recordingSupported());
      plusBtn.classList.toggle("hidden", busy || !canCompose || isEditing);
      queueBtn.classList.toggle("hidden", !busy || isEditing);
      queueBtn.disabled = !canChat;
      input.placeholder = !connected
        ? "Not connected — pick a profile and connect."
        : !state.paired
          ? "Pair this device to start chatting."
          : isEditing
            ? "Edit your message…"
            : busy
              ? "Sora is answering · Enter queues · Esc stops"
              : "Message Sora… (Enter to send, Shift+Enter for a newline)";

      const options = state.chatOptions;
      const showPill = state.features.includes("chat_options") && options !== null;
      modelPill.classList.toggle("hidden", !showPill);
      if (showPill && options) {
        const effort = options.effective_reasoning_effort ?? "default";
        modelPill.textContent = `${options.model} · ${effort}`;
        modelPill.dataset.effort = effort;
      }
    };

    modelPill.addEventListener("click", () => {
      openModelSheet(ctx, modelPill);
    });

    const stopTurn = async (): Promise<void> => {
      try {
        await ctx.actions.interrupt();
      } catch (error) {
        if (protocolErrorCode(error) === "no_turn") {
          ctx.actions.toast("that turn already finished");
          syncHeader();
          return;
        }
        ctx.actions.toast(`interrupt failed: ${String(error)}`, "error");
      }
    };

    const syncPairingBanner = (): void => {
      const { pairing } = ctx.store.get();
      pairingBanner.replaceChildren();
      pairingBanner.classList.toggle("hidden", pairing === null);
      if (!pairing) return;
      const text = el("div", "banner-text");
      text.append(el("strong", undefined, "Pairing required"));
      const line = el("span");
      const command = el("code", undefined, `sora-desktop pairing approve ${pairing.code}`);
      line.append(
        "On the bridge host, run ",
        command,
        " — this device updates automatically.",
      );
      text.append(line);
      if (pairing.reason && pairing.reason !== "missing") {
        text.append(el("span", "subtle", `Reason: ${pairing.reason}`));
      }
      pairingBanner.append(text, el("span", "pairing-code", pairing.code));
    };

    const syncEmptyState = (): void => {
      const state = ctx.store.get();
      const empty = state.messages.length === 0;
      emptyState.classList.toggle("hidden", !empty);
      if (!empty) return;
      emptyState.replaceChildren();
      if (state.status.state !== "connected") {
        if (state.profiles.profiles.length === 0) {
          const line = el("div", "empty-state-row");
          line.append(el("p", undefined, "No connection profile yet."));
          const openSettings = button("Open Settings", "btn ghost small");
          openSettings.onclick = () => ctx.actions.navigate("settings");
          line.append(openSettings);
          emptyState.append(line);
        } else {
          emptyState.append(
            el("p", undefined, "Not connected. Choose a profile in the top bar and press Connect."),
          );
        }
      } else if (!state.paired) {
        emptyState.append(el("p", undefined, "Waiting for device approval — see the pairing banner."));
      } else {
        emptyState.append(
          el("p", undefined, "Connected. Say hello — this is your conversation with Sora."),
        );
      }
    };

    // --- composer: attachments, voice notes, drag & drop ----------------------

    const queuedNode = (item: QueuedSummary): HTMLElement => {
      const chip = el("div", "attach-pending queued");
      chip.append(el("span", "attach-kind", "queued"));
      const meta = el("div", "attach-meta");
      meta.append(el("span", "attach-name", item.text));
      meta.append(el("span", "attach-size", "sends when this turn ends"));
      chip.append(meta);
      const remove = button("✕", "btn ghost small");
      remove.title = "Remove from the queue";
      remove.onclick = () => {
        ctx.actions.unqueue(item.id);
        syncHeader();
      };
      chip.append(remove);
      return chip;
    };

    const pendingNode = (attachment: PendingAttachment): HTMLElement => {
      const failure = failures.get(attachment.id);
      const chip = el("div", `attach-pending ${attachment.kind}${failure ? " err" : ""}`);
      if (attachment.previewUrl && attachment.kind === "image") {
        const thumb = el("img", "attach-thumb small");
        thumb.src = attachment.previewUrl;
        thumb.alt = attachment.name;
        chip.append(thumb);
      } else {
        chip.append(el("span", "attach-kind", attachment.kind));
      }
      const meta = el("div", "attach-meta");
      meta.append(el("span", "attach-name", attachment.name));
      const detail = [formatBytes(attachment.size)];
      if (attachment.durationMs) detail.unshift(formatDuration(attachment.durationMs));
      if (attachment.remote) detail.push("uploaded");
      meta.append(el("span", "attach-size", failure ?? detail.join(" · ")));
      chip.append(meta);
      const remove = button("✕", "btn ghost small");
      remove.title = "Remove attachment";
      remove.onclick = () => {
        pending = pending.filter((candidate) => candidate.id !== attachment.id);
        failures.delete(attachment.id);
        renderPending();
        syncHeader();
      };
      chip.append(remove);
      return chip;
    };

    const renderPending = (): void => {
      pendingStrip.replaceChildren();
      const queued = ctx.store.get().queued;
      const visible = pending.length > 0 || recorder !== null || queued.length > 0;
      pendingStrip.classList.toggle("hidden", !visible);
      pendingStrip.classList.toggle("busy", sending);
      for (const item of queued) pendingStrip.append(queuedNode(item));
      if (recorder) {
        const chip = el("div", "attach-pending recording");
        chip.append(el("span", "attach-kind", "rec"));
        const meta = el("div", "attach-meta");
        meta.append(el("span", "attach-name", "Recording…"));
        meta.append(
          el("span", "attach-size", formatDuration(Date.now() - recordStartedAt)),
        );
        chip.append(meta);
        const actions = el("div", "attach-actions");
        const stop = button("Use note", "btn ghost small");
        stop.onclick = () => {
          void finishRecording();
        };
        const cancel = button("✕", "btn ghost small");
        cancel.title = "Discard the recording";
        cancel.onclick = () => cancelRecording();
        actions.append(stop, cancel);
        chip.append(actions);
        pendingStrip.append(chip);
      }
      for (const attachment of pending) pendingStrip.append(pendingNode(attachment));
    };

    const addFiles = (list: FileList | null | undefined): void => {
      const files = filesFrom(list);
      if (files.length === 0) return;
      if (editing) {
        ctx.actions.toast("editing a message is text-only — finish or cancel the edit first");
        return;
      }
      const limit = uploadLimit();
      let oversized = 0;
      for (const file of files) {
        if (file.size > limit) {
          oversized += 1;
          continue;
        }
        pending.push(createPending(file));
      }
      if (oversized > 0) {
        ctx.actions.toast(
          `${oversized} file(s) are larger than ${formatBytes(limit)}`,
          "error",
        );
      }
      renderPending();
      syncHeader();
    };

    const startRecording = async (): Promise<void> => {
      if (!recordingSupported()) {
        ctx.actions.toast("voice notes are not available in this webview", "error");
        return;
      }
      try {
        recorder = await startVoiceNote();
      } catch (error) {
        recorder = null;
        ctx.actions.toast(`microphone unavailable: ${String(error)}`, "error");
        return;
      }
      recordStartedAt = Date.now();
      recordBtn.textContent = "Stop";
      renderPending();
      syncHeader();
      recordTick = setInterval(() => {
        const chip = pendingStrip.querySelector(".attach-pending.recording .attach-size");
        if (chip) chip.textContent = formatDuration(Date.now() - recordStartedAt);
      }, 250);
    };

    const finishRecording = async (): Promise<void> => {
      const active = recorder;
      if (!active) return;
      recorder = null;
      if (recordTick !== null) {
        clearInterval(recordTick);
        recordTick = null;
      }
      recordBtn.textContent = "Record";
      try {
        const note = await active.finish();
        if (note) pending.push(note);
        else ctx.actions.toast("nothing was recorded", "error");
      } catch (error) {
        ctx.actions.toast(`recording failed: ${String(error)}`, "error");
      }
      renderPending();
      syncHeader();
    };

    const cancelRecording = (): void => {
      const active = recorder;
      if (!active) return;
      recorder = null;
      if (recordTick !== null) {
        clearInterval(recordTick);
        recordTick = null;
      }
      recordBtn.textContent = "Record";
      active.cancel();
      renderPending();
      syncHeader();
    };

    plusBtn.onclick = () => {
      if (editing || ctx.store.get().chatBusy || sending || recorder !== null) return;
      let sheet: SheetHandle | null = null;
      const wrapper = el("div", "action-sheet");
      wrapper.append(
        sheetActionRow(
          "Photo or file",
          () => {
            sheet?.close();
            fileInput.click();
          },
          { description: "Images, documents, audio, and video" },
        ),
      );
      wrapper.append(
        sheetActionRow(
          "Voice note",
          () => {
            sheet?.close();
            void startRecording();
          },
          { description: "Record a message with the microphone" },
        ),
      );
      sheet = openSheet(wrapper, { title: "Add to message" });
    };

    // --- render loop ---------------------------------------------------------

    let queuedSignature = "";
    const syncQueueStrip = (): void => {
      const signature = ctx.store
        .get()
        .queued.map((item) => item.id)
        .join("|");
      if (signature === queuedSignature) return;
      queuedSignature = signature;
      renderPending();
    };

    let nearBottom = true;
    const syncScrollFab = (): void => {
      const distance = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
      scrollFab.classList.toggle(
        "hidden",
        distance < 80 || ctx.store.get().messages.length === 0,
      );
    };
    messagesEl.addEventListener("scroll", syncScrollFab, { passive: true });
    scrollFab.onclick = () => {
      nearBottom = true;
      messagesEl.scrollTop = messagesEl.scrollHeight;
      syncScrollFab();
    };

    const render = (): void => {
      const state = ctx.store.get();
      waitingEl.classList.toggle("hidden", !state.chatWaiting);
      const distance = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
      nearBottom = distance < 80;
      messageList.sync(state.messages);
      syncApprovals();
      syncHeader();
      syncQueueStrip();
      syncPairingBanner();
      syncEmptyState();
      syncEditBar();
      if (nearBottom) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
      syncScrollFab();
    };

    const unsubscribe = ctx.store.subscribe(render);
    render();

    // --- interactions ---------------------------------------------------------

    const submit = async (): Promise<void> => {
      if (recorder !== null) {
        ctx.actions.toast("finish or discard the voice note first");
        return;
      }
      if (sending) {
        // An upload or the previous send is still in flight; Enter used to be a
        // silent no-op here, which read as "my message vanished".
        ctx.actions.toast("still sending the previous message…");
        return;
      }
      if (editing) {
        const text = input.value;
        if (!text.trim()) {
          ctx.actions.toast("a message cannot be empty");
          input.focus();
          return;
        }
        if (pending.length > 0) {
          ctx.actions.toast("editing a message is text-only — remove the attachments first");
          return;
        }
        if (ctx.store.get().chatBusy) {
          ctx.actions.toast("Sora is answering — try editing again when the turn ends", "error");
          return;
        }
        const messages = ctx.store.get().messages;
        const index = messages.findIndex((message) => message.messageId === editing?.messageId);
        if (index < 0) {
          cancelEdit();
          return;
        }
        if (index < messages.length - 1) {
          const confirmed = await confirmRemoveSuffix();
          if (!confirmed) return;
        }
        const targetId = editing.messageId;
        sending = true;
        syncHeader();
        try {
          const ok = await ctx.actions.editMessage(targetId, text);
          if (ok) {
            editing = null;
            input.value = "";
            syncEditBar();
          }
        } finally {
          sending = false;
          syncHeader();
        }
        return;
      }
      const text = input.value;
      if (!text.trim() && pending.length === 0) return;
      if (ctx.store.get().chatBusy) {
        // One turn at a time: deliver this when the running one ends.
        if (pending.length > 0) {
          ctx.actions.toast("Sora is answering — attachments can't be queued; wait for the turn");
          return;
        }
        if (ctx.actions.queueMessage(text)) {
          input.value = "";
          input.focus();
        }
        return;
      }
      const batch = pending;
      sending = true;
      failures.clear();
      renderPending();
      syncHeader();
      input.value = "";
      try {
        await ctx.actions.sendChat(text, batch);
        pending = [];
      } catch (error) {
        if (input.value.length === 0) input.value = text;
        input.focus();
        for (const attachment of batch) {
          if (!attachment.remote) failures.set(attachment.id, "not uploaded");
        }
        const code = protocolErrorCode(error);
        if (code === "busy") {
          ctx.actions.toast(
            "Sora is already answering (started from another window or device) — try again when the turn ends",
            "error",
          );
        } else {
          ctx.actions.toast(`send failed: ${String(error)}`, "error");
        }
      } finally {
        sending = false;
        renderPending();
        syncHeader();
      }
    };

    composer.addEventListener("submit", (event) => {
      event.preventDefault();
      void submit();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey) return;
      event.preventDefault();
      void submit();
    });
    queueBtn.onclick = () => {
      const text = input.value;
      if (!text.trim()) return;
      if (ctx.actions.queueMessage(text)) {
        input.value = "";
        input.focus();
      }
    };
    editCancelBtn.onclick = () => cancelEdit();
    attachBtn.onclick = () => fileInput.click();
    fileInput.onchange = () => {
      addFiles(fileInput.files);
      fileInput.value = "";
    };
    recordBtn.onclick = () => {
      if (recorder === null) void startRecording();
      else void finishRecording();
    };
    input.addEventListener("paste", (event) => {
      const files = event.clipboardData?.files;
      if (files && files.length > 0) {
        event.preventDefault();
        addFiles(files);
      }
    });

    let dragDepth = 0;
    view.addEventListener("dragenter", (event) => {
      event.preventDefault();
      dragDepth += 1;
      view.classList.add("dropping");
    });
    view.addEventListener("dragover", (event) => {
      event.preventDefault();
    });
    view.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) view.classList.remove("dropping");
    });
    view.addEventListener("drop", (event) => {
      event.preventDefault();
      dragDepth = 0;
      view.classList.remove("dropping");
      if (event.dataTransfer && event.dataTransfer.files.length > 0) {
        addFiles(event.dataTransfer.files);
      }
    });
    interruptBtn.onclick = () => {
      void stopTurn();
    };
    view.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && ctx.store.get().chatBusy) {
        event.preventDefault();
        void stopTurn();
      }
    });

    return () => {
      unsubscribe();
      if (recordTick !== null) clearInterval(recordTick);
      recorder?.cancel();
    };
  },
};
