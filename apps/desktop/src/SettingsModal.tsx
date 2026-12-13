// The settings dialog: account details and the theme. It opens fresh each
// time, filled from the current account.

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { accountError, fitPortrait } from "./format";
import { CameraIcon, ContrastIcon, LogoutIcon, PersonIcon, SaveIcon } from "./icons";
import type { Account } from "./model";
import { Avatar, NameLine, useOutside, usePresence } from "./ui";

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
  /** "closing" while the dialog animates out. */
  state: "open" | "closing";
};

/** `?preview=settings|appearance|photo` in development opens a filled-in dialog. */
function preview() {
  if (!import.meta.env.DEV) return null;
  const value = new URLSearchParams(window.location.search).get("preview");
  return value === "settings" || value === "appearance" || value === "photo" ? value : null;
}

export function SettingsModal({ name, displayName, portrait, setPortrait, theme, onTheme, onLogOut, onSaved, onClose, state }: SettingsModalProps) {
  const [settingsPane, setSettingsPane] = useState<"account" | "appearance">(() => (preview() === "appearance" ? "appearance" : "account"));
  const [pictureOpen, setPictureOpen] = useState(() => preview() === "photo");
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsNote, setSettingsNote] = useState("");
  const [accountDraft, setAccountDraft] = useState(() => (
    preview() ? { display: "Avyukt Soni", username: "Avyukt", password: "" } : { display: displayName, username: name, password: "" }
  ));
  const pictureInput = useRef<HTMLInputElement>(null);
  const pictureRow = useRef<HTMLDivElement>(null);
  const modal = useRef<HTMLDivElement>(null);
  const pictureLayer = usePresence(pictureOpen);
  useOutside(pictureOpen, [pictureRow], () => setPictureOpen(false));
  // Focus moves into the dialog, so Tab and Escape start from here.
  useEffect(() => {
    modal.current?.focus();
  }, []);
  // "Saved." is a confirmation, not a state: it clears itself.
  useEffect(() => {
    if (settingsNote !== "Saved.") return;
    const timer = window.setTimeout(() => setSettingsNote(""), 2400);
    return () => window.clearTimeout(timer);
  }, [settingsNote]);
  return (
    <div className="settings-scrim" data-state={state} onMouseDown={onClose}>
      <div
        className="settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        tabIndex={-1}
        ref={modal}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          // The photo menu closes first; the dialog closes on the next Escape.
          if (event.key === "Escape" && pictureOpen) {
            event.stopPropagation();
            setPictureOpen(false);
          }
        }}
      >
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
          <div className="settings-pane pane-in" key={settingsPane}>
          {settingsPane === "account" ? (
            <>
              <div className="picture-row" ref={pictureRow}>
                <button className="avatar-edit" type="button" aria-label="Profile picture options" aria-expanded={pictureOpen} onClick={() => setPictureOpen((open) => !open)}>
                  <Avatar name={displayName || name || "You"} image={portrait} />
                  <CameraIcon size={14} />
                </button>
                <strong>Change Profile Picture</strong>
                {pictureLayer.mounted ? (
                  <div className="picture-menu pop down" data-state={pictureLayer.state} role="menu">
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
          </div>
          {settingsNote ? <p className={`settings-note${settingsNote === "Saved." ? " ok" : ""}`} key={settingsNote}>{settingsNote}</p> : null}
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
