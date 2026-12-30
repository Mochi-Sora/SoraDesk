// Model + reasoning effort selector. Popover under the chat header pill on
// desktop, bottom sheet on mobile. Backed by `chat.options` / `chat.options.set`.

import { button, el, type ViewContext } from "../../app";
import { formatTokens } from "../../format";
import type { ChatModelOption } from "../../protocol";
import { openSheet } from "../../ui/overlay";

export function openModelSheet(ctx: ViewContext, anchor: HTMLElement | null): void {
  const options = ctx.store.get().chatOptions;
  if (!options) {
    ctx.actions.toast("model options are unavailable — update the bridge on this host", "error");
    return;
  }

  let selectedModel = options.model;
  let selectedEffort: string | null = options.reasoning_effort;

  const catalog: ChatModelOption[] = [...options.models];
  if (!catalog.some((item) => item.id === selectedModel)) {
    catalog.unshift({
      id: selectedModel,
      label: `${selectedModel} (current)`,
      context_window: 0,
      vision: false,
      reasoning_efforts: options.supported_efforts,
      default_reasoning_effort: options.default_reasoning_effort ?? "",
    });
  }

  const effortsFor = (modelId: string): string[] => {
    const found = options.models.find((item) => item.id === modelId);
    if (found) return found.reasoning_efforts ?? [];
    return modelId === options.model ? options.supported_efforts : [];
  };
  const defaultEffortFor = (modelId: string): string => {
    const found = options.models.find((item) => item.id === modelId);
    if (found) return found.default_reasoning_effort ?? "";
    return modelId === options.model ? options.default_reasoning_effort ?? "" : "";
  };

  const body = el("div", "model-sheet");
  const providerLine = el("p", "subtle model-provider");
  const modelsEl = el("div", "model-list");
  const effortsTitle = el("div", "sheet-section-title", "Reasoning effort");
  const effortsEl = el("div", "effort-list");
  const actionsEl = el("div", "sheet-actions");
  const applyBtn = button("Apply", "btn primary");
  const resetBtn = button("Reset effort to default", "btn ghost small");
  actionsEl.append(resetBtn, applyBtn);
  body.append(providerLine, modelsEl, effortsTitle, effortsEl, actionsEl);

  const handle = openSheet(body, {
    title: "Model & reasoning",
    anchor,
    className: "model-sheet-panel",
  });

  const render = (): void => {
    providerLine.textContent = `Provider: ${options.provider_label || options.provider}`;
    modelsEl.replaceChildren();
    for (const item of catalog) {
      const row = el("button", `model-row${item.id === selectedModel ? " selected" : ""}`);
      row.type = "button";
      row.append(el("span", "model-name", item.label || item.id));
      const metaParts: string[] = [];
      if (item.context_window > 0) metaParts.push(`${formatTokens(item.context_window)} context`);
      if (item.vision) metaParts.push("vision");
      if (item.id === options.model) metaParts.push("current");
      row.append(el("span", "model-meta", metaParts.join(" · ")));
      row.addEventListener("click", () => {
        if (selectedModel === item.id) return;
        selectedModel = item.id;
        selectedEffort = null;
        render();
      });
      modelsEl.append(row);
    }

    const efforts = effortsFor(selectedModel);
    const defaultEffort = defaultEffortFor(selectedModel);
    effortsEl.replaceChildren();
    const defaultRow = el("button", `effort-row${selectedEffort === null ? " selected" : ""}`);
    defaultRow.type = "button";
    defaultRow.append(el("span", "effort-name", "Default"));
    defaultRow.append(
      el(
        "span",
        "effort-hint",
        defaultEffort ? `model default: ${defaultEffort}` : "model default",
      ),
    );
    defaultRow.addEventListener("click", () => {
      selectedEffort = null;
      render();
    });
    effortsEl.append(defaultRow);
    if (efforts.length === 0) {
      effortsEl.append(
        el(
          "p",
          "subtle effort-empty",
          "This model does not expose a reasoning effort setting.",
        ),
      );
    } else {
      for (const effort of efforts) {
        const row = el("button", `effort-row${selectedEffort === effort ? " selected" : ""}`);
        row.type = "button";
        row.append(el("span", "effort-name", effort));
        if (effort === defaultEffort) row.append(el("span", "effort-hint", "model default"));
        row.addEventListener("click", () => {
          selectedEffort = effort;
          render();
        });
        effortsEl.append(row);
      }
    }
    applyBtn.disabled =
      selectedModel === options.model && selectedEffort === options.reasoning_effort;
    resetBtn.disabled = selectedModel === options.model && options.reasoning_effort === null;
  };

  applyBtn.addEventListener("click", () => {
    void (async () => {
      const changes: { model?: string; reasoning_effort?: string | null } = {};
      if (selectedModel !== options.model) changes.model = selectedModel;
      if (selectedEffort !== options.reasoning_effort) {
        changes.reasoning_effort = selectedEffort;
      }
      applyBtn.disabled = true;
      const ok = await ctx.actions.setChatOptions(changes);
      if (ok) handle.close();
      else render();
    })();
  });
  resetBtn.addEventListener("click", () => {
    void (async () => {
      const changes: { model?: string; reasoning_effort?: string | null } = {};
      if (selectedModel !== options.model) changes.model = selectedModel;
      if (options.reasoning_effort !== null) changes.reasoning_effort = null;
      if (Object.keys(changes).length === 0) {
        handle.close();
        return;
      }
      resetBtn.disabled = true;
      const ok = await ctx.actions.setChatOptions(changes);
      if (ok) handle.close();
      else render();
    })();
  });

  render();
}
