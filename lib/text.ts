import type { Clip } from "./types";

const WORDS_PER_MIN = 150;
const MIN_READ_SEC = 5;

/** Roughly how long a host takes to read this aloud. Keep in step with readSeconds_ in Code.gs. */
export function readSeconds(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(MIN_READ_SEC, Math.round((words / WORDS_PER_MIN) * 60));
}

/** One line of at most `max` characters, cut at a word where possible. */
export function excerpt(text: string, max = 120): string {
  const line = text.trim().replace(/\s+/g, " ");
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function isEmail(s: string): boolean {
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(s.trim());
}

/** What an item is about, on one line: its summary, or the start of a written question. */
export function headline(clip: Pick<Clip, "summary" | "text">): string {
  return clip.summary || (clip.text ? excerpt(clip.text) : "");
}
