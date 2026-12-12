// Formatting and small helpers with no React state.

import { invoke } from "@tauri-apps/api/core";
import type { Mail } from "./desk";
import type { PersonCard } from "./model";

export function openEmojiPanel() {
  const field = document.getElementById("composer-field");
  if (field instanceof HTMLInputElement) field.focus();
  window.setTimeout(() => {
    void invoke("emoji_panel").catch(() => {});
  }, 40);
}

export function blendNotes(existing: Mail[], incoming: Mail[], replace: boolean) {
  if (!replace) {
    const map = new Map(existing.map((mail) => [mail.id, mail]));
    for (const mail of incoming) map.set(mail.id, mail);
    return [...map.values()].sort((a, b) => a.at - b.at).slice(-200);
  }
  const ids = new Set(incoming.map((mail) => mail.id));
  const pending = existing.filter((mail) => !ids.has(mail.id) && Date.now() - mail.at < 20000);
  return [...incoming, ...pending].sort((a, b) => a.at - b.at).slice(-200);
}

export function pairRoom(mine: string, theirs: string) {
  const names = [mine, theirs]
    .map((item) => item.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, ""))
    .filter(Boolean)
    .sort();
  return names.length ? `yatai-${names.join("-")}`.slice(0, 64) : "";
}

export function accountError(err: unknown) {
  if (typeof err === "string" && err.trim()) return err;
      return "Could not reach the account service.";
}

export function handleOf(name: string) {
  return `@${name.toLowerCase().replace(/[^a-z0-9]+/g, "")}`;
}

export function readCard(person: PersonCard | string): PersonCard {
  if (typeof person === "string") return { username: person };
  if (!person || typeof person.username !== "string") return { username: "" };
  return person;
}

export function fitPortrait(file: File, onReady: (photo: string) => void) {
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result !== "string") return;
    const image = new Image();
    image.onload = () => {
      const size = 128;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx || !image.width || !image.height) return;
      const scale = Math.max(size / image.width, size / image.height);
      const width = image.width * scale;
      const height = image.height * scale;
      ctx.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
      onReady(canvas.toDataURL("image/jpeg", 0.72));
    };
    image.src = reader.result;
  };
  reader.readAsDataURL(file);
}

export function clock(at: number) {
  return new Date(at).toLocaleTimeString([], {hour: "numeric", minute: "2-digit" }).replace(" AM", " am").replace(" PM", " pm");
}

export function dayTitle(at: number) {
  const date = new Date(at);
      const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
      return `${months[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

export function noteDays(notes: Mail[]) {
  const groups: {day: string; notes: Mail[] }[] = [];
      for (const mail of notes) {
    const day = dayTitle(mail.at);
      const last = groups[groups.length - 1];
      if (last && last.day === day) last.notes.push(mail);
      else groups.push({day, notes: [mail] });
  }
      return groups;
}
