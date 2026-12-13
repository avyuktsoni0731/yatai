// Small pieces of the window used by more than one view.

import { useEffect, useRef, useState, type RefObject } from "react";
import { faceColor, initials } from "./desk";
import { handleOf } from "./format";
import { ChatBubbleIcon, PhoneIcon, RamenIcon, SettingsIcon } from "./icons";

type RailProps = {
  prefsOpen: boolean;
  /** Which screen is in front: the chats or the call. */
  place: "chat" | "call";
  /** A call is going on, so the phone button can bring it back. */
  inCall: boolean;
  onHome: () => void;
  onChat: () => void;
  onCall: () => void;
  onPrefs: () => void;
};

export function Rail({ prefsOpen, place, inCall, onHome, onChat, onCall, onPrefs }: RailProps) {
  return (
    <aside className="sidebar">
      <button className="brand-mark" type="button" aria-label="Home" title="Home" onClick={onHome}>
        <RamenIcon size={30} />
      </button>
      <button className={`nav-btn${place === "chat" ? " active" : " plain"}`} type="button" aria-label="Messages" title="Messages" aria-current={place === "chat" ? "page" : undefined} onClick={onChat}>
        <ChatBubbleIcon size={20} />
      </button>
      <button
        className={`nav-btn${place === "call" ? " active" : " plain"}${inCall ? " in-call" : ""}`}
        type="button"
        aria-label={inCall ? "Back to the call" : "Call"}
        title={inCall ? "Back to the call" : "Open a chat to call a friend"}
        aria-current={place === "call" ? "page" : undefined}
        disabled={!inCall}
        onClick={onCall}
      >
        <PhoneIcon size={20} />
        {inCall ? <i className="live-dot" /> : null}
      </button>
      <button className={`nav-btn plain rail-end${prefsOpen ? " active" : ""}`} type="button" aria-label="Settings" title="Settings" onClick={onPrefs}>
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

/** How long a closing layer takes to fade out; matches `--t-exit` in styles.css. */
export const EXIT_MS = 140;

/**
 * Keeps a layer mounted while it animates out. `mounted` stays true for
 * EXIT_MS after `open` turns false, and `state` is "closing" for that time, so
 * CSS can play the exit animation from `[data-state="closing"]`.
 */
export function usePresence(open: boolean, ms = EXIT_MS) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), ms);
    return () => window.clearTimeout(timer);
  }, [open, ms]);
  return { mounted: open || mounted, state: open ? "open" : "closing" } as const;
}

/** The last value that was not null, so a closing menu keeps its contents. */
export function useSticky<T>(value: T | null): T | null {
  const last = useRef(value);
  if (value !== null) last.current = value;
  return value ?? last.current;
}

/**
 * Calls `onDismiss` on a pointer press outside every element in `inside`
 * while `open` is true. Used for popovers that have no scrim.
 */
export function useOutside(open: boolean, inside: RefObject<HTMLElement>[], onDismiss: () => void) {
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    if (!open) return;
    const press = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (inside.some((ref) => ref.current?.contains(target))) return;
      dismiss.current();
    };
    window.addEventListener("pointerdown", press);
    return () => window.removeEventListener("pointerdown", press);
    // The refs are stable objects; only `open` decides whether to listen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}
