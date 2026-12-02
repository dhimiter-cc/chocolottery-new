import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { withLock } from './lock.js';
import { remoteEnabled, remoteTarget, pullRemoteWins, pushRemoteWins } from './leaderboardRemote.js';
import { UNWRAP_STEPS } from './bars.js';
import { doorFor, pickTrick } from './trickOrTreat.js';
import { adventTeaser, claimDoor, noteWins, nextDoor } from './advent.js';
import { getSettings } from './settings.js';
import type {
  Game, GameStyle, GameStateResponse, Player, CupboardItem, LeaderboardWin, PrizeSnack, AuditEntry, Suggestion,
  PublicPlayer, PublicSpectator, PublicSuggestion, PublicChatMessage
} from './types.js';

// ── Paths ────────────────────────────────────────────────────────────────────
const DATA_DIR  = path.resolve('data');
const GAMES_DIR = path.join(DATA_DIR, 'games');
const LB_FILE   = path.join(DATA_DIR, 'leaderboard.json');
const CB_FILE   = path.join(DATA_DIR, 'cupboard.json');

if (!fs.existsSync(GAMES_DIR)) fs.mkdirSync(GAMES_DIR, { recursive: true });
if (!fs.existsSync(LB_FILE))   fs.writeFileSync(LB_FILE, JSON.stringify({ wins: [] }));
if (!fs.existsSync(CB_FILE))   fs.writeFileSync(CB_FILE, JSON.stringify({ items: [] }));

// ── Constants ────────────────────────────────────────────────────────────────
export const ONLINE_THRESHOLD = 30;
export const GAME_TTL         = 86400;

// ── In-memory caches ───────────────────────────────────────────────────────
// Games and the (global) cupboard are mirrored in memory so the polling hot
// path (/api/state every 1s) never touches disk. All writes go through the
// per-file mutex in withLock, so the cache stays consistent with disk.
//
// Reads hand out a structuredClone so callers can mutate freely without
// corrupting the cached copy or being observed mid-mutation by the lockless
// GET reader; saveGame swaps in a fresh clone atomically.
const gameCache = new Map<string, Game>();

function cacheKey(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

// ── Game CRUD ────────────────────────────────────────────────────────────────
export function gamePath(code: string): string {
  return path.join(GAMES_DIR, cacheKey(code) + '.json');
}

export async function loadGame(code: string): Promise<Game | null> {
  const key = cacheKey(code);
  let game = gameCache.get(key);
  if (!game) {
    try {
      game = JSON.parse(await fsp.readFile(gamePath(code), 'utf8')) as Game;
      gameCache.set(key, game);
    } catch {
      return null;
    }
  }
  return structuredClone(game);
}

export async function saveGame(game: Game): Promise<void> {
  gameCache.set(cacheKey(game.code), structuredClone(game));
  await fsp.writeFile(gamePath(game.code), JSON.stringify(game));
}

export async function withGame<T>(
  code: string,
  fn: (game: Game) => { game?: Game; result: T; noWrite?: boolean }
): Promise<T | null> {
  return withLock(gamePath(code), async () => {
    const game = await loadGame(code);
    if (!game) return null;
    const { game: updated, result, noWrite } = fn(game);
    if (!noWrite && updated) await saveGame(updated);
    return result;
  });
}

// ── Generators ───────────────────────────────────────────────────────────────
export function generateToken(): string {
  return randomBytes(16).toString('hex');
}

export function generateId(): string {
  return randomBytes(6).toString('hex');
}

export function generateGameCode(): string | null {
  const prefixes = ['CHOC', 'COCO', 'BEAN', 'WRAP'];
  for (let i = 0; i < 50; i++) {
    const prefix = prefixes[randomInt(prefixes.length)];
    const num    = String(randomInt(10000)).padStart(4, '0');
    const code   = `${prefix}-${num}`;
    if (!gameCache.has(cacheKey(code)) && !fs.existsSync(gamePath(code))) return code;
  }
  return null;
}

/** `winners` golden straws (the `100`s), but always at least one loser. */
export function generateStraws(n: number, winners = 1): number[] {
  const deck = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  const straws = Array.from({ length: n }, () => randomInt(15, 71));
  for (const pos of deck.slice(0, Math.max(1, Math.min(winners, n - 1)))) straws[pos] = 100;
  return straws;
}

/** The sealed-draw fingerprint. Published at Start, checkable after the
 *  reveal by anyone holding the straws and the salt:
 *    echo -n '[100,41,43,22,34]:<salt>' | sha256sum */
export function drawCommit(straws: number[], salt: string): string {
  return createHash('sha256').update(JSON.stringify(straws) + ':' + salt).digest('hex');
}

// ── Helpers ──────────────────────────────────────────────────────────────────
/** Games saved before bar mode existed have no `style` — they were straws. */
export function gameStyle(game: Game): GameStyle {
  return game.style ?? 'straws';
}

export function hostPlays(game: Game): boolean {
  return game.host_plays ?? true;
}

/** The players in the draw: everyone, minus the host when the host only
 *  oversees and minus spectators. Anything that counts the draw — the two
 *  needed to start, straws dealt, who's still unpicked, the win record — goes
 *  through this. */
export function drawEntries(game: Game): [string, Player][] {
  const skip = hostPlays(game) ? null : game.creator_token;
  return Object.entries(game.players).filter(([t, p]) => t !== skip && !p.spectator);
}

/** Watching only. The host can't be one: they run the round. */
export function isSpectator(game: Game, token: string | null): boolean {
  return !!(token && token !== game.creator_token && game.players[token]?.spectator);
}

export function isOnline(player: { last_seen: number }, now = Math.floor(Date.now() / 1000)): boolean {
  return (now - player.last_seen) <= ONLINE_THRESHOLD;
}

export function pickPrizeSnack(game: Game): PrizeSnack | null {
  if (!game.suggestions?.length) return null;
  let maxVotes = 0;
  for (const s of game.suggestions) {
    const v = s.votes?.length ?? 0;
    if (v > maxVotes) maxVotes = v;
  }
  const candidates = game.suggestions.filter(s => (s.votes?.length ?? 0) === maxVotes);
  if (!candidates.length) return null;
  const pick = candidates[randomInt(candidates.length)];
  return {
    text:        pick.text ?? '',
    author_name: pick.author_name ?? '',
    votes:       pick.votes?.length ?? 0,
    random:      maxVotes === 0,
  };
}

// ── Lobby → picking ─────────────────────────────────────────────────────────
// Deal the straws and flip to `picking`. Requires 2+ players currently online
// (so the host can't start a round nobody's actually in), but the draw itself
// includes every player in the lobby, online or not — a connection blip at the
// exact moment Start is clicked shouldn't silently cut someone from a round
// they already joined. "Players" here means the draw (drawEntries): a host who
// only oversees neither counts towards the two nor gets a straw.
//
// Shared by the host's manual start and the lobby timer's auto-start.
export function beginPicking(game: Game): boolean {
  const now = Math.floor(Date.now() / 1000);
  const draw = drawEntries(game);
  const onlineCount = draw.filter(([, p]) => isOnline(p, now)).length;
  if (onlineCount < 2) return false;

  for (const t of Object.keys(game.players)) {
    game.players[t].straw_index = null;
    game.players[t].unwrap = 0;
    game.players[t].picked_at = null;
    game.players[t].opened_at = null;
  }
  game.straws = generateStraws(draw.length, game.two_winners ? 2 : 1);
  game.draw_salt = randomBytes(16).toString('hex');
  game.draw_commit = drawCommit(game.straws, game.draw_salt);
  game.drawn_at = Date.now();
  game.state = 'picking';
  game.winner_token = null;
  game.winner_tokens = [];
  game.lobby_deadline = null;
  game.picking_deadline = null;
  return true;
}

// ── Picking resolution ─────────────────────────────────────────────────────────
// Give every still-unpicked player a random one of the remaining straws. Used
// by the host's manual "resolve now" escape hatch — picking has no auto-timer,
// so this is the only way a round with a truly AFK player ever finishes.
export function assignRemainingStraws(game: Game): void {
  if (!Array.isArray(game.straws)) return;
  const draw = drawEntries(game).map(([, p]) => p);
  const taken = new Set(draw.map(p => p.straw_index).filter(i => i !== null));
  const free: number[] = [];
  for (let i = 0; i < game.straws.length; i++) if (!taken.has(i)) free.push(i);
  for (let i = free.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [free[i], free[j]] = [free[j], free[i]];
  }
  const now = Date.now();
  for (const p of draw) {
    if (p.straw_index === null && free.length) {
      p.straw_index = free.pop()!;
      p.picked_at = now;
    }
  }
}

// Resolve a fully-picked game: find the 100-straw holder(s), flip to `reveal`,
// choose the prize snack, and return one leaderboard record per winner for the
// caller to append (outside the game lock). Shared by pick.ts and resolve.ts.
// With two winners there are two records, so the fairness check's expected
// wins come out as 2/n per player without knowing about the mode.
export function finalizePicking(game: Game): LeaderboardWin[] | null {
  const draw = drawEntries(game);
  // Lowest straw/bar number first, so names, numbers and advent doors line up
  // on every screen: bar 01 opens the older door.
  const winnerTokens = draw
    .filter(([, p]) => p.straw_index !== null && Array.isArray(game.straws) && game.straws[p.straw_index] === 100)
    .sort(([, a], [, b]) => a.straw_index! - b.straw_index!)
    .map(([t]) => t);
  const winnerToken = winnerTokens[0] ?? null;
  game.winner_token = winnerToken;
  game.winner_tokens = winnerTokens;
  game.state = 'reveal';
  game.picking_deadline = null;
  game.prize_snack = pickPrizeSnack(game);
  // Trick or treat: the door comes from the sealed draw, so it can't be gamed.
  game.door = game.draw_salt ? doorFor(game.draw_salt) : 'treat';
  game.trick_pick = game.door === 'trick' ? pickTrick(game.tricks) : null;
  // Advent: every win opens the next door, while the live theme runs a calendar
  // and doors are waiting. Two winners on a Friday or Monday open both of the day's.
  const claims = winnerTokens.map((t) => claimDoor(game.players[t].name, game.code));
  game.advent = winnerTokens.flatMap((t, i) => {
    const c = claims[i];
    return c ? [{ door: c.door, title: c.title, name: game.players[t].name }] : [];
  });

  if (!winnerToken) return null;
  const straws = Array.isArray(game.straws) ? game.straws : [];
  const bars = gameStyle(game) === 'bars';
  const audit: AuditEntry[] = draw.map(([, p]) => ({
    name: p.name,
    bar: p.straw_index,
    value: p.straw_index !== null ? straws[p.straw_index] ?? null : null,
    picked_at: p.picked_at ?? null,
    ...(bars ? { opened_at: p.opened_at ?? null } : {}),
  }));
  // Opened bars in the order they were opened, host-opened ones last.
  if (bars) audit.sort((a, b) => (a.opened_at ?? Infinity) - (b.opened_at ?? Infinity));
  const timestamp = Math.floor(Date.now() / 1000);
  return winnerTokens.map((t, i) => ({
    name: game.players[t].name,
    game_code: game.code,
    timestamp,
    month: new Date().toISOString().slice(0, 7),
    // The draw only: a host who oversees had no chance, so they mustn't
    // dilute anyone's expected wins in the fairness check.
    participants: draw.length,
    player_names: draw.map(([, p]) => p.name),
    prize_snack: game.prize_snack?.text ?? null,
    ...(game.draw_commit && game.draw_salt
      ? { draw: { commit: game.draw_commit, salt: game.draw_salt, straws, drawn_at: game.drawn_at ?? null } }
      : {}),
    audit,
    // The door this winner opened, if one was left.
    ...(claims[i] ? { advent: claims[i]! } : {}),
  }));
}

// Everyone holds a straw/bar. Straws resolve on the spot; bars go on to the
// unwrapping phase, where the round only ends once every bar is open.
// Shared by pick.ts (last pick) and resolve.ts (host force).
export function afterAllPicked(game: Game): LeaderboardWin[] | null {
  if (gameStyle(game) !== 'bars') return finalizePicking(game);
  game.state = 'unwrapping';
  game.picking_deadline = null;
  for (const [, p] of drawEntries(game)) p.unwrap = 0;
  return null;
}

/** Bar mode: has everyone in the draw torn their bar fully open? */
export function allBarsOpen(game: Game): boolean {
  return drawEntries(game).every(([, p]) => (p.unwrap ?? 0) >= UNWRAP_STEPS);
}

// Host escape hatch for bar mode: tear every remaining bar open at once.
// Needed when someone has wandered off. Those bars get no `opened_at`, so the
// audit trail shows the host opened them, not their holder.
export function openAllBars(game: Game): LeaderboardWin[] | null {
  for (const [, p] of drawEntries(game)) p.unwrap = UNWRAP_STEPS;
  return finalizePicking(game);
}

// ── Leaderboard ──────────────────────────────────────────────────────────────
// The local JSON file is a read cache on disposable container disk. GitHub is
// the durable copy (see leaderboardRemote.ts) — we hydrate from it once on boot
// and mirror every new win back to it.

async function readLocalWins(): Promise<LeaderboardWin[]> {
  try {
    const wins = JSON.parse(await fsp.readFile(LB_FILE, 'utf8'))?.wins;
    return Array.isArray(wins) ? wins : [];
  } catch { return []; }
}

async function writeLocalWins(wins: LeaderboardWin[]): Promise<void> {
  await fsp.writeFile(LB_FILE, JSON.stringify({ wins }));
}

// One win == one game, so code + timestamp + winner identifies it. Used to
// union the local and remote lists without ever double-counting a win.
function winKey(w: LeaderboardWin): string {
  return `${w.game_code}|${w.timestamp}|${w.name}`;
}

function mergeWins(...lists: LeaderboardWin[][]): LeaderboardWin[] {
  const seen = new Map<string, LeaderboardWin>();
  for (const list of lists) for (const w of list) seen.set(winKey(w), w);
  return [...seen.values()].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
}

// Pull the durable copy into the local cache. Runs at most once per process;
// every read awaits the same promise so a cold start can't serve a stale board.
let hydration: Promise<void> | null = null;

function hydrateLeaderboard(): Promise<void> {
  if (!hydration) {
    hydration = (async () => {
      if (!remoteEnabled()) {
        console.warn(
          '[leaderboard] GITHUB_TOKEN / GITHUB_REPO not set — wins are stored ' +
          'on local disk only and will be lost if this host is wiped.'
        );
        return;
      }
      const remote = await pullRemoteWins();
      if (remote === null) return;               // unreachable — keep local as-is

      const local  = await readLocalWins();
      const merged = mergeWins(remote, local);
      await writeLocalWins(merged);
      noteWins(merged);
      console.log(`[leaderboard] hydrated ${merged.length} wins from ${remoteTarget()}`);

      // Local had wins GitHub didn't (e.g. a crash before the mirror landed).
      if (merged.length > remote.length) void mirror(merged);
    })().catch(err => { console.error('[leaderboard] hydrate error:', err); });
  }
  return hydration;
}

// Mirror pushes are serialised: the Contents API rejects concurrent writes to
// the same file, and two rounds can finish at the same moment.
let mirrorQueue: Promise<unknown> = Promise.resolve();

function mirror(wins: LeaderboardWin[]): Promise<unknown> {
  mirrorQueue = mirrorQueue
    .then(() => pushRemoteWins(wins))
    .catch(err => { console.error('[leaderboard] mirror error:', err); });
  return mirrorQueue;
}

// Warm the cache at boot rather than on first use. Appending has to wait for
// hydration — pushing a stale local list would overwrite real history on
// GitHub with fewer wins — and we don't want that wait landing on the first
// reveal after a deploy. A round takes at least 30s, so by the time anyone
// loses, this is long done.
void hydrateLeaderboard();

export async function appendLeaderboard(...win: LeaderboardWin[]): Promise<void> {
  await hydrateLeaderboard();

  const wins = await withLock(LB_FILE, async () => {
    const merged = [...(await readLocalWins()), ...win];
    await writeLocalWins(merged);
    return merged;
  });

  // Deliberately not awaited: the reveal shouldn't wait on — or fail because
  // of — a GitHub round trip. The local write above has already happened.
  void mirror(wins);
}

export async function loadLeaderboard(): Promise<{ wins: LeaderboardWin[] }> {
  await hydrateLeaderboard();
  return { wins: await readLocalWins() };
}

// ── Cupboard ─────────────────────────────────────────────────────────────────
// The cupboard is global and read on every poll (inside sanitiseState), so it
// lives in memory. Seeded once at startup; kept in sync by withCupboard.
let cupboardCache: CupboardItem[] = [];
try { cupboardCache = JSON.parse(fs.readFileSync(CB_FILE, 'utf8')).items ?? []; } catch {}

export async function withCupboard<T>(
  fn: (items: CupboardItem[]) => { items?: CupboardItem[]; result: T; noWrite?: boolean }
): Promise<T> {
  return withLock(CB_FILE, async () => {
    // Hand the callback a private copy; commit to cache + disk only on write.
    const items = cupboardCache.map(i => ({ ...i }));
    const { items: updated, result, noWrite } = fn(items);
    if (!noWrite && updated !== undefined) {
      cupboardCache = updated;
      await fsp.writeFile(CB_FILE, JSON.stringify({ items: updated }));
    }
    return result;
  });
}

export function cupboardPublic(): { id: string; name: string; stock: number }[] {
  return cupboardCache
    .map(i => ({ id: i.id, name: i.name, stock: i.stock }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

// ── State sanitisation ────────────────────────────────────────────────────────
/** Golden straws/bars in this round: counted from the deal once there is one,
 *  in the lobby what Start would deal (generateStraws keeps one loser). */
function goldenCount(game: Game): number {
  if (game.state !== 'lobby' && Array.isArray(game.straws)) {
    return game.straws.filter((v) => v === 100).length || 1;
  }
  return game.two_winners && drawEntries(game).length > 2 ? 2 : 1;
}

function hostInfo(game: Game, myToken: string | null, now: number): GameStateResponse['host'] {
  const t = game.creator_token;
  const p = t ? game.players[t] : null;
  if (!t || !p) return null;
  return { name: p.name, online: isOnline(p, now), is_me: t === myToken };
}

export function sanitiseState(game: Game, myToken: string | null): GameStateResponse {
  const now = Math.floor(Date.now() / 1000);
  const players: PublicPlayer[] = drawEntries(game).map(([token, p]) => ({
    token,
    name:        p.name,
    online:      isOnline(p, now),
    picked:      p.straw_index != null,
    straw_index: p.straw_index ?? null,
    is_me:       token === myToken,
    unwrap:      p.unwrap ?? 0,
    costume:     p.costume ?? null,
  }));

  const myStraw = myToken ? (game.players[myToken]?.straw_index ?? null) : null;

  // Straw values stay hidden until the reveal. That includes the unwrapping
  // phase: even a player whose bar is fully open isn't told what's in it, so
  // the golden ticket shows up for the whole room at once, once the last bar is
  // open (or the host opens the rest).
  let strawsOut: (number | null)[] | null = null;
  if (Array.isArray(game.straws)) {
    strawsOut = game.state === 'reveal' || game.state === 'done'
      ? game.straws
      : game.straws.map(() => null);
  }
  const revealed = game.state === 'reveal' || game.state === 'done';
  const inGame  = !!(myToken && game.players[myToken]);
  const iAmSpectator = isSpectator(game, myToken);
  const isHostMe = !!(myToken && game.creator_token === myToken);
  const spectators: PublicSpectator[] = Object.entries(game.players)
    .filter(([t, p]) => p.spectator && t !== game.creator_token)
    .map(([token, p]) => ({ token, name: p.name, online: isOnline(p, now), is_me: token === myToken }));

  const publicSuggestions = (list: Suggestion[] | undefined): PublicSuggestion[] => (list ?? [])
    .map(s => ({
      id:           s.id,
      text:         s.text,
      author_name:  s.author_name,
      mine:         s.author_token === myToken,
      votes:        s.votes?.length ?? 0,
      voted_tokens: s.votes ?? [],
      voted:        !!(myToken && s.votes?.includes(myToken)),
      created_at:   s.created_at,
    }))
    .sort((a, b) => b.votes - a.votes || a.created_at - b.created_at);
  const suggestions = publicSuggestions(game.suggestions);

  // The room's chat is for the people in it; spectators only watch.
  const chat: PublicChatMessage[] = inGame && !iAmSpectator
    ?(game.chat ?? []).map(m => ({
        id:   m.id,
        name: m.name,
        text: m.text,
        ts:   m.ts,
        mine: m.token === myToken,
      }))
    : [];

  return {
    code:             game.code,
    state:            game.state,
    players,
    straws:           strawsOut,
    winner_token:     game.winner_token,
    winner_tokens:    game.winner_tokens ?? (game.winner_token ? [game.winner_token] : []),
    two_winners:      !!game.two_winners,
    golden_count:     goldenCount(game),
    creator_token:    game.creator_token,
    is_host:          !!(myToken && game.creator_token === myToken),
    my_token:         myToken,
    my_straw:         myStraw,
    suggestions,
    prize_snack:      game.prize_snack ?? null,
    tricks:           publicSuggestions(game.tricks),
    door:             revealed ? game.door ?? null : null,
    trick:            revealed ? game.trick_pick ?? null : null,
    cupboard:         cupboardPublic(),
    prize_given_id:   game.prize_given_id ?? null,
    prize_given_name: game.prize_given_name ?? null,
    chat,
    in_game:          inGame,
    timer_seconds:    game.timer_seconds ?? null,
    lobby_deadline:   game.lobby_deadline ?? null,
    picking_deadline: game.picking_deadline ?? null,
    style:            gameStyle(game),
    host_plays:       hostPlays(game),
    host:             hostInfo(game, myToken, now),
    spectators,
    is_spectator:     iAmSpectator,
    spectating:       iAmSpectator || (isHostMe && !hostPlays(game)),
    draw_commit:     game.state === 'lobby' ? null : game.draw_commit ?? null,
    draw_salt:        revealed ? game.draw_salt ?? null : null,
    advent:           revealed
      ? [game.advent ?? []].flat().map((a) => ({
          door: a.door,
          title: a.title,
          name: a.name ?? game.players[game.winner_token ?? '']?.name ?? '',
          icon: !!getSettings().advent.prizes[String(a.door)]?.svg,
        }))
      : [],
    advent_next:      revealed ? null : nextDoor(),
    advent_teaser:    adventTeaser(),
  };
}

// ── Cleanup ──────────────────────────────────────────────────────────────────
export async function cleanupOldGames(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  try {
    for (const f of await fsp.readdir(GAMES_DIR)) {
      const p = path.join(GAMES_DIR, f);
      try {
        const g: Game = JSON.parse(await fsp.readFile(p, 'utf8'));
        if (now - (g.created_at ?? 0) > GAME_TTL) {
          await fsp.unlink(p);
          gameCache.delete(cacheKey(g.code ?? f.replace(/\.json$/, '')));
        }
      } catch {}
    }
  } catch {}
}

// ── Cookie helpers ────────────────────────────────────────────────────────────
export function getPlayerToken(request: Request): string | null {
  const cookie = request.headers.get('cookie') ?? '';
  const match  = cookie.match(/(?:^|;\s*)player_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function setPlayerCookie(token: string): string {
  return `player_token=${token}; Path=/; Max-Age=86400; SameSite=Lax`;
}
