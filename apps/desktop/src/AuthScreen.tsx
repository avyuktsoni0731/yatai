// Log in and create an account. The fields live here; the window only
// learns about the account once the service accepts it.

import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { accountError } from "./format";
import { ChevronIcon, RamenMark, VisibilityIcon, VisibilityOffIcon } from "./icons";
import type { Account } from "./model";

type AuthScreenProps = {
  /** A message for the person, such as why the saved session was refused. */
  authNote: string;
  setAuthNote: (note: string) => void;
  /** `chosenDisplay` is set when the account was just created. */
  onSignedIn: (account: Account, chosenDisplay?: string) => void;
};

export function AuthScreen({ authNote, setAuthNote, onSignedIn }: AuthScreenProps) {
  const [authMode, setAuthMode] = useState<"login" | "register">(() => (
    import.meta.env.DEV && new URLSearchParams(window.location.search).get("preview") === "register" ? "register" : "login"
  ));
  const [showPassword, setShowPassword] = useState(false);
  const [authEmail, setAuthEmail] = useState("");
  const [authUser, setAuthUser] = useState("");
  const [authDisplay, setAuthDisplay] = useState("");
  const [authPass, setAuthPass] = useState("");
  const [dobDay, setDobDay] = useState("");
  const [dobMonth, setDobMonth] = useState("");
  const [dobYear, setDobYear] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const days = Array.from({ length: 31 }, (_, index) => String(index + 1));
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const years = Array.from({ length: 80 }, (_, index) => String(2012 - index));
  const loginReady = authEmail.trim().length > 0 && authPass.length > 0;
  const registerReady = authEmail.trim().length > 0 && authUser.trim().length > 0 && authPass.length > 0 && dobDay && dobMonth && dobYear;
  return (
    <div className="auth">
      <div className="auth-card">
        <form
          key={authMode}
          className="auth-form pane-in"
          onSubmit={(event) => {
            event.preventDefault();
            if (authBusy) return;
            if (authMode === "login" ? !loginReady : !registerReady) return;
            setAuthBusy(true);
            setAuthNote("");
            const body = authMode === "login"
              ? { action: "login", login: authEmail.trim(), password: authPass }
              : { action: "register", email: authEmail.trim(), username: authUser.trim(), password: authPass, day: dobDay, month: dobMonth, year: dobYear, display: authDisplay.trim() };
            void invoke<Account>("account", { body })
              .then((account) => onSignedIn(account, authMode === "register" ? authDisplay.trim() : undefined))
              .catch((err: unknown) => setAuthNote(accountError(err)))
              .finally(() => setAuthBusy(false));
          }}
        >
          <h1>{authMode === "login" ? "Hey, there!" : "Create an account"}</h1>
          {authMode === "login" ? <p className="auth-sub">Great to see you, again!</p> : null}
          <label>
            <span>{authMode === "login" ? "Email or Username" : "Email"} <i>*</i></span>
            <span className="auth-field">
              <input value={authEmail} autoFocus autoComplete="username" spellCheck={false} autoCorrect="off" autoCapitalize="off" onChange={(event) => setAuthEmail(event.target.value)} />
            </span>
          </label>
          {authMode === "register" ? (
            <>
              <label>
                <span>Display Name</span>
                <span className="auth-field">
                  <input value={authDisplay} autoComplete="name" spellCheck={false} autoCorrect="off" autoCapitalize="words" onChange={(event) => setAuthDisplay(event.target.value)} />
                </span>
              </label>
              <label>
                <span>Username <i>*</i></span>
                <span className="auth-field">
                  <input value={authUser} autoComplete="username" spellCheck={false} autoCorrect="off" autoCapitalize="off" onChange={(event) => setAuthUser(event.target.value)} />
                </span>
              </label>
            </>
          ) : null}
          <label>
            <span>Password <i>*</i></span>
            <span className="auth-field">
              <input type={showPassword ? "text" : "password"} value={authPass} autoComplete={authMode === "login" ? "current-password" : "new-password"} spellCheck={false} autoCorrect="off" autoCapitalize="off" onChange={(event) => setAuthPass(event.target.value)} />
              <button type="button" aria-label={showPassword ? "Hide password" : "Show password"} onClick={() => setShowPassword((current) => !current)}>
                {showPassword ? <VisibilityOffIcon size={18} /> : <VisibilityIcon size={18} />}
              </button>
            </span>
          </label>
          {authMode === "login" ? (
            <button className="auth-link" type="button" onClick={() => setAuthNote("Password reset isn't available yet.")}>Forgot your password?</button>
          ) : (
            <label>
              <span>Date of Birth <i>*</i></span>
              <span className="dob-row">
                <span className="auth-field">
                  <select value={dobDay} onChange={(event) => setDobDay(event.target.value)} aria-label="Day">
                    <option value="">Day</option>
                    {days.map((day) => <option key={day} value={day}>{day}</option>)}
                  </select>
                  <ChevronIcon size={16} />
                </span>
                <span className="auth-field">
                  <select value={dobMonth} onChange={(event) => setDobMonth(event.target.value)} aria-label="Month">
                    <option value="">Month</option>
                    {months.map((month) => <option key={month} value={month}>{month}</option>)}
                  </select>
                  <ChevronIcon size={16} />
                </span>
                <span className="auth-field">
                  <select value={dobYear} onChange={(event) => setDobYear(event.target.value)} aria-label="Year">
                    <option value="">Year</option>
                    {years.map((year) => <option key={year} value={year}>{year}</option>)}
                  </select>
                  <ChevronIcon size={16} />
                </span>
              </span>
            </label>
          )}
          <button className={`auth-submit${authBusy ? " busy" : ""}`} type="submit" disabled={authBusy || !(authMode === "login" ? loginReady : registerReady)}>{authBusy ? "Please wait" : authMode === "login" ? "Log In" : "Create Account"}</button>
          {authNote ? <p className="auth-note" role="alert" key={authNote}>{authNote}</p> : null}
          {authMode === "login" ? (
            <p className="auth-switch">Need an account? <button type="button" onClick={() => { setAuthMode("register"); setAuthNote(""); }}>Register</button></p>
          ) : (
            <p className="auth-switch">Already have an account? <button type="button" onClick={() => { setAuthMode("login"); setAuthNote(""); }}>Log in</button></p>
          )}
        </form>
        <div className="auth-mark">
          <RamenMark size={150} />
          <strong>Yatai</strong>
        </div>
      </div>
    </div>
  );
}
