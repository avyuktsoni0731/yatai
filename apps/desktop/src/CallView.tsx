// The call window: the stage the native picture is drawn under, the
// floating tiles, and the dock. All of its state belongs to the window; this
// is only how it is drawn.

import type { Dispatch, MutableRefObject, ReactNode, RefObject, SetStateAction } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ChevronIcon,
  ChevronRightIcon,
  FullscreenExitIcon,
  FullscreenIcon,
  HeadphonesIcon,
  HeadphonesOffIcon,
  MicIcon,
  MicOffIcon,
  MonitorIcon,
  PhoneIcon,
  PhoneInTalkIcon,
  ShareIcon,
  StopShareIcon,
  VideoIcon
} from "./icons";
import { BITRATES, RESOLUTIONS, type Gear, type Menu, type Person, type ScreenChoice, type StageView, type TileCorner } from "./model";
import { playMute, playUnmute, primeAudio } from "./sounds";
import { Avatar, VolumeRow } from "./ui";

export type Slots = { main: StageView; a: StageView; b: StageView };

export type CallViewProps = {
  people: Person[];
  name: string;
  status: string;
  notice: string | null;
  sharing: boolean;
  watching: boolean;
  muted: boolean;
  setMuted: (muted: boolean) => void;
  deaf: boolean;
  toggleDeaf: () => void;
  busy: boolean;
  fullscreen: boolean;
  setFullscreen: (on: boolean) => void;
  chrome: boolean;
  menu: Menu;
  setMenu: (menu: Menu) => void;
  devicePane: "input" | "output" | null;
  setDevicePane: (pane: "input" | "output" | null) => void;
  popAt: { x: number; y: number } | null;
  setPopAt: (at: { x: number; y: number } | null) => void;
  paneShift: number;
  slots: Slots;
  setSlots: Dispatch<SetStateAction<Slots>>;
  tileAt: { x: number; y: number } | null;
  setTileAt: (at: { x: number; y: number } | null) => void;
  tileCorner: TileCorner;
  setTileCorner: (corner: TileCorner) => void;
  tileDragging: boolean;
  setTileDragging: (on: boolean) => void;
  tileDrag: MutableRefObject<{ dx: number; dy: number; sx: number; sy: number } | null>;
  panelRef: RefObject<HTMLDivElement>;
  micMenuRef: RefObject<HTMLDivElement>;
  resolution: number;
  fps: number;
  bitrate: number;
  tune: (next: Partial<{ resolution: number; fps: number; bitrate: number }>) => void;
  voice: number;
  screen: number;
  changeVoice: (next: number) => void;
  changeScreen: (next: number) => void;
  inputs: Gear[];
  outputs: Gear[];
  inputId: string;
  outputId: string;
  pickInput: (id: string) => void;
  pickOutput: (id: string) => void;
  noise: boolean;
  pickNoise: (on: boolean) => void;
  picker: ScreenChoice[] | null;
  showScreens: () => Promise<void>;
  useScreen: (id: number) => Promise<void>;
  shareScreen: () => Promise<void>;
  run: (task: () => Promise<unknown>, settle?: boolean) => Promise<void>;
  rail: ReactNode;
  settingsLayer: ReactNode;
};

export function CallView(props: CallViewProps) {
  const { people, name, status, notice, sharing, watching, muted, setMuted, deaf, toggleDeaf, busy, fullscreen, setFullscreen, chrome, menu, setMenu, devicePane, setDevicePane, popAt, setPopAt, paneShift, slots, setSlots, tileAt, setTileAt, tileCorner, setTileCorner, tileDragging, setTileDragging, tileDrag, panelRef, micMenuRef, resolution, fps, bitrate, tune, voice, screen, changeVoice, changeScreen, inputs, outputs, inputId, outputId, pickInput, pickOutput, noise, pickNoise, picker, showScreens, useScreen, shareScreen, run, rail, settingsLayer } = props;
  const others = people.filter((person) => !person.local);
  const featured = others.find((person) => person.speaking) ?? others[0];
  const you = people.find((person) => person.local);
  const talking = Boolean(featured && featured.speaking);
  const size = RESOLUTIONS[resolution] ?? RESOLUTIONS[1];
  const volumeOpen = menu === "audio" || menu === "hear";
  const shareOpen = menu === "share" || menu === "screens" || menu === "stream" || menu === "resolution" || menu === "fps" || menu === "bitrate";
  const inputName = inputs.find((item) => item.id === inputId)?.name || "System default";
  const outputName = outputs.find((item) => item.id === outputId)?.name || "System default";
  const placePop = (clientX: number, clientY: number) => {
    const panel = panelRef.current?.getBoundingClientRect();
    if (!panel) return;
    const popW = 196;
    const popH = 44;
    setPopAt({
      x: Math.max(8, Math.min(clientX - panel.left, panel.width - popW - 8)),
      y: Math.max(8, Math.min(clientY - panel.top, panel.height - popH - 8))
    });
  };
  const presenting = sharing || watching;
  const mainPerson = slots.main === "self" ? (you?.name || name || "You") : (featured?.name || you?.name || name || "You");
  const showCenter = !presenting || slots.main !== "screen";
  const pillOnScreen = presenting && slots.main === "screen";
  const pillPerson = pillOnScreen
    ? (sharing ? you : featured)
    : (slots.main === "self" || !featured ? you : featured);
  const pillName = pillPerson?.name || (presenting ? mainPerson : "Just you");
  const pillMuted = pillPerson ? (pillPerson.local ? muted : Boolean(pillPerson.muted)) : false;
  const renderTile = (view: StageView, slot: "a" | "b") => {
    if (view === "remote" && !featured) return null;
    const person = view === "self" ? (you?.name || name || "You") : (featured?.name || "Guest");
    const speaking = view === "self" ? Boolean(you?.speaking && !muted) : talking;
    return (
      <div
        key={slot}
        className={`face-tile${view === "self" ? " you-tile" : ""}${speaking ? " speaking" : ""}${view === "screen" ? " screen-tile" : ""}`}
        data-tile={slot}
        id={view === "screen" ? "screen-tile" : undefined}
      >
        {view === "screen" ? <MonitorIcon size={20} /> : <Avatar name={person} large />}
        <span>{view === "screen" ? "Screen" : person}</span>
      </div>
    );
  };
  return (
    <div className={`app mock${fullscreen ? " fullscreen" : ""}${fullscreen && chrome ? " chrome" : ""}`}>
      {settingsLayer}
        <header className="topbar" data-tauri-drag-region>
          <span className="topbar-title"><PhoneInTalkIcon size={16} /> Call</span>
          {notice || status ? <span className={`call-live${status && /microphone|could not|did not/i.test(status) ? " warn" : ""}`}>{notice ?? status}</span> : null}
          <button
            className="icon-quiet"
            type="button"
            aria-pressed={fullscreen}
            aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            onClick={() => {
              const on = !fullscreen;
              setFullscreen(on);
              void invoke("set_fullscreen", { body: { on } });
            }}
          >
            {fullscreen ? <FullscreenExitIcon size={18} /> : <FullscreenIcon size={18} />}
          </button>
        </header>
        <div className="shell call-shell">
          {rail}
          <div className="workspace call">
            <div
              className="call-panel"
              ref={panelRef}
              onContextMenu={(event) => {
                event.preventDefault();
                placePop(event.clientX, event.clientY);
                setDevicePane(null);
                setMenu(sharing ? "hear" : "audio");
              }}
            >
              <div className="stage" id="stage" />
              <div className="call-chrome">
                <div className={`center-face${showCenter ? " shown" : ""}`}>
                  <Avatar name={presenting ? mainPerson : (featured?.name || you?.name || name || "You")} large />
                </div>
                {volumeOpen && popAt ? (
                  <div className="voice-pop" role="dialog" aria-label={menu === "hear" ? "Screen audio" : "Voice"} style={{ left: popAt.x, top: popAt.y }} onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}>
                    <VolumeRow label={menu === "hear" ? "Audio" : "Voice"} value={menu === "hear" ? screen : voice} onChange={menu === "hear" ? changeScreen : changeVoice} />
                  </div>
                ) : null}
                {shareOpen ? (
                  <div className="menu-row" onContextMenu={(event) => event.stopPropagation()}>
                    <div className="mock-menu" role="dialog" aria-label="Share">
                      <button type="button" onClick={() => void showScreens()}>Select Screen <ChevronRightIcon size={18} /></button>
                      <button type="button" onClick={() => setMenu("stream")}>Stream Options <ChevronRightIcon size={18} /></button>
                    </div>
                    {menu === "screens" ? (
                      <div className="mock-menu" role="dialog" aria-label="Select a screen">
                        {picker && picker.length > 0 ? picker.map((choice) => (
                          <button key={choice.id} className="stack" type="button" onClick={() => void run(() => useScreen(choice.id))}>
                            <span>{choice.label}<small>{choice.width}x{choice.height}</small></span>
                          </button>
                        )) : <p>No screens found.</p>}
                      </div>
                    ) : null}
                    {menu === "stream" || menu === "resolution" || menu === "fps" || menu === "bitrate" ? (
                      <div className="mock-menu" role="dialog" aria-label="Stream options">
                        <button className="stack" type="button" onClick={() => setMenu("resolution")}><span>Resolution<small>{size.label.replace(" × ", "x")}</small></span><span className="chev"><ChevronRightIcon size={18} /></span></button>
                        <button className="stack" type="button" onClick={() => setMenu("fps")}><span>Framerate<small>{fps} Hz</small></span><span className="chev"><ChevronRightIcon size={18} /></span></button>
                        <button className="stack" type="button" onClick={() => setMenu("bitrate")}><span>Bitrate<small>{bitrate / 1000} Mbps</small></span><span className="chev"><ChevronRightIcon size={18} /></span></button>
                      </div>
                    ) : null}
                    {menu === "resolution" ? (
                      <div className="mock-menu" role="dialog" aria-label="Resolution">
                        {[...RESOLUTIONS].reverse().map((item) => {
                          const index = RESOLUTIONS.indexOf(item);
                          return (
                            <button key={item.label} type="button" className={index === resolution ? "picked" : ""} onClick={() => tune({ resolution: index })}>
                              <span>{item.label.replace(" × ", "x")}</span><i className="radio" />
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                    {menu === "fps" ? (
                      <div className="mock-menu" role="dialog" aria-label="Frame rate">
                        {[30, 60].map((value) => (
                          <button key={value} type="button" className={fps === value ? "picked" : ""} onClick={() => tune({ fps: value })}>
                            <span>{value} Hz</span><i className="radio" />
                          </button>
                        ))}
                      </div>
                    ) : null}
                    {menu === "bitrate" ? (
                      <div className="mock-menu" role="dialog" aria-label="Bitrate">
                        {BITRATES.map((value) => (
                          <button key={value} type="button" className={bitrate === value ? "picked" : ""} onClick={() => tune({ bitrate: value })}>
                            <span>{value / 1000} Mbps</span><i className="radio" />
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div
                  className={`tile-stack corner-${tileCorner}${tileAt ? " placed" : ""}${tileDragging ? " dragging" : ""}`}
                  style={tileAt ? { left: tileAt.x, top: tileAt.y } : undefined}
                  onTransitionEnd={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.propertyName !== "left" && event.propertyName !== "top") return;
                    if (!tileDrag.current) setTileAt(null);
                  }}
                  onContextMenu={(event) => event.stopPropagation()}
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    const origin = event.currentTarget.offsetParent;
                    if (!(origin instanceof HTMLElement)) return;
                    const originBox = origin.getBoundingClientRect();
                    const box = event.currentTarget.getBoundingClientRect();
                    tileDrag.current = {
                      dx: event.clientX - box.left,
                      dy: event.clientY - box.top,
                      sx: event.clientX,
                      sy: event.clientY
                    };
                    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* pointer capture is unavailable for this event */ }
                    setTileDragging(true);
                    setTileAt({ x: box.left - originBox.left, y: box.top - originBox.top });
                  }}
                  onPointerMove={(event) => {
                    const drag = tileDrag.current;
                    const origin = event.currentTarget.offsetParent;
                    if (!drag || !(origin instanceof HTMLElement)) return;
                    const originBox = origin.getBoundingClientRect();
                    const maxX = originBox.width - event.currentTarget.offsetWidth - 4;
                    const maxY = originBox.height - event.currentTarget.offsetHeight - 4;
                    setTileAt({
                      x: Math.min(maxX, Math.max(4, event.clientX - originBox.left - drag.dx)),
                      y: Math.min(maxY, Math.max(4, event.clientY - originBox.top - drag.dy))
                    });
                  }}
                  onPointerUp={(event) => {
                    const drag = tileDrag.current;
                    const origin = event.currentTarget.offsetParent;
                    tileDrag.current = null;
                    if (!drag || !(origin instanceof HTMLElement)) {
                      setTileDragging(false);
                      return;
                    }
                    const originBox = origin.getBoundingClientRect();
                    const node = event.currentTarget;
                    const x = event.clientX - originBox.left - drag.dx;
                    const y = event.clientY - originBox.top - drag.dy;
                    const corner: TileCorner = `${y + node.offsetHeight / 2 < originBox.height / 2 ? "t" : "b"}${x + node.offsetWidth / 2 < originBox.width / 2 ? "l" : "r"}`;
                    const target = {
                      x: corner.endsWith("l") ? 12 : originBox.width - node.offsetWidth - 12,
                      y: corner.startsWith("t") ? 12 : originBox.height - node.offsetHeight - 12
                    };
                    setTileCorner(corner);
                    setTileDragging(false);
                    const moved = Math.hypot(event.clientX - drag.sx, event.clientY - drag.sy);
                    if (moved < 6) {
                      setTileAt(null);
                      if (presenting) {
                        const hit = (event.target as Element).closest<HTMLElement>("[data-tile]");
                        const slot = hit?.dataset.tile;
                        if (slot === "a" || slot === "b") {
                          setSlots((current) => ({ ...current, main: current[slot], [slot]: current.main }));
                        }
                      }
                      return;
                    }
                    requestAnimationFrame(() => setTileAt(target));
                  }}
                >
                  <div className={`tile-slot${presenting ? "" : " shut"}`}>
                    <div className="tile-clip">{renderTile(slots.a, "a")}</div>
                  </div>
                  <div className="tile-slot">
                    <div className="tile-clip">
                      {presenting ? renderTile(slots.b, "b") : (
                        <div className={`face-tile you-tile${you?.speaking && !muted ? " speaking" : ""}`}>
                          <Avatar name={you?.name || name || "You"} large />
                          <span>{you?.name || name || "You"}</span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
                <div className="name-pill">
                  {pillOnScreen ? <MonitorIcon size={16} /> : null}
                  {pillMuted ? <span className="muted-mic"><MicOffIcon size={16} /></span> : null}
                  <strong>{pillName}</strong>
                </div>
                <div className="call-dock" onContextMenu={(event) => event.stopPropagation()}>
                  <div className="controls">
                    <div className={`tool${muted ? " on" : ""}${menu === "devices" ? " open" : ""}`}>
                      <button
                        type="button"
                        aria-pressed={muted}
                        aria-label={muted ? "Unmute" : "Mute"}
                        onClick={() => {
                          primeAudio();
                          const next = !muted;
                          void run(async () => {
                            await invoke("set_muted", { body: { muted: next } });
                            setMuted(next);
                            if (next) playMute();
                            else playUnmute();
                          });
                        }}
                      >
                        {muted ? <MicOffIcon size={18} /> : <MicIcon size={18} />}
                      </button>
                      <button className={`caret${menu === "devices" ? " open" : ""}`} type="button" aria-label="Microphone settings" onClick={() => { setDevicePane(null); setMenu(menu === "devices" ? null : "devices"); }}>
                        <ChevronIcon size={16} />
                      </button>
                      {menu === "devices" ? (
                        <div className="pop-anchor" onContextMenu={(event) => event.stopPropagation()}>
                          <div className="mock-menu" role="dialog" aria-label="Microphone settings" ref={micMenuRef}>
                            <button className="stack" type="button" data-pane="input" onClick={() => setDevicePane(devicePane === "input" ? null : "input")}>
                              <span>Input Device<small>{inputName}</small></span>
                              <span className="chev"><ChevronRightIcon size={18} /></span>
                            </button>
                            <button className="stack" type="button" data-pane="output" onClick={() => setDevicePane(devicePane === "output" ? null : "output")}>
                              <span>Output Device<small>{outputName}</small></span>
                              <span className="chev"><ChevronRightIcon size={18} /></span>
                            </button>
                            <button type="button" onClick={() => pickNoise(!noise)}>
                              <span>Noise Suppression</span>
                              <i className={`check${noise ? " on" : ""}`}>{noise ? "✓" : ""}</i>
                            </button>
                          </div>
                          {devicePane ? (
                            <div className="mock-menu pane" role="dialog" aria-label={devicePane === "input" ? "Input Device" : "Output Device"} style={{ marginTop: paneShift }}>
                              <button type="button" className={(devicePane === "input" ? inputId : outputId) === "" ? "picked" : ""} onClick={() => devicePane === "input" ? pickInput("") : pickOutput("")}>
                                <span>System default</span><i className="radio" />
                              </button>
                              {(devicePane === "input" ? inputs : outputs).map((device) => (
                                <button key={device.id} type="button" className={(devicePane === "input" ? inputId : outputId) === device.id ? "picked" : ""} onClick={() => devicePane === "input" ? pickInput(device.id) : pickOutput(device.id)}>
                                  <span>{device.name}</span><i className="radio" />
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                    <div className="tool">
                      <button type="button" aria-label="Camera"><VideoIcon size={18} /></button>
                      <button className="caret" type="button" aria-label="Camera" tabIndex={-1}><ChevronIcon size={16} /></button>
                    </div>
                    <div className={`tool${deaf ? " on" : ""}${volumeOpen ? " open" : ""}`}>
                      <button type="button" aria-pressed={deaf} aria-label={deaf ? "Undeafen" : "Deafen"} onClick={toggleDeaf}>
                        {deaf ? <HeadphonesOffIcon size={18} /> : <HeadphonesIcon size={18} />}
                      </button>
                      <button className={`caret${volumeOpen ? " open" : ""}`} type="button" aria-label="Volume" onClick={(event) => {
                        if (volumeOpen) { setMenu(null); return; }
                        const box = event.currentTarget.getBoundingClientRect();
                        placePop(box.left, box.top - 48);
                        setMenu(sharing ? "hear" : "audio");
                      }}>
                        <ChevronIcon size={16} />
                      </button>
                    </div>
                    <span className="control-split" />
                    <div className={`tool${sharing ? " live" : ""}${shareOpen ? " open" : ""}`}>
                      <button type="button" aria-pressed={sharing} aria-label={sharing ? "Stop sharing" : "Share screen"} onClick={() => void run(shareScreen)}>
                        {sharing ? <StopShareIcon size={18} /> : <ShareIcon size={18} />}
                      </button>
                      <button className={`caret${shareOpen ? " open" : ""}`} type="button" aria-label="Share settings" onClick={() => setMenu(menu === "share" ? null : "share")}>
                        <ChevronIcon size={16} />
                      </button>
                    </div>
                  </div>
                  <button className="hangup" type="button" disabled={busy} aria-label="Leave" onClick={() => { primeAudio(); void run(() => invoke("leave")); }}>
                    <PhoneIcon size={18} />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
    </div>
  );
}
