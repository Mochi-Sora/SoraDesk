// Connection profile editor form, extracted from the settings view.

import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { button, el, type ViewContext } from "../../app";
import { isMobile, type ConnectionMode, type Profile } from "../../connection/profiles";
import { errorText } from "../../format";

// Mobile has no local bridge; SSH is handled by the in-app russh tunnel.
export const PROFILE_MODES: ConnectionMode[] = isMobile
  ? ["ip", "ssh"]
  : ["local", "ssh", "ip"];

export interface ProfileFormHandle {
  form: HTMLFormElement;
  open(profile: Profile | null): void;
  close(): void;
  isOpen(): boolean;
  editing(): Profile | null;
  closeIfEditing(profileId: string): void;
}

export function createProfileForm(
  ctx: ViewContext,
  onChange: () => void,
): ProfileFormHandle {
  let editing: Profile | null = null;
  let formOpen = false;
  const changed = (): void => onChange();

  const form = el("form", "form hidden");
  const nameField = el("div", "field");
  const nameLabel = el("label", undefined, "Name");
  const nameInput = el("input");
  nameInput.type = "text";
  nameInput.placeholder = "My VPS";
  nameField.append(nameLabel, nameInput);

  const modeField = el("div", "field");
  modeField.append(el("label", undefined, "Mode"));
  const modeSelect = el("select");
  for (const mode of PROFILE_MODES) {
    const option = el("option", undefined, mode);
    option.value = mode;
    modeSelect.append(option);
  }
  modeField.append(modeSelect);

  const sshBlock = el("div", "form-block hidden");
  const sshHostField = el("div", "field");
  sshHostField.append(el("label", undefined, "SSH target (user@host)"));
  const sshHostInput = el("input");
  sshHostInput.type = "text";
  sshHostInput.placeholder = "ubuntu@203.0.113.10";
  sshHostInput.autocapitalize = "off";
  sshHostInput.autocomplete = "off";
  sshHostInput.spellcheck = false;
  sshHostField.append(
    sshHostInput,
    el("span", "field-hint", "The same target you would pass to ssh."),
  );

  const sshPortField = el("div", "field");
  sshPortField.append(el("label", undefined, "SSH port"));
  const sshPortInput = el("input");
  sshPortInput.type = "number";
  sshPortInput.min = "1";
  sshPortInput.max = "65535";
  sshPortInput.placeholder = "22";
  sshPortField.append(sshPortInput);

  const sshKeyField = el("div", "field");
  sshKeyField.append(el("label", undefined, "Private key file"));
  const sshKeyRow = el("div", "input-with-button");
  const sshKeyInput = el("input");
  sshKeyInput.type = "text";
  sshKeyInput.placeholder = "~/.ssh/id_ed25519";
  sshKeyInput.autocomplete = "off";
  sshKeyInput.spellcheck = false;
  const sshKeyBrowse = button("Browse…", "btn ghost small");
  sshKeyBrowse.type = "button";
  sshKeyBrowse.onclick = () => {
    void (async () => {
      try {
        const selected = await openFileDialog({
          multiple: false,
          directory: false,
          title: "Select SSH private key",
        });
        if (typeof selected === "string") sshKeyInput.value = selected;
      } catch (error) {
        formError.textContent = errorText(error);
        formError.classList.remove("hidden");
      }
    })();
  };
  sshKeyRow.append(sshKeyInput, sshKeyBrowse);
  sshKeyField.append(
    sshKeyRow,
    el("span", "field-hint", "The private key itself, not the .pub file."),
  );

  const sshRemoteField = el("div", "field");
  sshRemoteField.append(el("label", undefined, "Desktop bridge port on the remote loopback"));
  const sshRemoteInput = el("input");
  sshRemoteInput.type = "number";
  sshRemoteInput.min = "1";
  sshRemoteInput.max = "65535";
  sshRemoteInput.placeholder = "18791";
  sshRemoteField.append(sshRemoteInput);

  let pendingSshKey: { name: string; text: string } | null = null;
  const sshKeyFileField = el("div", "field");
  sshKeyFileField.append(el("label", undefined, "Private key file"));
  const sshKeyFileInput = el("input");
  sshKeyFileInput.type = "file";
  sshKeyFileInput.accept = ".pem,.key,.openssh,.txt,text/plain,application/x-pem-file";
  sshKeyFileInput.autocomplete = "off";
  const sshKeyFileHint = el(
    "span",
    "field-hint",
    "The private key itself, not the .pub file. Stored in device secure storage.",
  );
  const sshKeyStatus = el("span", "field-hint", "");
  sshKeyFileInput.onchange = () => {
    const file = sshKeyFileInput.files?.[0];
    if (!file) {
      pendingSshKey = null;
      sshKeyStatus.textContent = "";
      return;
    }
    void file
      .text()
      .then((text) => {
        pendingSshKey = { name: file.name, text };
        sshKeyStatus.textContent = `Selected: ${file.name}`;
        formError.classList.add("hidden");
      })
      .catch((error) => {
        pendingSshKey = null;
        formError.textContent = errorText(error);
        formError.classList.remove("hidden");
      });
  };
  sshKeyFileField.append(sshKeyFileInput, sshKeyFileHint, sshKeyStatus);

  const sshPassphraseField = el("div", "field");
  sshPassphraseField.append(el("label", undefined, "Key passphrase (optional)"));
  const sshPassphraseInput = el("input");
  sshPassphraseInput.type = "password";
  sshPassphraseInput.placeholder = "Leave blank if the key has no passphrase";
  sshPassphraseInput.autocomplete = "off";
  sshPassphraseField.append(sshPassphraseInput);

  const forgetHostKeyRow = el("div", "btn-row");
  const forgetHostKeyBtn = button("Forget pinned host key", "btn ghost small");
  forgetHostKeyBtn.type = "button";
  forgetHostKeyBtn.title =
    "Use only if the server's host key changed intentionally (for example after reinstalling the host)";
  forgetHostKeyBtn.onclick = () => {
    const target = editing;
    if (!target) {
      formError.textContent = "Save the profile before clearing its pinned host key.";
      formError.classList.remove("hidden");
      return;
    }
    void (async () => {
      try {
        await ctx.actions.forgetSshHostKey(target.id);
      } catch (error) {
        formError.textContent = errorText(error);
        formError.classList.remove("hidden");
      }
    })();
  };
  forgetHostKeyRow.append(forgetHostKeyBtn);

  sshBlock.append(sshHostField, sshPortField);
  if (isMobile) {
    sshBlock.append(sshKeyFileField, sshPassphraseField, forgetHostKeyRow);
  } else {
    sshBlock.append(sshKeyField);
  }
  sshBlock.append(sshRemoteField);

  const ipBlock = el("div", "form-block hidden");
  const ipNotice = el("p", "notice");
  ipNotice.append(
    "Direct IP mode speaks ",
    el("code", undefined, "wss://"),
    " to the desktop bridge. It is opt-in: plaintext ws:// exposes the device pairing handshake, so direct mode requires TLS for non-loopback hosts.",
  );
  const ipField = el("div", "field");
  ipField.append(el("label", undefined, "Endpoint"));
  const ipInput = el("input");
  ipInput.type = "text";
  ipInput.inputMode = "url";
  ipInput.autocapitalize = "off";
  ipInput.autocomplete = "off";
  ipInput.spellcheck = false;
  ipInput.placeholder = "wss://vps.example.com:18791";
  ipField.append(ipInput);
  ipBlock.append(ipNotice, ipField);

  const autoField = el("label", "checkbox-row");
  const autoInput = el("input");
  autoInput.type = "checkbox";
  autoField.append(autoInput, el("span", undefined, "Connect automatically on launch"));

  const formError = el("p", "form-error hidden");

  const buttonRow = el("div", "btn-row");
  const saveBtn = button("Save profile", "btn primary");
  saveBtn.type = "submit";
  const cancelBtn = button("Cancel", "btn ghost");
  const forgetBtn = button("Forget token", "btn danger hidden");
  buttonRow.append(saveBtn, cancelBtn, forgetBtn);

  form.append(
    nameField,
    modeField,
    sshBlock,
    ipBlock,
    autoField,
    formError,
    buttonRow,
  );

  const syncModeBlocks = (): void => {
    const mode = modeSelect.value as ConnectionMode;
    sshBlock.classList.toggle("hidden", mode !== "ssh");
    ipBlock.classList.toggle("hidden", mode !== "ip");
    forgetBtn.classList.toggle("hidden", !(editing && editing.token));
  };

  const openForm = (profile: Profile | null): void => {
    editing = profile;
    formOpen = true;
    const source = profile ?? {
      id: crypto.randomUUID(),
      name: "",
      mode: isMobile ? ("ip" as ConnectionMode) : ("local" as ConnectionMode),
    };
    nameInput.value = source.name;
    modeSelect.value = PROFILE_MODES.includes(source.mode) ? source.mode : PROFILE_MODES[0];
    sshHostInput.value = source.sshHost ?? "";
    sshPortInput.value = source.sshPort ? String(source.sshPort) : "22";
    sshKeyInput.value = isMobile ? "" : (source.sshKey ?? "");
    pendingSshKey = null;
    sshKeyFileInput.value = "";
    sshPassphraseInput.value = "";
    sshKeyStatus.textContent = source.sshKey ? `Saved key: ${source.sshKey}` : "";
    forgetHostKeyBtn.classList.toggle("hidden", !editing);
    sshRemoteInput.value = source.sshRemotePort ? String(source.sshRemotePort) : "18791";
    ipInput.value = source.url ?? "";
    autoInput.checked = source.autoConnect ?? false;
    formError.classList.add("hidden");
    form.classList.remove("hidden");
    syncModeBlocks();
    nameInput.focus();
    changed();
  };

  const closeForm = (): void => {
    formOpen = false;
    editing = null;
    form.classList.add("hidden");
    changed();
  };

  modeSelect.addEventListener("change", syncModeBlocks);

  const numberOrNull = (value: string): number | null => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      const mode = modeSelect.value as ConnectionMode;
      const mobileSsh = isMobile && mode === "ssh";
      const profile: Profile = {
        id: editing?.id ?? crypto.randomUUID(),
        name: nameInput.value.trim() || mode,
        mode,
        sshHost: mode === "ssh" ? sshHostInput.value.trim() || null : null,
        sshPort: mode === "ssh" ? numberOrNull(sshPortInput.value) : null,
        sshKey:
          mode === "ssh"
            ? mobileSsh
              ? (editing?.sshKey ?? null)
              : sshKeyInput.value.trim() || null
            : null,
        sshRemotePort: mode === "ssh" ? numberOrNull(sshRemoteInput.value) : null,
        url: mode === "ip" ? ipInput.value.trim() || null : null,
        token: editing?.token ?? null,
        autoConnect: autoInput.checked,
      };
      if (mode === "ssh" && !profile.sshHost) {
        formError.textContent = "SSH mode needs a target (user@host).";
        formError.classList.remove("hidden");
        return;
      }
      if (mode === "ssh" && mobileSsh && !pendingSshKey && !editing?.sshKey) {
        formError.textContent = "SSH mode needs an imported private key file.";
        formError.classList.remove("hidden");
        return;
      }
      if (mode === "ssh" && !mobileSsh && !profile.sshKey) {
        formError.textContent = "SSH mode needs a private key file.";
        formError.classList.remove("hidden");
        return;
      }
      if (mode === "ip") {
        const url = profile.url ?? "";
        if (!url.startsWith("wss://") && !url.startsWith("ws://")) {
          formError.textContent = "IP mode needs a wss:// URL.";
          formError.classList.remove("hidden");
          return;
        }
      }
      try {
        await ctx.actions.saveProfile(profile);
        if (mobileSsh && pendingSshKey) {
          await ctx.actions.importSshKey(
            profile.id,
            pendingSshKey.text,
            sshPassphraseInput.value || null,
            pendingSshKey.name,
          );
        }
        closeForm();
      } catch (error) {
        formError.textContent = errorText(error);
        formError.classList.remove("hidden");
      }
    })();
  });

  cancelBtn.onclick = () => {
    closeForm();
  };
  forgetBtn.onclick = () => {
    const target = editing;
    if (!target) return;
    void (async () => {
      try {
        await ctx.actions.forgetToken(target.id);
        ctx.actions.toast(
          "Device token forgotten — the next connect will ask for pairing.",
        );
        closeForm();
      } catch (error) {
        formError.textContent = errorText(error);
        formError.classList.remove("hidden");
      }
    })();
  };

  return {
    form,
    open: openForm,
    close: closeForm,
    isOpen: () => formOpen,
    editing: () => editing,
    closeIfEditing: (profileId: string) => {
      if (editing?.id === profileId) closeForm();
    },
  };
}
