// The advent calendar: a theme feature, on while the live theme (baseThemeId, the
// one everyone gets, not a visitor's preview) has `advent` words. One door for every
// office day (Monday to Friday) from 1 to 24 December of the season; weekends have
// no door at all.
//
// The rule, as agreed for the office:
//   - door N belongs to N December and opens that day; its number is the date, so
//     the numbers skip the weekends
//   - every win opens exactly one door: the oldest one that has opened and is
//     still shut, so the doors of a day nobody played roll over to the next wins
//   - once every door that has opened is taken, a win gets the usual prize only
//
// Which doors are open is not stored on its own: a win records its door
// (LeaderboardWin.advent), and the leaderboard is already durable (mirrored to
// GitHub). This module keeps an index of it in memory, seeded from the local
// leaderboard file on first use and topped up by game.ts as wins come in.

import fs from 'node:fs';
import path from 'node:path';
import { EVENTS, getTheme, windowOf, type EventTheme, type Theme } from '../themes/index.js';
import { baseThemeId, officeDate } from '../themes/resolve.js';
import { getSettings } from './settings.js';
import type { LeaderboardWin } from './types.js';

import { DOORS, type AdventTeaser } from './adventDoors.js';

export { DOORS };
export type { AdventTeaser };
const LB_FILE = path.resolve('data', 'leaderboard.json');

/** Today, as the doors see it. In dev only, ADVENT_TODAY=YYYY-MM-DD pretends. */
export function adventToday(): string {
  const fake = import.meta.env.DEV ? process.env.ADVENT_TODAY?.trim() : '';
  return fake && /^\d{4}-\d{2}-\d{2}$/.test(fake) ? fake : officeDate();
}

/** The live theme, when it runs a calendar. */
export function adventTheme(): Theme | null {
  const t = getTheme(baseThemeId());
  return t.advent ? t : null;
}

/** The event that owns the calendar, live or not (the /advent page, the dashboard). */
export function adventEvent(): EventTheme | null {
  return EVENTS.find((e) => e.advent) ?? null;
}

/** The December the calendar counts: the year the event's dates start in. */
export function seasonYear(): number {
  const e = adventEvent();
  const w = e ? windowOf(e, getSettings().events[e.id]) : null;
  return Number((w?.from ?? adventToday()).slice(0, 4));
}

/** "Tue 1 Dec": how the calendar writes a day. */
export const dayLabel = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

export interface DoorDay {
  door: number;
  /** The door's own date, and the day it opens. */
  date: string;
}

/** The office days of 1 to 24 December: Monday to Friday, weekends skipped. */
export function schedule(year = seasonYear()): DoorDay[] {
  const days: DoorDay[] = [];
  for (let door = 1; door <= DOORS; door++) {
    const date = `${year}-12-${String(door).padStart(2, '0')}`;
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay(); // 0 Sunday, 6 Saturday
    if (weekday !== 0 && weekday !== 6) days.push({ door, date });
  }
  return days;
}

// ── Which doors are open ─────────────────────────────────────────────────────
export interface OpenedDoor { door: number; name: string; game_code: string; timestamp: number; title: string }

const opened = new Map<string, OpenedDoor>();
const key = (year: number, door: number) => `${year}:${door}`;
let seeded = false;

/** Index the doors these wins opened. Called with the leaderboard as it loads.
 *
 *  Before the calendar was office days only, a win could open a Saturday's or
 *  Sunday's door. Those doors no longer exist, so such a win is re-homed to the
 *  oldest office-day door that was open on its day and still shut (what it would
 *  have opened under today's rule). It is the same win each time it is seen, so
 *  it is only re-homed once. */
export function noteWins(wins: LeaderboardWin[]): void {
  for (const w of [...wins].sort((a, b) => a.timestamp - b.timestamp)) {
    if (!w.advent) continue;
    const { year } = w.advent;
    let door = w.advent.door;
    const days = schedule(year);
    if (!days.some((d) => d.door === door)) {
      const already = [...opened.entries()].some(
        ([k, o]) => k.startsWith(`${year}:`) && o.game_code === w.game_code && o.timestamp === w.timestamp && o.name === w.name,
      );
      if (already) continue;
      const day = new Date(w.timestamp * 1000).toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' });
      const free = days.find((d) => d.date <= day && !opened.has(key(year, d.door)));
      if (!free) continue;
      door = free.door;
    }
    opened.set(key(year, door), {
      door, name: w.name, game_code: w.game_code, timestamp: w.timestamp,
      title: door === w.advent.door ? (w.advent.title ?? '') : '',
    });
  }
}

function seed(): void {
  if (seeded) return;
  seeded = true;
  try { noteWins(JSON.parse(fs.readFileSync(LB_FILE, 'utf8'))?.wins ?? []); } catch { /* no leaderboard yet */ }
}

export function openedDoors(year = seasonYear()): OpenedDoor[] {
  seed();
  const doors = new Set(schedule(year).map((d) => d.door));
  return [...opened.entries()]
    .filter(([k, v]) => k.startsWith(`${year}:`) && doors.has(v.door))
    .map(([, v]) => v)
    .sort((a, b) => a.door - b.door);
}

/** Doors that can be opened and are still shut, oldest first. */
export function waitingDoors(year = seasonYear(), today = adventToday()): number[] {
  seed();
  return schedule(year)
    .filter((d) => d.date <= today && !opened.has(key(year, d.door)))
    .map((d) => d.door);
}

export interface AdventClaim { year: number; door: number; title: string }

/** At a reveal with a winner: take the next door, if the live theme runs a calendar
 *  and a door is waiting. It counts as taken at once, so two rounds finishing at the
 *  same moment can't both get it; the win record carrying it is what makes it last. */
export function claimDoor(winner: string, gameCode: string): AdventClaim | null {
  if (!adventTheme()) return null;
  const year = seasonYear();
  const door = waitingDoors(year)[0];
  if (!door) return null;
  const title = getSettings().advent.prizes[String(door)]?.title.trim() ?? '';
  opened.set(key(year, door), { door, name: winner, game_code: gameCode, timestamp: Math.floor(Date.now() / 1000), title });
  return { year, door, title };
}

/** What the lobby shows: the door this round will open, and how many are waiting. */
export function nextDoor(): { door: number; waiting: number } | null {
  if (!adventTheme()) return null;
  const waiting = waitingDoors();
  return waiting.length ? { door: waiting[0], waiting: waiting.length } : null;
}

/** Before the first door opens, inside the teaser dates set in /admin (and while
 *  the calendar's event is switched on): what the game says to tease it. Nothing
 *  opens and no door is claimed; the lobby and the reveal only point at it. */
export function adventTeaser(today = adventToday()): AdventTeaser | null {
  const event = adventEvent();
  if (!event) return null;
  const s = getSettings();
  if (s.events[event.id]?.enabled === false) return null;
  const { teaseFrom, teaseTo } = s.advent;
  if (!teaseFrom || today < teaseFrom || today > teaseTo) return null;
  const first = schedule()[0];
  if (today >= first.date) return null;
  const days = Math.round((Date.parse(`${first.date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
  const w = getTheme(event.id).advent!;
  const date = dayLabel(first.date);
  return {
    door: first.door,
    today,
    days,
    lobby: w.teaserLobby.replace('{date}', date),
    lead: w.teaserLead,
    line: days === 1 ? w.teaserTomorrow : w.teaserIn.replace('{n}', String(days)),
    sign: w.teaserSign.replace('{date}', date),
  };
}

/** Everything the dashboard and the /advent page need, in one go. */
export function adventView() {
  const year = seasonYear();
  const today = adventToday();
  return {
    year,
    today,
    live: !!adventTheme(),
    schedule: schedule(year),
    total: schedule(year).length,
    opened: openedDoors(year),
    waiting: waitingDoors(year, today),
  };
}
export type AdventView = ReturnType<typeof adventView>;
