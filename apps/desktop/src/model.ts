// Shapes shared by the window and its views.

export type Note =
  | { kind: "status"; text: string }
  | { kind: "joined" }
  | { kind: "left" }
  | { kind: "sharing"; on: boolean }
  | { kind: "watching"; on: boolean }
  | { kind: "people"; people: Person[] };

export type Person = { name: string; local: boolean; speaking: boolean; muted?: boolean };

export type Menu = "share" | "audio" | "hear" | "devices" | "stream" | "resolution" | "fps" | "bitrate" | "screens" | null;
export type StageView = "screen" | "remote" | "self";
export type TileCorner = "tl" | "tr" | "bl" | "br";
export const RESOLUTIONS = [
  { width: 1280, height: 720, label: "1280 × 720" },
  { width: 1920, height: 1080, label: "1920 × 1080" },
  { width: 2560, height: 1440, label: "2560 × 1440" }
];

export const BITRATES = [8000, 12000, 20000, 40000, 80000, 100000];

export type Ask = { name: string; direction: "in" | "out"; display?: string };
export type PersonCard = { username: string; display?: string; photo?: string };
export type Circle = { friends: PersonCard[]; incoming: PersonCard[]; outgoing: PersonCard[] };
export type ChatNote = { id: string; author: string; to: string; text: string; at: number };
export type ChatRow = { name: string; text: string; at: number; unread: number; from: string };
export type ChatSync = { messages: ChatNote[]; inbox: ChatRow[]; full: boolean; typing?: string[] };
export type Line = { name: string; room: string };
export type LineBook = { lines: Line[] };
export type ScreenChoice = { id: number; label: string; width: number; height: number };

export type Profile = {
  name: string;
  room: string;
  invite: string;
  resolution: number;
  fps: number;
  bitrateKbps: number;
  dark: boolean;
  voice: number;
  screen: number;
  input: string;
  output: string;
  noise: boolean;
};

export type Gear = { id: string; name: string };

/** What the account service returns for a signed-in account. */
export type Account = { username: string; session: string; display?: string; photo?: string };
