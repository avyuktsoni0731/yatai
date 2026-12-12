// Small pieces of the window used by more than one view.

import { faceColor, initials } from "./desk";
import { handleOf } from "./format";
import { ChatBubbleIcon, PhoneIcon, RamenIcon, SettingsIcon } from "./icons";

export function Rail({ prefsOpen, onHome, onPrefs }: { prefsOpen: boolean; onHome: () => void; onPrefs: () => void }) {
  return (
    <aside className="sidebar">
      <button className="brand-mark" type="button" aria-label="Home" onClick={onHome}>
        <RamenIcon size={30} />
      </button>
      <button className="nav-btn active" type="button" aria-label="Messages">
        <ChatBubbleIcon size={20} />
      </button>
      <button className="nav-btn plain" type="button" aria-label="Call" disabled>
        <PhoneIcon size={20} />
      </button>
      <button className={`nav-btn plain rail-end${prefsOpen ? " active" : ""}`} type="button" aria-label="Settings" onClick={onPrefs}>
        <SettingsIcon size={20} />
      </button>
    </aside>
  );
}

export function VolumeRow({label, value, onChange}: {label: string; value: number; onChange: (value: number) => void }) {
  return (
      <label className="slider-card">
        <span>{label}</span>
        <input
          type="range"
          min={0}
          max={200}
          step={5}
          value={value}
          aria-label={label === "Voice" ? "Other person's volume" : "Screen audio volume"}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <strong>{value}%</strong>
      </label>
      );
}

export function NameLine({ display, username }: { display?: string; username: string }) {
  const handle = handleOf(username);
  const title = display?.trim() ?? "";
  if (!title) return <span className="name-line bare"><small>{handle}</small></span>;
  return (
    <span className="name-line">
      <strong>{title}</strong>
      <small>{handle}</small>
    </span>
  );
}

export function Avatar({name, online = false, large = false, small = false, image = ""}: {name: string; online?: boolean; large?: boolean; small?: boolean; image?: string }) {
  return (
      <span className={`avatar${large ? " lg" : ""}${small ? " sm" : ""}${image ? " photo" : ""}`} style={image ? undefined : { background: faceColor(name) }}>
        {image ? <img src={image} alt="" /> : initials(name)}
        {online ? <i className="presence on" /> : null}
      </span>
      );
}
