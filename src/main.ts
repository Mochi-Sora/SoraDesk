// App shell: sidebar, top bar (profile picker, status, connect), hash router, and all
// event wiring between the protocol client, the chat controller, and the store.

import { button, el, type Actions, type ViewContext } from "./app";
import { ChatController, protocolErrorCode } from "./chat";
import { Client } from "./connection/client";
import {
  deleteProfile as deleteProfileRequest,
  forgetSshHostKey as forgetSshHostKeyRequest,
  importSshKey as importSshKeyRequest,
  isMobile,
  isTauri,
  listProfiles,
  setActiveProfile as setActiveProfileRequest,
  setDeviceToken as setDeviceTokenRequest,
  setDevPort as setDevPortRequest,
  upsertProfile as upsertProfileRequest,
  type Profile,
} from "./connection/profiles";
import { errorText, truncate } from "./format";
import { gatewayCli, localGatewayStatus, remoteFrameworkUpdateOverSsh } from "./connection/gateway";
import { adoptGatewayLimits } from "./media";
import {
  payload,
  type ApprovalPayload,
  type CalendarListResult,
  type ChatOptionsResult,
  type MemoryStats,
  type SpecialistsListResult,
  type TurnEndPayload,
} from "./protocol";
import { createStore, type AppState } from "./store";
import { closeAllSheets, openSheet } from "./ui/overlay";
import { chatView } from "./views/chat/index";
import { calendarView } from "./views/calendar";
import { memoriesView } from "./views/memories";
import { settingsView } from "./views/settings";
import { specialistsView } from "./views/specialists";

const initialState: AppState = {
  profiles: { profiles: [], activeId: null },
  status: { state: "disconnected", mode: null, detail: null, attempt: 0, profileId: null },
  paired: false,
  pairing: null,
  features: [],
  chatOptions: null,
  chatBusy: false,
  chatWaiting: false,
  messages: [],
  queued: [],
  approvals: [],
  calendar: [],
  memory: null,
  specialists: [],
  specialistsStore: "",
  lastError: null,
  devMode: !isTauri,
};

const store = createStore(initialState);
const client = new Client();
const chat = new ChatController(client, store, (message, kind) => toast(message, kind));
let historyUnavailableNotified = false;

// Keep the mobile shell sized to the visual viewport when the keyboard opens.
if (isMobile) {
  document.documentElement.classList.add("is-mobile");
  const viewport = window.visualViewport;
  const updateViewport = (): void => {
    const height = viewport?.height ?? window.innerHeight;
    document.documentElement.style.setProperty("--app-height", `${Math.round(height)}px`);
    const keyboard =
      viewport !== null && window.innerHeight - viewport.height > 120;
    document.documentElement.classList.toggle("keyboard-open", keyboard);
  };
  viewport?.addEventListener("resize", updateViewport);
  window.addEventListener("orientationchange", () => {
    setTimeout(updateViewport, 150);
  });
  updateViewport();
}

// --- shell -------------------------------------------------------------------

const app = document.getElementById("app");
if (!app) throw new Error("#app is missing from index.html");
app.replaceChildren();

const sidebar = el("aside", "sidebar");
const brand = el("div", "brand");
brand.append(el("span", "brand-mark", "S"), el("span", "brand-name", "SoraDesk"));
const nav = el("nav", "nav");

const routes = [
  { id: "chat", label: "Chat", view: chatView },
  { id: "calendar", label: "Calendar", view: calendarView },
  { id: "specialists", label: "Specialists", view: specialistsView },
  { id: "memories", label: "Memories", view: memoriesView },
  { id: "settings", label: "Settings", view: settingsView },
];
const navButtons = new Map<string, HTMLButtonElement>();
const NAV_ICONS: Record<string, string> = {
  chat: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v7A2.5 2.5 0 0 1 17.5 15H10l-4.5 4v-4H6.5A2.5 2.5 0 0 1 4 12.5z"/>',
  calendar:
    '<rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 9.5h17M8 3.5v3M16 3.5v3"/>',
  specialists:
    '<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="9" r="2.4"/><path d="M15.5 14.6a4.2 4.2 0 0 1 5 4.4"/>',
  memories:
    '<path d="M12 4c-2.2-1.6-5-1.4-7 .4v13.2c2-1.8 4.8-2 7-.4 2.2-1.6 5-1.4 7 .4V4.4c-2-1.8-4.8-2-7-.4z"/><path d="M12 4v13.2"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M5.9 5.9l1.4 1.4M16.7 16.7l1.4 1.4M18.1 5.9l-1.4 1.4M7.3 16.7l-1.4 1.4"/>',
};
const navIcon = (id: string): SVGSVGElement => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "nav-icon");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = NAV_ICONS[id] ?? NAV_ICONS.chat;
  return svg;
};
for (const route of routes) {
  const navButton = el("button", "nav-item");
  navButton.type = "button";
  navButton.append(navIcon(route.id), el("span", "nav-label", route.label));
  navButton.title = route.label;
  navButton.onclick = () => navigate(route.id);
  nav.append(navButton);
  navButtons.set(route.id, navButton);
}
const sidebarFoot = el("div", "sidebar-foot");
sidebar.append(brand, nav, sidebarFoot);

const main = el("div", "main");
const topbar = el("header", "topbar");
const profileSelect = el("select", "select");
const statusChip = el("span", "status-chip");
const statusText = el("span", "status-text");
const statusMore = el("span", "status-more", "›");
statusChip.append(statusText, statusMore);
const connectBtn = button("Connect", "btn primary");
topbar.append(profileSelect, statusChip, connectBtn);
const viewHost = el("div", "view-host");
main.append(topbar, viewHost);

const toasts = el("div", "toasts");
app.append(sidebar, main, toasts);

const toast = (message: string, kind: "info" | "error" = "info"): void => {
  const node = el("div", `toast${kind === "error" ? " error" : ""}`, message);
  toasts.append(node);
  setTimeout(() => {
    node.remove();
  }, 7000);
};

// --- router ------------------------------------------------------------------

let current: { id: string; cleanup: () => void } | null = null;

const renderRoute = (): void => {
  const requested = location.hash.replace(/^#\//, "") || "chat";
  const route = routes.find((candidate) => candidate.id === requested) ?? routes[0];
  if (current?.id === route.id) return;
  closeAllSheets();
  current?.cleanup();
  viewHost.replaceChildren();
  const cleanup = route.view.mount(viewHost, ctx);
  current = { id: route.id, cleanup };
  for (const [id, navButton] of navButtons) {
    navButton.classList.toggle("active", id === route.id);
  }
};

const navigate = (route: string): void => {
  const target = `#/${route}`;
  if (location.hash === target) {
    renderRoute();
  } else {
    location.hash = target;
  }
};

window.addEventListener("hashchange", renderRoute);

// --- actions -----------------------------------------------------------------

const actions: Actions = {
  async connect(profileId) {
    const state = store.get();
    const id = profileId ?? state.profiles.activeId;
    const profile = state.profiles.profiles.find((candidate) => candidate.id === id);
    if (!profile) {
      toast("no profile selected", "error");
      return;
    }
    try {
      chat.reset();
      await client.connect(profile);
    } catch (error) {
      toast(`connect failed: ${errorText(error)}`, "error");
    }
  },
  async disconnect() {
    await client.disconnect();
  },
  async sendChat(text, attachments) {
    await chat.send(text, attachments ?? []);
  },
  queueMessage(text) {
    // The queued chip above the composer is the feedback; no toast.
    return chat.queueMessage(text);
  },
  unqueue(id) {
    chat.unqueue(id);
  },
  async interrupt() {
    await chat.interrupt();
  },
  async editMessage(messageId, text) {
    try {
      await chat.editMessage(messageId, text);
      return true;
    } catch (error) {
      const code = protocolErrorCode(error);
      toast(
        code === "busy"
          ? "Sora is answering — try editing again when the turn ends"
          : `edit failed: ${errorText(error)}`,
        "error",
      );
      void chat.loadHistory().catch(() => undefined);
      return false;
    }
  },
  async refreshChatOptions() {
    const state = store.get();
    if (state.status.state !== "connected" || !state.paired) return;
    if (!state.features.includes("chat_options")) {
      store.set({ chatOptions: null });
      return;
    }
    try {
      const options = await client.request<ChatOptionsResult>("chat.options");
      store.set({ chatOptions: options });
    } catch (error) {
      toast(`model options: ${errorText(error)}`, "error");
    }
  },
  async setChatOptions(changes) {
    try {
      const options = await client.request<ChatOptionsResult>(
        "chat.options.set",
        changes as Record<string, unknown>,
      );
      store.set({ chatOptions: options });
      return true;
    } catch (error) {
      toast(`model settings: ${errorText(error)}`, "error");
      return false;
    }
  },
  async refreshCalendar() {
    const state = store.get();
    if (state.status.state !== "connected" || !state.paired) return;
    try {
      const result = await client.request<CalendarListResult>("calendar.list", {
        limit: 200,
      });
      store.set({ calendar: result.items ?? [] });
    } catch (error) {
      toast(`calendar: ${errorText(error)}`, "error");
    }
  },
  async refreshMemory() {
    const state = store.get();
    if (state.status.state !== "connected" || !state.paired) return;
    try {
      const memory = await client.request<MemoryStats>("memory.stats");
      store.set({ memory });
    } catch (error) {
      toast(`memory: ${errorText(error)}`, "error");
    }
  },
  async refreshSpecialists() {
    const state = store.get();
    if (state.status.state !== "connected" || !state.paired) return;
    if (!state.features.includes("specialists")) {
      store.set({ specialists: [], specialistsStore: "" });
      return;
    }
    try {
      const result = await client.request<SpecialistsListResult>("specialists.list");
      store.set({
        specialists: result.specialists ?? [],
        specialistsStore: result.store ?? "",
      });
    } catch (error) {
      toast(`specialists: ${errorText(error)}`, "error");
    }
  },
  async setSpecialistStatus(id, status) {
    try {
      await client.request("specialists.set_status", { id, status });
      await actions.refreshSpecialists();
    } catch (error) {
      toast(`specialists: ${errorText(error)}`, "error");
    }
  },
  async deleteSpecialist(id) {
    try {
      await client.request("specialists.delete", { id });
      await actions.refreshSpecialists();
    } catch (error) {
      toast(`specialists: ${errorText(error)}`, "error");
    }
  },
  async promoteSpecialist(id) {
    try {
      await client.request("specialists.promote", { id });
      await actions.refreshSpecialists();
    } catch (error) {
      toast(`specialists: ${errorText(error)}`, "error");
    }
  },
  async updateRemoteFramework() {
    const state = store.get();
    if (state.status.state !== "connected" || !state.paired) {
      throw new Error("connect to this profile before updating its framework");
    }
    if (!state.features.includes("framework_update")) {
      throw new Error(
        "this bridge does not advertise framework updates; update the sora-desktop bridge on that host first",
      );
    }
    return client.request<{ started: boolean; restart: boolean }>("framework.update");
  },
  async updateRemoteFrameworkOverSsh() {
    const state = store.get();
    const profile = state.profiles.profiles.find(
      (candidate) => candidate.id === state.profiles.activeId,
    );
    if (!profile || profile.mode !== "ssh") {
      throw new Error("select an SSH profile before updating over SSH");
    }
    return remoteFrameworkUpdateOverSsh(profile.id);
  },
  async approve(approvalId) {
    try {
      await client.request("approve", { approval_id: approvalId });
    } catch (error) {
      toast(`approve failed: ${errorText(error)}`, "error");
    }
    store.set({ approvals: store.get().approvals.filter((a) => a.approvalId !== approvalId) });
  },
  async deny(approvalId) {
    try {
      await client.request("deny", { approval_id: approvalId });
    } catch (error) {
      toast(`deny failed: ${errorText(error)}`, "error");
    }
    store.set({ approvals: store.get().approvals.filter((a) => a.approvalId !== approvalId) });
  },
  async saveProfile(profile: Profile) {
    const profiles = await upsertProfileRequest(profile);
    store.set({ profiles });
    toast(`profile "${profile.name}" saved`);
  },
  async importSshKey(profileId, key, passphrase, label) {
    const profiles = await importSshKeyRequest(profileId, key, passphrase, label);
    store.set({ profiles });
    toast("SSH key imported into device secure storage");
  },
  async forgetSshHostKey(profileId) {
    const profiles = await forgetSshHostKeyRequest(profileId);
    store.set({ profiles });
    toast("Pinned SSH host key cleared; the next connection will trust the server key again");
  },
  async deleteProfile(id) {
    const before = store.get();
    const live = ["connected", "connecting", "reconnecting"].includes(
      before.status.state,
    );
    const connectedToDeleted = client.profileId() === id;
    const profiles = await deleteProfileRequest(id);
    store.set({ profiles });
    if (connectedToDeleted) {
      if (live) await client.disconnect();
      chat.reset();
    } else if (before.profiles.activeId === id) {
      chat.reset();
    }
  },
  async setActiveProfile(id) {
    const before = store.get();
    const previousId = before.profiles.activeId;
    const live = ["connected", "connecting", "reconnecting"].includes(
      before.status.state,
    );
    const profiles = await setActiveProfileRequest(id);
    store.set({ profiles });
    if (id === previousId) return;
    if (live) {
      await client.disconnect();
      chat.reset();
      if (id) await actions.connect(id);
      return;
    }
    chat.reset();
    const active = profiles.profiles.find((profile) => profile.id === id) ?? null;
    if (active) client.adopt(active);
  },
  async forgetToken(profileId) {
    const profiles = await setDeviceTokenRequest(profileId, null);
    store.set({ profiles });
    client.setToken(null);
  },
  localGatewayStatus: async () => localGatewayStatus(),
  gatewayCli: async (action) => gatewayCli(action),
  setDevPort(port) {
    setDevPortRequest(port);
    toast(`dev port set to ${port}`);
  },
  navigate,
  toast,
};

const ctx: ViewContext = { store, client, actions };

// --- chrome ------------------------------------------------------------------

let profilesSignature = "";

const statusLabel = (state: AppState): string => {
  const mode = state.status.mode ? ` · ${state.status.mode}` : "";
  switch (state.status.state) {
    case "connected":
      return `Connected${mode}`;
    case "connecting":
      return `Connecting${mode}…`;
    case "reconnecting":
      return `Reconnecting${mode}${
        state.status.attempt ? ` (attempt ${state.status.attempt})` : ""
      }…`;
    case "error":
      return state.status.detail
        ? `Error: ${truncate(state.status.detail, 90)}`
        : "Error";
    case "unauthorized":
      return "Unauthorized — pair again";
    case "disconnected":
      return state.status.detail
        ? `Disconnected: ${truncate(state.status.detail, 90)}`
        : "Disconnected";
    default:
      return "Disconnected";
  }
};

const openConnectionSheet = (): void => {
  const state = store.get();
  const body = el("div", "connection-sheet");
  body.append(el("p", "connection-status", statusLabel(state)));
  if (state.status.detail) body.append(el("p", "subtle", state.status.detail));
  body.append(el("label", "field-label", "Profile"));
  const select = el("select", "select");
  for (const profile of state.profiles.profiles) {
    const option = el("option", undefined, profile.name);
    option.value = profile.id;
    select.append(option);
  }
  select.value = state.profiles.activeId ?? "";
  body.append(select);
  const row = el("div", "sheet-actions");
  const live = ["connected", "connecting", "reconnecting"].includes(state.status.state);
  const toggle = button(live ? "Disconnect" : "Connect", live ? "btn ghost" : "btn primary");
  const sheet = openSheet(body, { title: "Connection", className: "connection-sheet-panel" });
  toggle.onclick = () => {
    sheet.close();
    if (live) void actions.disconnect();
    else void actions.connect(select.value || undefined);
  };
  row.append(toggle);
  body.append(row);
  select.onchange = () => {
    sheet.close();
    void actions
      .setActiveProfile(select.value || null)
      .catch((error: unknown) => toast(errorText(error), "error"));
  };
};

statusChip.onclick = () => {
  if (document.documentElement.classList.contains("is-mobile")) openConnectionSheet();
};

const renderChrome = (): void => {
  const state = store.get();
  const signature =
    state.profiles.profiles.map((profile) => `${profile.id}:${profile.name}`).join("|") +
    `#${state.profiles.activeId ?? ""}`;
  if (signature !== profilesSignature) {
    profilesSignature = signature;
    profileSelect.replaceChildren();
    for (const profile of state.profiles.profiles) {
      const option = el("option", undefined, profile.name);
      option.value = profile.id;
      profileSelect.append(option);
    }
    profileSelect.value = state.profiles.activeId ?? "";
  }
  const label = statusLabel(state);
  statusChip.className = `status-chip ${state.status.state}`;
  statusText.textContent = label;
  statusChip.title = state.status.detail ? `${label} — ${state.status.detail}` : label;
  const live = ["connected", "connecting", "reconnecting"].includes(state.status.state);
  connectBtn.textContent = live ? "Disconnect" : "Connect";
  sidebarFoot.replaceChildren();
  sidebarFoot.append(el("span", undefined, `Sora Protocol v2 · app ${initialState.devMode ? "dev" : "desktop"}`));
  if (state.paired) sidebarFoot.append(el("span", "badge ok", "paired"));
};

profileSelect.addEventListener("change", () => {
  const id = profileSelect.value || null;
  void actions.setActiveProfile(id).catch((error: unknown) => {
    toast(errorText(error), "error");
  });
});

connectBtn.addEventListener("click", () => {
  const state = store.get();
  const live = ["connected", "connecting", "reconnecting"].includes(state.status.state);
  if (live) {
    void actions.disconnect();
  } else {
    void actions.connect();
  }
});

// --- protocol wiring -----------------------------------------------------------

client.onStatus((status) => {
  store.set({ status });
  if (status.state === "disconnected" || status.state === "unauthorized") {
    // Pending approvals belong to a live turn on this connection; once it is gone
    // they can no longer be answered, so do not leave a dead card on screen.
    store.set({ paired: false, approvals: [], chatOptions: null });
  }
  if (status.state === "unauthorized") {
    toast("device token revoked — pair this device again", "error");
  }
  if (status.state === "error" && status.detail) {
    toast(status.detail, "error");
  }
});

client.onPairing((pairing) => {
  store.set({ pairing });
});

client.onDeviceToken((_token, profiles) => {
  store.set({ profiles });
});

client.onHello((result) => {
  adoptGatewayLimits(result.limits);
  const wasPaired = store.get().paired;
  const features = result.features ?? [];
  store.set({ paired: result.paired, features });
  if (result.paired && !wasPaired) toast("SoraDesk is paired");
  if (result.paired) {
    if (features.includes("chat_options")) void actions.refreshChatOptions();
    if (features.includes("chat_history")) {
      historyUnavailableNotified = false;
      void chat
        .loadHistory()
        .catch((error: unknown) => toast(`history: ${errorText(error)}`, "error"));
    } else if (!historyUnavailableNotified) {
      historyUnavailableNotified = true;
      const version = result.bridge_version ? ` (bridge ${result.bridge_version})` : "";
      toast(
        `history unavailable: update the sora-desktop bridge on this host${version}`,
        "error",
      );
    }
  }
});

client.onEvent((frame) => {
  chat.handle(frame);
  switch (frame.type) {
    case "options.updated": {
      store.set({ chatOptions: payload<ChatOptionsResult>(frame.event) });
      break;
    }
    case "approval": {
      const approval = payload<ApprovalPayload>(frame.event);
      store.set({
        approvals: [
          ...store.get().approvals,
          {
            approvalId: approval.approval_id,
            turnId: approval.turn_id,
            tool: approval.tool,
            summary: approval.summary,
            argsPreview: approval.args_preview,
          },
        ],
      });
      break;
    }
    case "turn.end": {
      // An approval can only be answered while its turn is alive. A turn end
      // means any still-listed approval was resolved or expired server-side.
      const ended = payload<TurnEndPayload>(frame.event);
      const approvals = store.get().approvals;
      const remaining = approvals.filter((approval) => approval.turnId !== ended.turn_id);
      if (remaining.length !== approvals.length) store.set({ approvals: remaining });
      break;
    }
    default:
      break;
  }
});

// Keepalive: two unanswered pings mean the connection is dead (Sora Protocol v2 §6).
setInterval(() => {
  if (store.get().status.state !== "connected") return;
  void client.request("ping", { ts: Date.now() }, 10_000).catch(() => undefined);
}, 30_000);

// --- init -----------------------------------------------------------------------

const init = async (): Promise<void> => {
  try {
    const profiles = await listProfiles();
    store.set({ profiles });
  } catch (error) {
    toast(`failed to load profiles: ${errorText(error)}`, "error");
  }

  if (isTauri) {
    await client.attach();
    const state = store.get();
    const active =
      state.profiles.profiles.find((profile) => profile.id === state.profiles.activeId) ??
      state.profiles.profiles[0];
    if (active) client.adopt(active);
    try {
      const status = await client.currentStatus();
      if (status) {
        store.set({ status });
        if (status.state === "connected") client.hello();
      }
    } catch {
      // The status event stream will update us once a connection starts.
    }
  }
};

store.subscribe(renderChrome);
renderChrome();
renderRoute();
if (!location.hash) location.hash = "#/chat";
void init();
