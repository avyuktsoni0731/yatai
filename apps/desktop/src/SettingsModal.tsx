// The settings dialog: account details and the theme. It opens fresh each
// time, filled from the current account.

import { useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { accountError, fitPortrait } from "./format";
import { CameraIcon, ContrastIcon, LogoutIcon, PersonIcon, SaveIcon } from "./icons";
import type { Account } from "./model";
import { Avatar, NameLine } from "./ui";

type SettingsModalProps = {
  name: string;
  displayName: string;
  portrait: string;
  setPortrait: (photo: string) => void;
  theme: "light" | "dark";
  onTheme: (theme: "light" | "dark") => void;
  onLogOut: () => void;
  onSaved: (account: Account) => void;
  onClose: () => void;
};

/** `?preview=settings|appearance|photo` in development opens a filled-in dialog. */
function preview() {
  if (!import.meta.env.DEV) return null;
  const value = new URLSearchParams(window.location.search).get("preview");
  return value === "settings" || value === "appearance" || value === "photo" ? value : null;
}

export function SettingsModal({ name, displayName, portrait, setPortrait, theme, onTheme, onLogOut, onSaved, onClose }: SettingsModalProps) {
  const [settingsPane, setSettingsPane] = useState<"account" | "appearance">(() => (preview() === "appearance" ? "appearance" : "account"));
  const [pictureOpen, setPictureOpen] = useState(() => preview() === "photo");
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsNote, setSettingsNote] = useState("");
  const [accountDraft, setAccountDraft] = useState(() => (
    preview() ? { display: "Avyukt Soni", username: "Avyukt", password: "" } : { display: displayName, username: name, password: "" }
  ));
  const pictureInput = useRef<HTMLInputElement>(null);
  return (
    <div className="settings-scrim" onMouseDown={onClose}>
      <div className="settings-modal" role="dialog" aria-label="Settings" onMouseDown={(event) => event.stopPropagation()}>
        <aside>
          <div className="settings-id">
            <Avatar name={displayName || name || "You"} image={portrait} />
            <NameLine display={displayName} username={name || "you"} />
          </div>
          <hr />
          <button className={settingsPane === "account" ? "on" : ""} type="button" onClick={() => { setSettingsPane("account"); setPictureOpen(false); }}>
            <PersonIcon size={18} /> Account
          </button>
          <button className={settingsPane === "appearance" ? "on" : ""} type="button" onClick={() => { setSettingsPane("appearance"); setPictureOpen(false); }}>
            <ContrastIcon size={18} /> Appearance
          </button>
          <button className="logout" type="button" onClick={onLogOut}>
            <LogoutIcon size={18} /> Log Out
          </button>
        </aside>
        <section>
          {settingsPane === "account" ? (
            <>
              <div className="picture-row">
                <button className="avatar-edit" type="button" aria-label="Profile picture options" onClick={() => setPictureOpen((open) => !open)}>
                  <Avatar name={displayName || name || "You"} image={portrait} />
                  <CameraIcon size={14} />
                </button>
                <strong>Change Profile Picture</strong>
                {pictureOpen ? (
                  <div className="picture-menu" role="menu">
                    <button type="button" onClick={() => pictureInput.current?.click()}>Change Profile Picture</button>
                    <button className="remove" type="button" onClick={() => { setPortrait(""); setPictureOpen(false); }}>Remove Profile Picture</button>
                  </div>
                ) : null}
                <input ref={pictureInput} type="file" accept="image/*" hidden onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  setPictureOpen(false);
                  if (!file) return;
                  fitPortrait(file, setPortrait);
                }} />
              </div>
              <label>
                <span>Change Display Name</span>
                <input aria-label="Display name" placeholder="Display name" value={accountDraft.display} spellCheck={false} onChange={(event) => setAccountDraft((current) => ({ ...current, display: event.target.value }))} />
              </label>
              <label>
                <span>Change Username</span>
                <input aria-label="Username" value={accountDraft.username ? `@${accountDraft.username.replace(/^@/, "")}` : ""} spellCheck={false} autoCorrect="off" autoCapitalize="off" onChange={(event) => setAccountDraft((current) => ({ ...current, username: event.target.value.replace(/^@/, "") }))} />
              </label>
              <label>
                <span>Change Password</span>
                <input aria-label="Password" type="password" value={accountDraft.password} spellCheck={false} onChange={(event) => setAccountDraft((current) => ({ ...current, password: event.target.value }))} />
              </label>
            </>
          ) : (
            <>
              <strong className="settings-heading">In-App Theme</strong>
              <div className="theme-switch" role="group" aria-label="In-App Theme">
                <button className={theme === "light" ? "on" : ""} type="button" onClick={() => onTheme("light")}>Light</button>
                <button className={theme === "dark" ? "on" : ""} type="button" onClick={() => onTheme("dark")}>Dark</button>
              </div>
            </>
          )}
          {settingsNote ? <p className="settings-note">{settingsNote}</p> : null}
          <button className="settings-save" type="button" disabled={settingsBusy} onClick={() => {
            const saved = localStorage.getItem("mycord.session");
            if (!saved || saved === "1") return;
            setSettingsBusy(true);
            setSettingsNote("");
            const display = accountDraft.display.trim().replace(/\s+/g, " ");
            const username = accountDraft.username.replace(/^@/, "").trim();
            void invoke<Account>("account", {
              body: { action: "profile", session: saved, display, username, password: accountDraft.password, photo: portrait, photoIncluded: true }
            })
              .then((account) => {
                onSaved(account);
                setAccountDraft({ display: account.display || "", username: account.username, password: "" });
                setSettingsNote("Saved.");
              })
              .catch((err: unknown) => setSettingsNote(accountError(err)))
              .finally(() => setSettingsBusy(false));
          }}>
            <SaveIcon size={16} /> {settingsBusy ? "Saving" : "Save Changes"}
          </button>
        </section>
      </div>
    </div>
  );
}
