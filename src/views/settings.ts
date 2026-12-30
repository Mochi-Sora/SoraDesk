// Settings: connection profiles, device tokens, the local desktop bridge (desktop only),
// and the browser dev backend switch.

import { button, el, type ViewContext, type ViewModule } from "../app";
import type { Update } from "@tauri-apps/plugin-updater";
import type { GatewayState } from "../connection/gateway";
import {
  isMobile,
  isTauri,
  type ConnectionMode,
  type Profile,
} from "../connection/profiles";
import { errorText, formatTimestamp, truncate } from "../format";
import { APP_VERSION } from "../protocol";
import { createProfileForm } from "./settings/profile-form";

function modeBadge(mode: ConnectionMode): HTMLElement {
  return el("span", `badge mode-${mode}`, mode);
}

function maskToken(token: string): string {
  if (token.length <= 8) return "••••";
  return `••••••${token.slice(-4)}`;
}

function numberOrNull(value: string): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

export const settingsView: ViewModule = {
  mount(root: HTMLElement, ctx: ViewContext): () => void {
    const view = el("div", "view settings-view");
    const head = el("header", "view-head");
    const titleWrap = el("div", "view-title");
    titleWrap.append(el("h2", undefined, "Settings"));
    titleWrap.append(
      el(
        "span",
        "subtle",
        isMobile
          ? "connections and device tokens"
          : "connections, device tokens, and the local desktop bridge",
      ),
    );
    head.append(titleWrap);

    const scroll = el("div", "settings-scroll");
    view.append(head, scroll);
    root.append(view);


    const profileForm = createProfileForm(ctx, () => render());

    // --- local desktop bridge panel --------------------------------------------

    let gateway: GatewayState | null = null;
    let gatewayOutput = "";
    let gatewayBusy = false;
    const gatewayPanel = el("div", "panel");
    const refreshGateway = async (): Promise<void> => {
      if (!isTauri || isMobile) return;
      try {
        gateway = await ctx.actions.localGatewayStatus();
      } catch (error) {
        gatewayOutput = errorText(error);
      }
      render();
    };
    const runGateway = async (action: string): Promise<void> => {
      if (gatewayBusy) return;
      gatewayBusy = true;
      gatewayOutput =
        action === "update"
          ? "Updating SoraAgent and restarting the desktop bridge…"
          : `$ sora-desktop ${action}`;
      render();
      try {
        const result = await ctx.actions.gatewayCli(action);
        gatewayOutput =
          action === "update"
            ? result.output || "(no output)"
            : `$ sora-desktop ${action}\n${result.output || "(no output)"}`;
        if (action === "update" && !result.ok) {
          gatewayOutput += "\n\nUpdate failed; the bridge was left running.";
        }
      } catch (error) {
        gatewayOutput = errorText(error);
      } finally {
        gatewayBusy = false;
        await refreshGateway();
      }
    };
    const buildGatewayPanel = (): void => {
      gatewayPanel.replaceChildren();
      if (!isTauri) {
        gatewayPanel.append(
          el(
            "p",
            "empty",
            "Running in a browser — the local bridge panel and profile storage live in the desktop app.",
          ),
        );
        return;
      }
      const state = gateway;
      if (!state) {
        gatewayPanel.append(el("p", "empty", "Reading desktop bridge run-state…"));
        return;
      }
      const lines: [string, string][] = [
        ["Run-state file", state.statePath],
        ["Running", state.running ? "yes" : "no"],
        ["Port", state.port ? String(state.port) : "—"],
        ["PID", state.pid ? String(state.pid) : "—"],
        ["Launch mode", state.launchMode ?? "—"],
        ["Started", state.startedAt ? formatTimestamp(state.startedAt) : "—"],
        ["Logs", state.logPath ?? "—"],
      ];
      const list = el("dl", "kv");
      for (const [label, value] of lines) {
        list.append(el("dt", undefined, label));
        list.append(el("dd", undefined, value));
      }
      gatewayPanel.append(list);

      gatewayPanel.append(
        el(
          "p",
          "subtle",
          "Update SoraAgent installs the latest framework release in the bridge's Python environment, then restarts the bridge so the new code loads.",
        ),
      );

      const actionsRow = el("div", "btn-row");
      const updateBtn = button(
        gatewayBusy ? "Updating SoraAgent…" : "Update SoraAgent",
        "btn primary",
      );
      updateBtn.disabled = gatewayBusy;
      updateBtn.onclick = () => {
        void runGateway("update");
      };
      actionsRow.append(updateBtn);
      for (const action of ["start", "restart", "stop", "logs"]) {
        const btn = button(action === "logs" ? "Show logs" : action[0].toUpperCase() + action.slice(1), "btn ghost");
        btn.disabled = gatewayBusy;
        btn.onclick = () => {
          void runGateway(action);
        };
        actionsRow.append(btn);
      }
      const refreshBtn = button("Refresh", "btn ghost");
      refreshBtn.disabled = gatewayBusy;
      refreshBtn.onclick = () => {
        void refreshGateway();
      };
      actionsRow.append(refreshBtn);
      gatewayPanel.append(actionsRow);

      if (gatewayOutput) {
        gatewayPanel.append(el("pre", "pre", truncate(gatewayOutput, 4000)));
      }
    };

    // --- remote framework updates ------------------------------------------------

    let frameworkBusy = false;
    let frameworkMessage = "";
    let frameworkOutput = "";

    const runRemoteFrameworkUpdate = async (): Promise<void> => {
      if (frameworkBusy) return;
      frameworkBusy = true;
      frameworkMessage = "Starting the SoraAgent update on the remote host…";
      frameworkOutput = "";
      render();
      try {
        await ctx.actions.updateRemoteFramework();
        frameworkMessage =
          "Update started. The remote bridge is restarting; SoraDesk will reconnect automatically.";
      } catch (error) {
        frameworkMessage = `Remote update failed: ${errorText(error)}`;
      } finally {
        frameworkBusy = false;
        render();
      }
    };

    const runSshFrameworkUpdate = async (): Promise<void> => {
      if (frameworkBusy) return;
      frameworkBusy = true;
      frameworkMessage = "Updating SoraAgent over SSH…";
      frameworkOutput = "";
      render();
      try {
        const result = await ctx.actions.updateRemoteFrameworkOverSsh();
        frameworkOutput = truncate(result.output || "(no output)", 4000);
        frameworkMessage = result.ok
          ? "SSH update finished. The bridge restarted; SoraDesk will reconnect."
          : "SSH update failed; the bridge was left running.";
      } catch (error) {
        frameworkMessage = `SSH update failed: ${errorText(error)}`;
      } finally {
        frameworkBusy = false;
        render();
      }
    };

    const buildRemoteFrameworkSection = (profile: Profile): HTMLElement => {
      const state = ctx.store.get();
      const sameProfile =
        state.status.profileId == null || state.status.profileId === profile.id;
      const connected = state.status.state === "connected" && state.paired && sameProfile;
      const supported = state.features.includes("framework_update");

      const section = el("section", "section");
      section.append(el("h3", undefined, "Remote SoraAgent framework"));
      section.append(
        el(
          "p",
          "subtle",
          `Updates SoraAgent on ${profile.name} through the ${profile.mode.toUpperCase()} connection, then restarts the remote bridge. SoraDesk reconnects automatically.`,
        ),
      );

      const panel = el("div", "panel");
      const isSsh = profile.mode === "ssh";
      let note = "Connect to this profile before updating its framework.";
      if (!connected && isSsh) {
        note = "Connect through the bridge, or update SoraAgent over SSH below.";
      }
      if (connected && !supported) {
        note = isSsh
          ? "This bridge predates remote framework updates. Use Update over SSH, or upgrade the sora-desktop bridge on the host."
          : "This bridge predates remote framework updates. Upgrade the sora-desktop bridge on that host first.";
      } else if (connected) {
        note = "Update output is written to the bridge log on the remote host.";
      }
      panel.append(el("p", "subtle", frameworkMessage || note));
      if (frameworkOutput) {
        panel.append(el("pre", "pre", frameworkOutput));
      }

      const row = el("div", "btn-row");
      const updateBtn = button("Update remote SoraAgent", "btn primary");
      updateBtn.disabled = frameworkBusy || !connected || !supported;
      updateBtn.onclick = () => {
        void runRemoteFrameworkUpdate();
      };
      row.append(updateBtn);
      if (isSsh) {
        const sshBtn = button("Update over SSH", "btn ghost");
        sshBtn.disabled = frameworkBusy;
        sshBtn.onclick = () => {
          void runSshFrameworkUpdate();
        };
        row.append(sshBtn);
      }
      panel.append(row);
      section.append(panel);
      return section;
    };

    // --- dev backend section -----------------------------------------------------

    const devPanel = el("div", "panel hidden");
    if (!isTauri) {
      devPanel.classList.remove("hidden");
      const note = el("p", "notice");
      note.append(
        "Browser dev backend: the UI talks straight to the local bridge at ",
        el("code", undefined, "ws://127.0.0.1:<port>"),
        ". Start it with ",
        el("code", undefined, "sora-desktop start"),
        ".",
      );
      devPanel.append(note);
      const portField = el("div", "field");
      portField.append(el("label", undefined, "Bridge port"));
      const portInput = el("input");
      portInput.type = "number";
      portInput.min = "1";
      portInput.max = "65535";
      const devPortValue = numberOrNull(localStorage.getItem("soradesk.dev.port") ?? "");
      portInput.value = String(devPortValue ?? 18791);
      portField.append(portInput);
      const saveDev = button("Save dev port", "btn ghost");
      saveDev.onclick = () => {
        ctx.actions.setDevPort(numberOrNull(portInput.value) ?? 18791);
      };
      devPanel.append(portField, saveDev);
    }

    // --- updates -----------------------------------------------------------------

    type UpdatePhase = "idle" | "checking" | "current" | "available" | "installing" | "error";

    let updatePhase: UpdatePhase = "idle";
    let updateMessage = "Updates are served from GitHub Releases.";
    let availableUpdate: Update | null = null;

    const checkForUpdates = async (): Promise<void> => {
      if (!isTauri || isMobile || updatePhase === "checking" || updatePhase === "installing") return;
      updatePhase = "checking";
      updateMessage = "Checking for updates…";
      render();
      try {
        const { check } = await import("@tauri-apps/plugin-updater");
        const update = await check();
        availableUpdate = update;
        if (update) {
          updatePhase = "available";
          updateMessage = `SoraDesk ${update.version} is available (current ${APP_VERSION}).`;
        } else {
          updatePhase = "current";
          updateMessage = `SoraDesk ${APP_VERSION} is up to date.`;
        }
      } catch (error) {
        updatePhase = "error";
        updateMessage = `Update check failed: ${errorText(error)}`;
      }
      render();
    };

    const installUpdate = async (): Promise<void> => {
      if (!availableUpdate || updatePhase === "installing") return;
      updatePhase = "installing";
      updateMessage = "Downloading update…";
      render();
      try {
        await availableUpdate.downloadAndInstall();
        updateMessage = "Update installed — restarting…";
        render();
        const { relaunch } = await import("@tauri-apps/plugin-process");
        await relaunch();
      } catch (error) {
        updatePhase = "error";
        updateMessage = `Update failed: ${errorText(error)}`;
        render();
      }
    };

    // --- render -------------------------------------------------------------------

    const render = (): void => {
      const state = ctx.store.get();
      scroll.replaceChildren();

      const profilesSection = el("section", "section");
      profilesSection.append(el("h3", undefined, "Connection profiles"));
      profilesSection.append(
        el(
          "p",
          "subtle",
          isTauri
            ? isMobile
              ? "Stored in the app config directory; tokens and SSH keys use device secure storage. Tokens are revocable device tokens — never passwords."
              : "Stored in the app config directory. Tokens are revocable device tokens — never passwords."
            : "Profile editing is available in the desktop app; the browser dev backend uses a single synthetic profile.",
        ),
      );
      const profileList = el("div", "list");
      for (const profile of state.profiles.profiles) {
        const row = el("div", "list-row profile-row");
        const main = el("div", "list-row-main");
        const topLine = el("div", "profile-line");
        topLine.append(el("span", "list-title", profile.name), modeBadge(profile.mode));
        if (profile.id === state.profiles.activeId) {
          topLine.append(el("span", "badge ok", "active"));
        }
        if (profile.token) {
          topLine.append(el("span", "badge muted", maskToken(profile.token)));
        }
        main.append(topLine);
        const detail = describeProfile(profile);
        if (detail) main.append(el("span", "subtle", detail));
        row.append(main);
        const rowActions = el("div", "btn-row");
        if (isTauri) {
          if (profile.id !== state.profiles.activeId) {
            const useBtn = button("Use", "btn ghost");
            useBtn.onclick = () => {
              void ctx.actions.setActiveProfile(profile.id);
            };
            rowActions.append(useBtn);
          }
          const editBtn = button("Edit", "btn ghost");
          editBtn.onclick = () => {
            profileForm.open(profile);
          };
          const deleteBtn = button("Delete", "btn danger");
          deleteBtn.onclick = () => {
            void (async () => {
              await ctx.actions.deleteProfile(profile.id);
              profileForm.closeIfEditing(profile.id);
            })();
          };
          rowActions.append(editBtn, deleteBtn);
        }
        row.append(rowActions);
        profileList.append(row);
      }
      if (state.profiles.profiles.length === 0) {
        profileList.append(el("p", "empty", "No profiles yet."));
      }
      profilesSection.append(profileList);

      if (isTauri) {
        const addBtn = button("Add profile", "btn primary");
        addBtn.onclick = () => {
          profileForm.open(null);
        };
        profilesSection.append(addBtn);
      }
      if (profileForm.isOpen()) profilesSection.append(profileForm.form);
      scroll.append(profilesSection);

      if (!isMobile) {
        const gatewaySection = el("section", "section");
        gatewaySection.append(el("h3", undefined, "Local desktop bridge"));
        buildGatewayPanel();
        gatewaySection.append(gatewayPanel);
        scroll.append(gatewaySection);
      }

      const activeProfile =
        state.profiles.profiles.find((profile) => profile.id === state.profiles.activeId) ?? null;
      if (isTauri && activeProfile && activeProfile.mode !== "local") {
        scroll.append(buildRemoteFrameworkSection(activeProfile));
      }

      if (!isTauri) {
        const devSection = el("section", "section");
        devSection.append(el("h3", undefined, "Browser dev backend"));
        devSection.append(devPanel);
        scroll.append(devSection);
      }

      const aboutSection = el("section", "section");
      aboutSection.append(el("h3", undefined, "About"));
      const aboutList = el("dl", "kv");
      aboutList.append(el("dt", undefined, "SoraDesk"), el("dd", undefined, APP_VERSION));
      aboutList.append(
        el("dt", undefined, "Protocol"),
        el("dd", undefined, "Sora Protocol v2 (spec 2.3.0)"),
      );
      aboutList.append(
        el("dt", undefined, "Licence"),
        el("dd", undefined, "AGPL-3.0-only (see LICENSE)"),
      );
      aboutSection.append(aboutList);
      scroll.append(aboutSection);

      if (isTauri) {
        const updatesSection = el("section", "section");
        updatesSection.append(el("h3", undefined, "Updates"));
        const updatesPanel = el("div", "panel");
        if (isMobile) {
          updatesPanel.append(
            el(
              "p",
              "subtle",
              "App updates are delivered through the App Store or Google Play on mobile.",
            ),
          );
        } else {
          updatesPanel.append(el("p", "subtle", updateMessage));
          const updatesRow = el("div", "btn-row");
          const checkBtn = button("Check for updates", "btn ghost");
          checkBtn.disabled = updatePhase === "checking" || updatePhase === "installing";
          checkBtn.onclick = () => void checkForUpdates();
          updatesRow.append(checkBtn);
          if (availableUpdate) {
            const installBtn = button(
              updatePhase === "installing" ? "Installing…" : "Install and restart",
              "btn primary",
            );
            installBtn.disabled = updatePhase === "installing";
            installBtn.onclick = () => void installUpdate();
            updatesRow.append(installBtn);
          }
          updatesPanel.append(updatesRow);
        }
        updatesSection.append(updatesPanel);
        scroll.append(updatesSection);
      }
    };

    const describeProfile = (profile: Profile): string => {
      if (profile.mode === "ssh") {
        const port = profile.sshPort ? ` port ${profile.sshPort}` : "";
        const remote = profile.sshRemotePort ? ` → remote ${profile.sshRemotePort}` : "";
        return `${profile.sshHost ?? "no host"}${port}${remote}`;
      }
      if (profile.mode === "ip") return profile.url ?? "no endpoint";
      return "reads ~/.sora_agent/run/desktop.json";
    };

    const unsubscribe = ctx.store.subscribe(render);
    render();
    void refreshGateway();

    return () => {
      unsubscribe();
    };
  },
};
