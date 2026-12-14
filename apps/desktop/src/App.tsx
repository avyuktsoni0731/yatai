import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loadDesk, saveDesk, type Desk, type Mail } from "./desk";
import { playEnter, playExit, playJoined, playLeft, primeAudio } from "./sounds";
import {
  RESOLUTIONS,
  type Account,
  type Ask,
  type ChatNote,
  type ChatRow,
  type ChatSync,
  type Circle,
  type Gear,
  type Line,
  type LineBook,
  type Menu,
  type Note,
  type Person,
  type PersonCard,
  type Profile,
  type ScreenChoice,
  type StageView,
  type TileCorner
} from "./model";
import { accountError, blendNotes, pairRoom, readCard } from "./format";
import { Rail, usePresence } from "./ui";
import { AuthScreen } from "./AuthScreen";
import { SettingsModal } from "./SettingsModal";
import { CallView } from "./CallView";
import { HomeView } from "./HomeView";

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [name, setName] = useState("");
  const [room, setRoom] = useState("");
  const [invite, setInvite] = useState("");
  const [phase, setPhase] = useState<"home" | "joining" | "call">("home");
  const [status, setStatus] = useState("");
  const [sharing, setSharing] = useState(false);
  const [watching, setWatching] = useState(false);
  const [muted, setMuted] = useState(false);
  const [deaf, setDeaf] = useState(false);
  const [resolution, setResolution] = useState(1);
  const [fps, setFps] = useState(60);
  const [bitrate, setBitrate] = useState(40000);
  const [voice, setVoice] = useState(100);
  const [screen, setScreen] = useState(100);
  const [inputId, setInputId] = useState("");
  const [outputId, setOutputId] = useState("");
  const [noise, setNoise] = useState(true);
  const [inputs, setInputs] = useState<Gear[]>([]);
  const [outputs, setOutputs] = useState<Gear[]>([]);
  const [fullscreen, setFullscreen] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [displayId, setDisplayId] = useState<number | null>(null);
  const [picker, setPicker] = useState<ScreenChoice[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [people, setPeople] = useState<Person[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [desk, setDesk] = useState<Desk>(loadDesk);
  const [menu, setMenu] = useState<Menu>(null);
  const [devicePane, setDevicePane] = useState<"input" | "output" | null>(null);
  const [popAt, setPopAt] = useState<{ x: number; y: number } | null>(null);
  const [slots, setSlots] = useState<{ main: StageView; a: StageView; b: StageView }>({ main: "screen", a: "remote", b: "self" });
  const [tileAt, setTileAt] = useState<{ x: number; y: number } | null>(null);
  const [tileDragging, setTileDragging] = useState(false);
  const [tileCorner, setTileCorner] = useState<TileCorner>("br");
  const [paneShift, setPaneShift] = useState(0);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [prefsOpen, setPrefsOpen] = useState(false);
  // During a call, the chats can be brought to the front without leaving it.
  const [away, setAway] = useState(false);
  const [session, setSession] = useState(() => {
    const preview = import.meta.env.DEV ? new URLSearchParams(window.location.search).get("preview") : null;
    if (preview === "login" || preview === "register") return false;
    if (preview) return true;
    const saved = localStorage.getItem("mycord.session");
    return Boolean(saved && saved !== "1");
  });
  const [displayName, setDisplayName] = useState(() => localStorage.getItem("mycord.display") || "");
  const [portrait, setPortrait] = useState("");
  const [faces, setFaces] = useState<Record<string, string>>({});
  const [authNote, setAuthNote] = useState("");
  const [friendOpen, setFriendOpen] = useState(false);
  const [pendingOpen, setPendingOpen] = useState(false);
  const [asks, setAsks] = useState<Ask[]>(() => (
    import.meta.env.DEV && new URLSearchParams(window.location.search).get("preview") === "pending"
      ? [{ name: "Asna Fatimah", direction: "in" }, { name: "Asna Fatimah", direction: "out" }]
      : []
  ));
  const [friendQuery, setFriendQuery] = useState("");
  const [foundPeople, setFoundPeople] = useState<PersonCard[]>([]);
  const [friendNote, setFriendNote] = useState("");
  const [chatNote, setChatNote] = useState("");
  const [inbox, setInbox] = useState<ChatRow[]>([]);
  const [typing, setTyping] = useState<string[]>([]);
  const [lines, setLines] = useState<Line[]>([]);
  const [looking, setLooking] = useState(false);
  const sharingRef = useRef(false);
  const remotesRef = useRef<Set<string> | null>(null);
  const noticeTimer = useRef(0);
  const roomRef = useRef(room);
  const pendingShare = useRef(false);
  const heard = useRef({ voice: 100, screen: 100 });
  const transcriptRef = useRef<HTMLDivElement>(null);
  const stickTranscript = useRef(true);
  const dialPeer = useRef<string | null>(null);
  const draftRef = useRef("");
  const activeRef = useRef<string | null>(null);
  const liveTypingAt = useRef(new Map<string, number>());
  const liveSent = useRef({ who: "", on: false });
  const onLiveRef = useRef<(frame: { type?: string; message?: ChatNote; username?: string; on?: boolean }) => void>(() => {});
  const phaseRef = useRef(phase);
  const closeChatRef = useRef<() => void>(() => {});
  const escapeRef = useRef<() => void>(() => {});
  const menuRef = useRef<Menu>(null);
  activeRef.current = active;
  phaseRef.current = phase;
  menuRef.current = menu;
  const shareRef = useRef<() => Promise<void>>(async () => { });
  const panelRef = useRef<HTMLDivElement>(null);
  const micMenuRef = useRef<HTMLDivElement>(null);
  const tileDrag = useRef<{ dx: number; dy: number; sx: number; sy: number } | null>(null);
  const tileCornerRef = useRef<TileCorner>("br");
  const tileAtRef = useRef<{ x: number; y: number } | null>(null);
  const postStageRef = useRef<() => void>(() => { });
  roomRef.current = room;
  tileCornerRef.current = tileCorner;
  tileAtRef.current = tileAt;

  const saved = (next?: Partial<Profile>): Profile => ({
    name,
    room,
    invite,
    resolution,
    fps,
    bitrateKbps: bitrate,
    dark: theme === "dark",
    voice,
    screen,
    input: inputId,
    output: outputId,
    noise,
    ...next
  });

  function persist(next?: Partial<Profile>) {
    void invoke("remember", { body: saved(next) }).catch(() => { });
  }

  function loadDevices() {
    void invoke<Gear[]>("inputs").then(setInputs).catch(() => { });
    void invoke<Gear[]>("outputs").then(setOutputs).catch(() => { });
  }

  function pickInput(id: string) {
    setInputId(id);
    persist({ input: id });
    void invoke("set_input", { body: { id } }).catch(() => { });
  }

  function pickOutput(id: string) {
    setOutputId(id);
    persist({ output: id });
    void invoke("set_output", { body: { id } }).catch(() => { });
  }

  function pickNoise(on: boolean) {
    setNoise(on);
    persist({ noise: on });
    void invoke("set_noise", { body: { on } }).catch(() => { });
  }

  function commit(recipe: (current: Desk) => Desk) {
    setDesk((current) => {
      const next = recipe(current);
      saveDesk(next);
      return next;
    });
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (event: MediaQueryListEvent) => {
      const next = event.matches ? "dark" : "light";
      setTheme(next);
      persist({ dark: next === "dark" });
    };
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  useEffect(() => {
    loadDevices();
  }, [phase]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const preview = new URLSearchParams(window.location.search).get("preview");
    if (!preview) return;
    const now = Date.now();
    setTheme("dark");
    setName("Avyukt");
    setDisplayName(preview === "handle" ? "" : "Avyukt Soni");
    setRoom("project-sync");
    setDesk({
      recents: [
        { room: "mycord-room", people: 2, at: now - 12 * 60_000 },
        { room: "project-sync", people: 2, at: now - 3_600_000 },
        { room: "game-night", people: 3, at: now - 86_400_000 }
      ],
      friends: [
        { name: "souvlakee", room: "project-sync", at: now - 120_000, added: true },
        { name: "Asna Fatimah", room: "project-sync", at: now - 3_600_000, added: true },
        { name: "malubulu", room: "mycord-room", at: now - 7_200_000, added: true },
        { name: "Divyank Shandilya", room: "project-sync", at: now - 86_400_000, added: true },
        { name: "beat_n", room: "game-night", at: now - 172_800_000, added: true }
      ],
      threads: [
        {
          name: "souvlakee",
          room: "project-sync",
          notes: [
            { id: "1", author: "Avyukt", text: "hey, free for a quick session?", at: now - 26 * 60_000 },
            { id: "2", author: "souvlakee", text: "yeah, in a bit", at: now - 22 * 60_000 },
            { id: "3", author: "souvlakee", text: "wanna hop on a call and go through the project?", at: now - 20 * 60_000 },
            { id: "4", author: "Avyukt", text: "sure, let's do it", at: now - 18 * 60_000 }
          ]
        }
      ]
    });
    if (preview === "login" || preview === "register") {
      setSession(false);
      return;
    }
    setSession(true);
    if (preview === "typing") {
      setActive("souvlakee");
      setTyping(["souvlakee"]);
      return;
    }
    if (preview === "inbox" || preview === "add" || preview === "search" || preview === "pending" || preview === "settings" || preview === "appearance" || preview === "photo" || preview === "handle") {
      setActive("");
      if (preview === "add" || preview === "search") setFriendOpen(true);
      if (preview === "search") {
        setFriendQuery("@asnaxjk");
        setFoundPeople([
          { username: "asnaxjk", display: "Asna Fatimah" },
          { username: "newperson" }
        ]);
      }
      if (preview === "pending") setPendingOpen(true);
      if (preview === "settings" || preview === "appearance" || preview === "photo") {
        setPrefsOpen(true);
      }
      return;
    }
    if (preview !== "inbox") setActive("souvlakee");
    if (preview === "call" || preview === "share" || preview === "watch" || preview === "options" || preview === "mics" || preview === "screens") {
      setPhase("call");
      setSharing(preview === "share" || preview === "options");
      if (preview === "options") {
        setMenu("resolution");
        setPicker([
          { id: 1, label: "LG ULTRAGEAR", width: 1920, height: 1080 },
          { id: 2, label: "LG FHD", width: 1080, height: 1920 }
        ]);
      }
      if (preview === "mics") setMenu("devices");
      if (preview === "screens") {
        setMenu("screens");
        setPicker([
          { id: 1, label: "LG ULTRAGEAR", width: 1920, height: 1080 },
          { id: 2, label: "LG FHD", width: 1080, height: 1920 }
        ]);
      }
      setPeople([
        { name: "Avyukt", local: true, speaking: false },
        { name: "souvlakee", local: false, speaking: true }
      ]);
      setWatching(preview === "watch");
      setStatus("In the room");
    } else if (preview === "inbox") {
      setActive("");
    }
  }, []);

  useEffect(() => {
    void invoke<Profile>("profile")
      .then((stored) => {
        if (new URLSearchParams(window.location.search).has("preview") && import.meta.env.DEV) return;
        const accountName = localStorage.getItem("mycord.user");
        setName(accountName || stored.name);
        setRoom(stored.room);
        setInvite(stored.invite);
        setResolution(stored.resolution);
        setFps(stored.fps);
        setBitrate(stored.bitrateKbps);
        setTheme(stored.dark ? "dark" : "light");
        setVoice(stored.voice ?? 100);
        setScreen(stored.screen ?? 100);
        setInputId(stored.input ?? "");
        setOutputId(stored.output ?? "");
        const suppression = stored.noise ?? true;
        setNoise(suppression);
        void invoke("set_noise", { body: { on: suppression } }).catch(() => { });
      })
      .catch(() => { });
  }, []);

  function flash(text: string) {
    setNotice(text);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2400);
  }

  useEffect(() => {
    const unlisten = listen<Note>("engine", (event) => {
      const note = event.payload;
      if (note.kind === "status") {
        setStatus(note.text);
        setPhase((current) => {
          if (current !== "joining") return current;
          dropDial();
          return "home";
        });
        setBusy(false);
      } else if (note.kind === "joined") {
        setPhase("call");
        setStatus("");
        setBusy(false);
        remotesRef.current = null;
        playJoined();
        const roomName = roomRef.current;
        commit((current) => ({
          ...current,
          recents: [{ room: roomName, people: 1, at: Date.now() }, ...current.recents.filter((item) => item.room !== roomName)].slice(0, 20)
        }));
      } else if (note.kind === "left") {
        dropDial();
        setPhase("home");
        setPeople([]);
        setSharing(false);
        setWatching(false);
        sharingRef.current = false;
        remotesRef.current = null;
        setMuted(false);
        setDeaf(false);
        setFullscreen(false);
        setNotice(null);
        setMenu(null);
        setAway(false);
        setStatus("");
        setBusy(false);
        playLeft();
        void invoke("set_fullscreen", { body: { on: false } });
      } else if (note.kind === "sharing") {
        setSharing(note.on);
        sharingRef.current = note.on;
        setStatus(note.on ? "Sharing your screen." : "");
      } else if (note.kind === "watching") {
        setWatching(note.on);
      } else if (note.kind === "people") {
        setPeople(note.people);
        const remotes = note.people.filter((person) => !person.local);
        const names = remotes.map((person) => person.name);
        const previous = remotesRef.current;
        remotesRef.current = new Set(names);
        if (previous) {
          for (const person of names) {
            if (!previous.has(person)) {
              flash(`${person} joined`);
              playEnter();
            }
          }
          for (const person of previous) {
            if (!names.includes(person)) {
              flash(`${person} left`);
              playExit();
            }
          }
        } else if (names.length > 0) {
          window.setTimeout(() => playEnter(), 220);
        }
        if (!sharingRef.current) {
          setStatus((current) => (
            /microphone|could not|did not/i.test(current) ? current : ""
          ));
        }
        if (remotes.length > 0) {
          commit((current) => ({
            ...current,
            recents: current.recents.map((item, index) => (index === 0 ? { ...item, people: note.people.length } : item))
          }));
        }
      }
    });
    return () => {
      void unlisten.then((stop) => stop());
    };
  }, []);

  useEffect(() => {
    if (!fullscreen) {
      setChrome(true);
      return;
    }
    let timer = 0;
    let overControls = false;
    const hide = () => {
      // A menu or the pointer on the controls keeps them up.
      if (menuRef.current || overControls) {
        timer = window.setTimeout(hide, 600);
        return;
      }
      setChrome(false);
    };
    const show = (event?: MouseEvent) => {
      const target = event?.target;
      overControls = target instanceof Element && Boolean(target.closest(".call-dock, .tile-stack, .name-pill, .mock-menu, .voice-pop, .topbar"));
      setChrome(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(hide, 2200);
    };
    show();
    window.addEventListener("mousemove", show);
    window.addEventListener("pointerdown", show);
    return () => {
      window.removeEventListener("mousemove", show);
      window.removeEventListener("pointerdown", show);
      window.clearTimeout(timer);
    };
  }, [fullscreen]);

  useEffect(() => {
    setSlots({ main: "screen", a: "remote", b: "self" });
    if (!tileDrag.current) setTileAt(null);
  }, [sharing, watching]);

  useEffect(() => {
    if (phase !== "call") return;
    const onResize = () => {
      const panel = panelRef.current;
      const stack = panel?.querySelector(".tile-stack") as HTMLElement | null;
      const origin = stack?.offsetParent;
      if (!panel || !stack || !(origin instanceof HTMLElement)) return;
      const box = origin.getBoundingClientRect();
      /* Always clamp tile-stack inside the visible panel area */
      if (tileAtRef.current && !tileDrag.current) {
        const corner = tileCornerRef.current;
        const edge = document.querySelector(".app.fullscreen") ? 20 : 12;
        setTileAt({
          x: Math.min(box.width - stack.offsetWidth - edge, Math.max(edge, corner.endsWith("l") ? edge : box.width - stack.offsetWidth - edge)),
          y: Math.min(box.height - stack.offsetHeight - edge, Math.max(edge, corner.startsWith("t") ? edge : box.height - stack.offsetHeight - edge))
        });
      }
    };
    window.addEventListener("resize", onResize);
    /* Clamp once on mount as well */
    requestAnimationFrame(onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [phase]);

  useLayoutEffect(() => {
    if (menu !== "devices" || !devicePane || !micMenuRef.current) return;
    const row = micMenuRef.current.querySelector(`[data-pane="${devicePane}"]`);
    if (!row) return;
    const menuBox = micMenuRef.current.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    setPaneShift(rowBox.top - menuBox.top);
  }, [menu, devicePane, inputs, outputs]);

  postStageRef.current = () => {
    if (phase !== "call" || away) return;
    const stage = document.getElementById("stage");
    const panel = panelRef.current;
    if (!stage || !panel) return;
    const stageRect = stage.getBoundingClientRect();
    const presenting = sharing || watching;
    const screenTile = document.getElementById("screen-tile");
    const shrunk = Boolean(presenting && screenTile && slots.main !== "screen");
    let x = stageRect.x;
    let y = stageRect.y;
    let width = stageRect.width;
    let height = stageRect.height;
    let radius = fullscreen ? 0 : 15;
    const holes: { x: number; y: number; width: number; height: number }[] = [];
    if (shrunk && screenTile) {
      const tile = screenTile.getBoundingClientRect();
      x = tile.x;
      y = tile.y;
      width = tile.width;
      height = tile.height;
      radius = 12;
    } else {
      const cut = (node: Element) => {
        // Opacity is inherited visually but not in computed style: a card
        // inside the faded-out stack still reports 1. Without walking up, its
        // hole stayed open and showed as an empty black box over the picture.
        let seen = 1;
        for (let at: Element | null = node; at && at !== panel; at = at.parentElement) {
          seen *= Number(getComputedStyle(at).opacity);
        }
        if (seen <= 0.02) return;
        const box = node.getBoundingClientRect();
        if (box.width < 2 || box.height < 2) return;
        const left = Math.round(box.x - x);
        const top = Math.round(box.y - y);
        const right = Math.round(box.right - x);
        const bottom = Math.round(box.bottom - y);
        holes.push({ x: left, y: top, width: Math.max(2, right - left), height: Math.max(2, bottom - top) });
      };
      panel.querySelectorAll(".face-tile, .name-pill, .controls, .hangup, .voice-pop, .mock-menu, .pop-anchor").forEach(cut);
      // The settings dialog sits over the call too; without a hole the
      // picture was drawn on top of it.
      document.querySelectorAll(".settings-modal").forEach(cut);
    }
    void invoke("stage_rect", {
      body: { x, y, width: Math.max(2, width), height: Math.max(2, height), visible: true, radius, holes }
    }).catch(() => { });
  };

  useEffect(() => {
    if (phase !== "call" || away) {
      void invoke("stage_rect", { body: { x: 0, y: 0, width: 0, height: 0, visible: false, radius: 0, holes: [] } }).catch(() => { });
      return;
    }
    const post = () => postStageRef.current();
    post();
    const observer = new ResizeObserver(post);
    const stage = document.getElementById("stage");
    if (stage) observer.observe(stage);
    if (panelRef.current) observer.observe(panelRef.current);
    window.addEventListener("resize", post);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", post);
      void invoke("stage_rect", { body: { x: 0, y: 0, width: 0, height: 0, visible: false, radius: 0, holes: [] } }).catch(() => { });
    };
  }, [phase, away]);

  useLayoutEffect(() => {
    if (phase !== "call" || away) return;
    postStageRef.current();
    // Menus, tiles and the full-screen controls animate in and out. Follow
    // them for a little longer than the longest animation so the holes in
    // the picture match where they end up, and close once they are gone.
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      postStageRef.current();
      if (now - start < 560) {
        frame = requestAnimationFrame(tick);
      }
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [phase, away, fullscreen, chrome, sharing, watching, slots, tileCorner, tileAt, menu, devicePane, prefsOpen]);

  useEffect(() => {
    if (phase !== "call") return;
    void invoke("set_voice", { body: { percent: voice } }).catch(() => { });
    void invoke("set_screen", { body: { percent: screen } }).catch(() => { });
  }, [phase, voice, screen]);

  useEffect(() => {
    if (!menu) return;
    const close = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".caret, .mock-menu, .menu-row, .pop-anchor, .slider-card, .voice-pop")) return;
      setMenu(null);
      setDevicePane(null);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu]);

  useEffect(() => {
    if (phase === "call" && pendingShare.current) {
      pendingShare.current = false;
      void shareRef.current();
    }
  }, [phase]);

  useEffect(() => {
    const syncFullscreen = () => {
      void getCurrentWindow().isFullscreen().then((isFull) => {
        setFullscreen(isFull);
      }).catch(() => { });
    };
    window.addEventListener("resize", syncFullscreen);
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        document.getElementById("thread-search")?.focus();
      }
      if (event.key === "Escape") escapeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("resize", syncFullscreen);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  async function run(task: () => Promise<unknown>, settle = true) {
    setBusy(true);
    try {
      await task();
      if (settle) setBusy(false);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
      setBusy(false);
      setPhase((current) => (current === "joining" ? "home" : current));
    }
  }

  const picture = () => {
    const size = RESOLUTIONS[resolution] ?? RESOLUTIONS[1];
    return { width: size.width, height: size.height, fps, bitrateKbps: bitrate, displayId };
  };

  async function loadScreens() {
    try {
      return await invoke<ScreenChoice[]>("screens");
    } catch {
      return [];
    }
  }

  async function shareScreen() {
    if (sharingRef.current) {
      await invoke("stop_share");
      return;
    }
    const found = await loadScreens();
    if (found.length > 1) {
      setPicker(found);
      setMenu("screens");
      return;
    }
    const next = found[0]?.id ?? null;
    setDisplayId(next);
    await invoke("share", { body: { ...picture(), displayId: next } });
  }

  async function showScreens() {
    setPicker(await loadScreens());
    setMenu("screens");
  }

  async function useScreen(id: number) {
    setPicker(null);
    setDisplayId(id);
    setMenu(null);
    if (sharingRef.current) await invoke("stop_share");
    await invoke("share", { body: { ...picture(), displayId: id } });
  }
  shareRef.current = shareScreen;

  function joinRoom(nextRoom: string, share = false) {
    const accountName = localStorage.getItem("mycord.user");
    const nextName = (accountName || name).trim();
    const target = nextRoom.trim();
    if (!nextName || !target) {
      setStatus("Choose a friend to call.");
      return;
    }
    primeAudio();
    pendingShare.current = share;
    setName(nextName);
    setRoom(target);
    setPrefsOpen(false);
    setAway(false);
    setPhase("joining");
    setStatus("Joining the room.");
    persist({ name: nextName, room: target });
    const saved = localStorage.getItem("mycord.session");
    void run(() => invoke("join", { body: { name: nextName, room: target, invite: invite.trim() ? invite.trim() : null, session: saved && saved !== "1" ? saved : null } }), false);
  }

  function dropDial() {
    const peer = dialPeer.current;
    dialPeer.current = null;
    if (!peer) return;
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    const saved = localStorage.getItem("mycord.session");
    if (!saved || saved === "1") return;
    void invoke("line", { body: { session: saved, action: "end", username: peer, at: Date.now() } }).catch(() => { });
  }

  function callFriend(friendName: string, roomName?: string) {
    if (phase === "call" || phase === "joining") {
      setAway(false);
      return;
    }
    const person = friendName.trim();
    const mine = (localStorage.getItem("mycord.user") || name).trim();
    const target = (roomName || pairRoom(mine, person)).trim();
    if (!mine || !person || !target) {
      setStatus("Choose a friend to call.");
      return;
    }
    dialPeer.current = person;
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) {
      joinRoom(target);
      return;
    }
    const saved = localStorage.getItem("mycord.session");
    if (!saved || saved === "1") {
      dialPeer.current = null;
      setStatus("Sign in again.");
      return;
    }
    void invoke<LineBook>("line", { body: { session: saved, action: "live", username: person, at: Date.now() } })
      .then(() => joinRoom(target))
      .catch((err: unknown) => {
        dialPeer.current = null;
        setStatus(accountError(err));
      });
  }

  function rememberAccount(account: { username: string; session: string; display?: string; photo?: string }, keepLocal = false) {
    localStorage.setItem("mycord.session", account.session);
    localStorage.setItem("mycord.user", account.username);
    enterApp(account.username);
    if (typeof account.display === "string") {
      const next = account.display || (keepLocal ? localStorage.getItem("mycord.display") || "" : "");
      setDisplayName(next);
      if (next) localStorage.setItem("mycord.display", next);
      else localStorage.removeItem("mycord.display");
    }
    if (typeof account.photo === "string") setPortrait(account.photo);
  }

  function signedIn(account: Account, chosenDisplay?: string) {
    if (chosenDisplay !== undefined) {
      setDisplayName(chosenDisplay);
      if (chosenDisplay) localStorage.setItem("mycord.display", chosenDisplay);
      else localStorage.removeItem("mycord.display");
    }
    rememberAccount(account);
  }

  function enterApp(displayName: string) {
    const next = displayName.trim();
    if (next) {
      setName(next);
      localStorage.setItem("mycord.user", next);
      persist({ name: next });
    }
    setSession(true);
    setAuthNote("");
  }

  useEffect(() => {
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    const saved = localStorage.getItem("mycord.session");
    if (!saved || saved === "1") {
      if (saved === "1") localStorage.removeItem("mycord.session");
      setSession(false);
      return;
    }
    let cancel = false;
    void invoke<{ username: string; session: string; display?: string; photo?: string }>("account", { body: { action: "session", session: saved } })
      .then((account) => {
        if (cancel) return;
        rememberAccount(account, true);
      })
      .catch((err: unknown) => {
        if (cancel) return;
        localStorage.removeItem("mycord.session");
        localStorage.removeItem("mycord.user");
        setAuthNote(accountError(err));
        setSession(false);
      });
    return () => {
      cancel = true;
    };
  }, []);

  useEffect(() => {
    if (!session) return;
    const ping = () => {
      const saved = localStorage.getItem("mycord.session");
      if (!saved || saved === "1") return;
      void invoke("account", { body: { action: "here", session: saved } }).catch(() => { });
    };
    ping();
    const timer = window.setInterval(ping, 20000);
    return () => window.clearInterval(timer);
  }, [session]);

  useEffect(() => {
    if (!session) return;
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    let cancel = false;
    const pull = () => {
      const saved = localStorage.getItem("mycord.session");
      if (!saved || saved === "1") return;
      void invoke<Circle>("circle", { body: { session: saved, action: "list", username: "" } })
        .then((circle) => {
          if (!cancel) applyCircle(circle);
        })
        .catch(() => { });
    };
    pull();
    const timer = window.setInterval(pull, 4000);
    return () => {
      cancel = true;
      window.clearInterval(timer);
    };
  }, [session]);

  useEffect(() => {
    if (!session) return;
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    let cancel = false;
    const pull = () => {
      const saved = localStorage.getItem("mycord.session");
      if (!saved || saved === "1") return;
      void invoke<LineBook>("line", { body: { session: saved, action: "list", username: "", at: 0 } })
        .then((book) => {
          if (!cancel) setLines(Array.isArray(book.lines) ? book.lines : []);
        })
        .catch(() => { });
    };
    pull();
    const timer = window.setInterval(pull, 2000);
    return () => {
      cancel = true;
      window.clearInterval(timer);
    };
  }, [session]);

  useEffect(() => {
    if (phase !== "call" && phase !== "joining") return;
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    const peer = dialPeer.current;
    if (!peer) return;
    const beat = () => {
      if (dialPeer.current !== peer) return;
      const saved = localStorage.getItem("mycord.session");
      if (!saved || saved === "1") return;
      void invoke("line", { body: { session: saved, action: "live", username: peer, at: Date.now() } }).catch(() => { });
    };
    beat();
    const timer = window.setInterval(beat, 4000);
    return () => window.clearInterval(timer);
  }, [phase]);

  useEffect(() => {
    if (!session) return;
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    let cancel = false;
    const watch = active;
    let after = 0;
    const run = (hold: boolean) => {
      if (cancel) return;
      const saved = localStorage.getItem("mycord.session");
      if (!saved || saved === "1") return;
      const mine = (localStorage.getItem("mycord.user") || name).trim();
      void invoke<ChatSync>("chat", {
        body: { session: saved, action: "sync", username: watch ?? "", text: "", id: "", after, read: Boolean(watch), wait: hold, typing: Boolean(watch) && draftRef.current.trim().length > 0 }
      })
        .then((sync) => {
          if (cancel) return;
          setTyping(shownTyping(Array.isArray(sync.typing) ? sync.typing : []));
          applyChat(sync, watch, mine);
          const previous = after;
          after = sync.messages.reduce((latest, mail) => Math.max(latest, mail.at), after);
          if (hold && after === previous) {
            window.setTimeout(() => run(true), 300);
            return;
          }
          run(true);
        })
        .catch(() => {
          if (!cancel) window.setTimeout(() => run(true), 1500);
        });
    };
    run(false);
    return () => {
      cancel = true;
    };
  }, [session, active]);

  useEffect(() => {
    if (!session || !active) return;
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    let cancel = false;
    const ping = (on: boolean) => {
      const saved = localStorage.getItem("mycord.session");
      if (!saved || saved === "1") return;
      void invoke("live_type", { body: { username: active, on } }).catch(() => { });
      void invoke<ChatSync>("chat", {
        body: { session: saved, action: "type", username: active, text: "", id: "", after: 0, read: false, wait: false, typing: on }
      })
        .then((sync) => {
          if (!cancel && Array.isArray(sync.typing)) setTyping(shownTyping(sync.typing));
        })
        .catch(() => { });
    };
    let typingOn = draftRef.current.trim().length > 0;
    if (typingOn) ping(true);
    const timer = window.setInterval(() => {
      const on = draftRef.current.trim().length > 0;
      if (!on && !typingOn) return;
      typingOn = on;
      ping(on);
    }, 1000);
    return () => {
      cancel = true;
      window.clearInterval(timer);
      ping(false);
    };
  }, [session, active]);

  useEffect(() => {
    if (!session || !active) {
      liveSent.current = { who: "", on: false };
      return;
    }
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    const on = draft.trim().length > 0;
    if (liveSent.current.who === active && liveSent.current.on === on) return;
    liveSent.current = { who: active, on };
    void invoke("live_type", { body: { username: active, on } }).catch(() => { });
  }, [draft, active, session]);

  useEffect(() => {
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    const saved = localStorage.getItem("mycord.session");
    if (!session || !saved || saved === "1") {
      liveTypingAt.current.clear();
      void invoke("live", { body: { session: "", on: false } }).catch(() => { });
      return;
    }
    void invoke("live", { body: { session: saved, on: true } }).catch(() => { });
    return () => {
      void invoke("live", { body: { session: "", on: false } }).catch(() => { });
    };
  }, [session]);

  useEffect(() => {
    let gone = false;
    let drop = () => { };
    void listen<{ type?: string; message?: ChatNote; username?: string; on?: boolean }>("chat-live", (event) => {
      onLiveRef.current(event.payload);
    }).then((stop) => {
      if (gone) stop();
      else drop = stop;
    });
    return () => {
      gone = true;
      drop();
    };
  }, []);

  const transcriptMark = `${active ?? ""}:${phase}:${away}:${desk.threads.find((item) => item.name.toLowerCase() === (active ?? "").toLowerCase())?.notes.length ?? 0}:${typing.join(",")}`;
  const scrolledThread = useRef<string | null>(null);
  useLayoutEffect(() => {
    const node = transcriptRef.current;
    if (!node || !stickTranscript.current) return;
    // Opening a thread lands on its end; a new message in the open thread
    // glides there.
    const same = scrolledThread.current === active;
    scrolledThread.current = active;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (same && !reduce) node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
    else node.scrollTop = node.scrollHeight;
  }, [transcriptMark]);

  useEffect(() => {
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).get("preview") === "search") return;
    const typed = (friendOpen ? friendQuery : query).trim().replace(/^@/, "");
    if (typed.length < 2) {
      setFoundPeople([]);
      setFriendNote("");
      setLooking(false);
      return;
    }
    const saved = localStorage.getItem("mycord.session");
    if (!saved || saved === "1") return;
    let cancel = false;
    setLooking(true);
    const timer = window.setTimeout(() => {
      void invoke<PersonCard[]>("people", { body: { session: saved, query: typed } })
        .then((names) => {
          if (cancel) return;
          setFoundPeople(Array.isArray(names) ? names.flatMap((item) => (
            item && item.username ? [{ username: item.username, display: item.display || "", photo: item.photo || "" }] : []
          )) : []);
          setFriendNote("");
          setLooking(false);
        })
        .catch((err: unknown) => {
          if (cancel) return;
          setFoundPeople([]);
          setFriendNote(accountError(err));
          setLooking(false);
        });
    }, 180);
    return () => {
      cancel = true;
      window.clearTimeout(timer);
    };
  }, [friendOpen, friendQuery, query]);

  function logOut() {
    const saved = localStorage.getItem("mycord.session");
    localStorage.removeItem("mycord.session");
    localStorage.removeItem("mycord.user");
    localStorage.removeItem("mycord.display");
    setDisplayName("");
    setPortrait("");
    setFaces({});
    setAuthNote("");
    setPrefsOpen(false);
    setAsks([]);
    setSession(false);
    if (phase === "call" || phase === "joining") void invoke("leave").catch(() => { });
    if (saved && saved !== "1") void invoke("account", { body: { action: "logout", session: saved } }).catch(() => { });
  }

  function applyCircle(circle: Circle) {
    const mine = (localStorage.getItem("mycord.user") || name).trim();
    const friends = (circle.friends ?? []).map(readCard).filter((card) => card.username);
    const incoming = (circle.incoming ?? []).map(readCard).filter((card) => card.username);
    const outgoing = (circle.outgoing ?? []).map(readCard).filter((card) => card.username);
    const nextFaces: Record<string, string> = {};
    for (const card of [...friends, ...incoming, ...outgoing]) {
      if (card.photo) nextFaces[card.username.toLowerCase()] = card.photo;
    }
    setFaces(nextFaces);
    setAsks([
      ...incoming.map((card) => ({ name: card.username, direction: "in" as const, display: card.display || "" })),
      ...outgoing.map((card) => ({ name: card.username, direction: "out" as const, display: card.display || "" }))
    ]);
    commit((current) => {
      const wanted = new Map(friends.map((card) => [card.username.toLowerCase(), card]));
      const kept = current.friends.filter((friend) => wanted.has(friend.name.toLowerCase()));
      const have = new Set(kept.map((friend) => friend.name.toLowerCase()));
      const fresh = [...wanted.entries()].filter(([key]) => !have.has(key)).map(([, card]) => ({
        name: card.username,
        display: card.display || "",
        room: pairRoom(mine, card.username),
        at: Date.now(),
        added: true
      }));
      return {
        ...current,
        friends: [...fresh, ...kept.map((friend) => {
          const card = wanted.get(friend.name.toLowerCase());
          const person = card?.username || friend.name;
          return { ...friend, name: person, display: card?.display || "", added: true, room: friend.room || pairRoom(mine, person) };
        })].slice(0, 40)
      };
    });
  }

  function postCircle(action: string, username: string) {
    const saved = localStorage.getItem("mycord.session");
    if (!saved || saved === "1") return Promise.reject(new Error("Sign in again."));
    return invoke<Circle>("circle", { body: { session: saved, action, username } }).then((circle) => {
      applyCircle(circle);
      setFriendNote("");
      return circle;
    });
  }

  function sendFriendRequest(foundName: string) {
    const nextName = foundName.replace(/^@/, "").trim();
    if (!nextName) return;
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) {
      setAsks((current) => (
        current.some((ask) => ask.name.toLowerCase() === nextName.toLowerCase())
          ? current
          : [{ name: nextName, direction: "out" }, ...current]
      ));
      setFriendQuery("");
      setQuery("");
      setFriendOpen(false);
      setPendingOpen(true);
      return;
    }
    void postCircle("ask", nextName)
      .then(() => {
        setFriendQuery("");
        setQuery("");
        setFriendOpen(false);
        setPendingOpen(true);
      })
      .catch((err: unknown) => setFriendNote(accountError(err)));
  }

  function acceptAsk(askName: string) {
    const nextName = askName.trim();
    if (!nextName) return;
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) {
      const mine = (localStorage.getItem("mycord.user") || name).trim();
      const target = pairRoom(mine, nextName);
      commit((current) => ({
        ...current,
        friends: [{ name: nextName, room: target, at: Date.now(), added: true }, ...current.friends.filter((friend) => friend.name.toLowerCase() !== nextName.toLowerCase())].slice(0, 40)
      }));
      setAsks((current) => current.filter((ask) => !(ask.direction === "in" && ask.name.toLowerCase() === nextName.toLowerCase())));
      return;
    }
    void postCircle("accept", nextName).catch((err: unknown) => setFriendNote(accountError(err)));
  }

  function dismissAsk(askName: string, direction: Ask["direction"]) {
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) {
      setAsks((current) => current.filter((ask) => !(ask.direction === direction && ask.name.toLowerCase() === askName.toLowerCase())));
      return;
    }
    void postCircle(direction === "in" ? "reject" : "cancel", askName).catch((err: unknown) => setFriendNote(accountError(err)));
  }

  // Escape closes the top layer only: the settings dialog, then a menu or
  // popover, then full screen, and only then the open chat.
  escapeRef.current = () => {
    if (prefsOpen) {
      setPrefsOpen(false);
      return;
    }
    if (menu || devicePane) {
      setMenu(null);
      setDevicePane(null);
      return;
    }
    if (friendOpen || pendingOpen) {
      setFriendOpen(false);
      setPendingOpen(false);
      return;
    }
    if (fullscreen) {
      setFullscreen(false);
      void invoke("set_fullscreen", { body: { on: false } }).catch(() => { });
      return;
    }
    if (phase !== "call" || away) closeChat();
  };

  function closeChat() {
    setActive(null);
    setChatNote("");
    setPrefsOpen(false);
    setFriendOpen(false);
    setPendingOpen(false);
    setMenu(null);
    setDevicePane(null);
  }
  closeChatRef.current = closeChat;
  draftRef.current = draft;
  onLiveRef.current = (frame) => {
    if (frame.type === "message" && frame.message?.id) takeLive(frame.message);
    if (frame.type === "typing" && frame.username) takeTyping(frame.username, frame.on === true);
  };

  function focusThread(who: string) {
    setActive(who);
    setChatNote("");
    stickTranscript.current = true;
    setInbox((current) => current.map((row) => (row.name.toLowerCase() === who.toLowerCase() ? { ...row, unread: 0 } : row)));
  }

  function openFriend(friend: { name: string; room: string }) {
    focusThread(friend.name);
    commit((current) => {
      if (current.threads.some((item) => item.name.toLowerCase() === friend.name.toLowerCase())) return current;
      return { ...current, threads: [{ name: friend.name, room: friend.room, notes: [] }, ...current.threads] };
    });
  }

  function applyChat(sync: ChatSync, watch: string | null, mine: string) {
    setInbox(sync.inbox.map((row) => (
      watch && row.name.toLowerCase() === watch.toLowerCase() ? { ...row, unread: 0 } : row
    )));
    if (!sync.messages.length && !sync.full) return;
    commit((current) => {
      const buckets = new Map<string, { name: string; notes: Mail[] }>();
      for (const mail of sync.messages) {
        const peer = mail.author.toLowerCase() === mine.toLowerCase() ? mail.to : mail.author;
        const key = peer.toLowerCase();
        const bucket = buckets.get(key) ?? { name: peer, notes: [] };
        bucket.notes.push({ id: mail.id, author: mail.author, text: mail.text, at: mail.at });
        buckets.set(key, bucket);
      }
      let threads = current.threads;
      if (sync.full && watch) {
        const key = watch.toLowerCase();
        const bucket = buckets.get(key);
        buckets.delete(key);
        threads = placeThread(threads, bucket?.name || watch, bucket?.notes ?? [], true, mine);
      }
      for (const bucket of buckets.values()) threads = placeThread(threads, bucket.name, bucket.notes, false, mine);
      return { ...current, threads };
    });
  }

  function placeThread(threads: Desk["threads"], peer: string, incoming: Mail[], replace: boolean, mine: string) {
    const key = peer.toLowerCase();
    const index = threads.findIndex((item) => item.name.toLowerCase() === key);
    const existing = index >= 0 ? threads[index] : null;
    const notes = blendNotes(existing?.notes ?? [], incoming, replace);
    const next = { name: existing?.name || peer, room: existing?.room || pairRoom(mine, peer), notes };
    if (index < 0) return [next, ...threads].slice(0, 40);
    return threads.map((item, at) => (at === index ? next : item));
  }

  function shownTyping(server: string[]) {
    const now = Date.now();
    const names = new Map<string, string>();
    for (const person of server) names.set(person.toLowerCase(), person);
    for (const [person, at] of liveTypingAt.current) {
      if (now - at > 3000) liveTypingAt.current.delete(person);
      else if (!names.has(person)) names.set(person, person);
    }
    return [...names.values()];
  }

  function takeTyping(username: string, on: boolean) {
    const key = username.toLowerCase();
    if (on) liveTypingAt.current.set(key, Date.now());
    else liveTypingAt.current.delete(key);
    setTyping((current) => shownTyping(on ? [...current, username] : current.filter((person) => person.toLowerCase() !== key)));
  }

  function takeLive(mail: ChatNote) {
    const mine = (localStorage.getItem("mycord.user") || name).trim();
    const mineKey = mine.toLowerCase();
    const peer = mail.author.toLowerCase() === mineKey ? mail.to : mail.author;
    const peerKey = peer.toLowerCase();
    let added = false;
    commit((current) => {
      const thread = current.threads.find((item) => item.name.toLowerCase() === peerKey);
      added = !thread?.notes.some((item) => item.id === mail.id);
      return {
        ...current,
        threads: placeThread(current.threads, peer, [{ id: mail.id, author: mail.author, text: mail.text, at: mail.at }], false, mine),
      };
    });
    if (!added) return;
    const fromMe = mail.author.toLowerCase() === mineKey;
    const open = (activeRef.current || "").toLowerCase() === peerKey;
    setInbox((current) => {
      const previous = current.find((row) => row.name.toLowerCase() === peerKey);
      const rest = current.filter((row) => row.name.toLowerCase() !== peerKey);
      const unread = open || fromMe ? 0 : (previous?.unread ?? 0) + 1;
      return [{ name: peer, text: mail.text, at: mail.at, unread, from: mail.author }, ...rest];
    });
  }

  function sendNote(who: string, roomName: string) {
    const text = draft.trim();
    if (!text || text.length > 2000) return;
    const mine = name.trim() || "You";
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const mail = { id, author: mine, text, at: Date.now() };
    commit((current) => {
      const existing = current.threads.find((thread) => thread.name.toLowerCase() === who.toLowerCase());
      const threads = existing
        ? current.threads.map((thread) => (thread.name.toLowerCase() === who.toLowerCase() ? { ...thread, room: roomName || thread.room, notes: [...thread.notes, mail] } : thread))
        : [{ name: who, room: roomName, notes: [mail] }, ...current.threads];
      return { ...current, threads };
    });
    draftRef.current = "";
    setDraft("");
    setChatNote("");
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) return;
    const saved = localStorage.getItem("mycord.session");
    if (!saved || saved === "1") {
      setChatNote("Sign in again.");
      return;
    }
    void invoke<ChatSync>("chat", {
      body: { session: saved, action: "send", username: who, text, id, after: 0, read: true, wait: false }
    })
      .then((sync) => {
        applyChat(sync, who, mine);
        if (Array.isArray(sync.typing)) setTyping(shownTyping(sync.typing));
        const savedNote = sync.messages.find((mail) => mail.id === id);
        void invoke("live_note", { body: { username: who, id, text, at: savedNote?.at || mail.at } }).catch(() => { });
      })
      .catch((err: unknown) => {
        commit((current) => ({
          ...current,
          threads: current.threads.map((thread) => (
            thread.name.toLowerCase() === who.toLowerCase()
              ? { ...thread, notes: thread.notes.filter((item) => item.id !== id) }
              : thread
          ))
        }));
        setDraft((current) => (current.trim() ? current : text));
        setChatNote(accountError(err));
      });
  }

  function tune(next: Partial<{ resolution: number; fps: number; bitrate: number }>) {
    const resolutionNext = next.resolution ?? resolution;
    const fpsNext = next.fps ?? fps;
    const bitrateNext = next.bitrate ?? bitrate;
    if (next.resolution !== undefined) setResolution(resolutionNext);
    if (next.fps !== undefined) setFps(fpsNext);
    if (next.bitrate !== undefined) setBitrate(bitrateNext);
    persist({ resolution: resolutionNext, fps: fpsNext, bitrateKbps: bitrateNext });
    const size = RESOLUTIONS[resolutionNext] ?? RESOLUTIONS[1];
    void invoke("tune", { body: { width: size.width, height: size.height, fps: fpsNext, bitrateKbps: bitrateNext } }).catch(() => { });
  }

  function changeVoice(next: number) {
    setDeaf(false);
    setVoice(next);
    persist({ voice: next });
  }

  function changeScreen(next: number) {
    setDeaf(false);
    setScreen(next);
    persist({ screen: next });
  }

  function toggleDeaf() {
    primeAudio();
    if (deaf) {
      changeVoice(heard.current.voice || 100);
      changeScreen(heard.current.screen || 100);
      setDeaf(false);
      return;
    }
    heard.current = { voice, screen };
    setVoice(0);
    setScreen(0);
    persist({ voice: 0, screen: 0 });
    setDeaf(true);
  }

  const prefs = usePresence(prefsOpen, 180);
  const online = new Set(people.filter((person) => !person.local).map((person) => person.name));
  const inCall = phase === "call";
  const showCall = inCall && !away;
  const rail = (
    <Rail
      prefsOpen={prefsOpen}
      place={showCall ? "call" : "chat"}
      inCall={inCall}
      onHome={() => {
        if (inCall) setAway(true);
        closeChat();
      }}
      onChat={() => {
        if (inCall) setAway(true);
      }}
      onCall={() => {
        setPrefsOpen(false);
        setAway(false);
      }}
      onPrefs={() => {
        setPrefsOpen((open) => !open);
      }}
    />
  );

  const settingsLayer = prefs.mounted ? (
    <SettingsModal
      state={prefs.state}
      name={name}
      displayName={displayName}
      portrait={portrait}
      setPortrait={setPortrait}
      theme={theme}
      onTheme={(next) => { setTheme(next); persist({ dark: next === "dark" }); }}
      onLogOut={logOut}
      onSaved={(account) => rememberAccount(account)}
      onClose={() => setPrefsOpen(false)}
    />
  ) : null;

  if (showCall) {
    return (
      <CallView
        people={people}
        name={name}
        portrait={portrait}
        faces={faces}
        status={status}
        notice={notice}
        sharing={sharing}
        watching={watching}
        muted={muted}
        setMuted={setMuted}
        deaf={deaf}
        toggleDeaf={toggleDeaf}
        busy={busy}
        fullscreen={fullscreen}
        setFullscreen={setFullscreen}
        chrome={chrome}
        menu={menu}
        setMenu={setMenu}
        devicePane={devicePane}
        setDevicePane={setDevicePane}
        popAt={popAt}
        setPopAt={setPopAt}
        paneShift={paneShift}
        slots={slots}
        setSlots={setSlots}
        tileAt={tileAt}
        setTileAt={setTileAt}
        tileCorner={tileCorner}
        setTileCorner={setTileCorner}
        tileDragging={tileDragging}
        setTileDragging={setTileDragging}
        tileDrag={tileDrag}
        panelRef={panelRef}
        micMenuRef={micMenuRef}
        resolution={resolution}
        fps={fps}
        bitrate={bitrate}
        tune={tune}
        voice={voice}
        screen={screen}
        changeVoice={changeVoice}
        changeScreen={changeScreen}
        inputs={inputs}
        outputs={outputs}
        inputId={inputId}
        outputId={outputId}
        pickInput={pickInput}
        pickOutput={pickOutput}
        noise={noise}
        pickNoise={pickNoise}
        picker={picker}
        showScreens={showScreens}
        useScreen={useScreen}
        shareScreen={shareScreen}
        run={run}
        rail={rail}
        settingsLayer={settingsLayer}
      />
    );
  }

  if (!session) {
    return <AuthScreen authNote={authNote} setAuthNote={setAuthNote} onSignedIn={signedIn} />;
  }

  return (
    <HomeView
      name={name}
      displayName={displayName}
      portrait={portrait}
      faces={faces}
      desk={desk}
      inbox={inbox}
      active={active}
      online={online}
      typing={typing}
      lines={lines}
      query={query}
      setQuery={setQuery}
      draft={draft}
      setDraft={setDraft}
      chatNote={chatNote}
      asks={asks}
      foundPeople={foundPeople}
      looking={looking}
      friendNote={friendNote}
      friendOpen={friendOpen}
      setFriendOpen={setFriendOpen}
      pendingOpen={pendingOpen}
      setPendingOpen={setPendingOpen}
      friendQuery={friendQuery}
      setFriendQuery={setFriendQuery}
      transcriptRef={transcriptRef}
      stickTranscript={stickTranscript}
      focusThread={focusThread}
      openFriend={openFriend}
      callFriend={callFriend}
      sendNote={sendNote}
      sendFriendRequest={sendFriendRequest}
      acceptAsk={acceptAsk}
      dismissAsk={dismissAsk}
      rail={rail}
      settingsLayer={settingsLayer}
      inCall={inCall}
      onReturnToCall={() => setAway(false)}
    />
  );
}
