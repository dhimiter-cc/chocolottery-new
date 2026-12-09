import type { APIRoute } from 'astro';
import {
  withGame,
  beginPicking,
  resetRound,
  drawEntries,
  isOnline,
  getPlayerToken,
} from '../../lib/game.js';
import { themeFor } from '../../themes/resolve.js';
import { MIN_TRICKS } from '../../lib/trickOdds.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// "Another round": once a round is over the host starts the next one straight
// away for the same people, without a trip through the lobby. The old round is
// cleared (resetRound, as in restart) and picking begins at once, so every
// screen flips to the 3-2-1 countdown on its next poll. Spectators stay spectators.
export const POST: APIRoute = async ({ request, url, cookies }) => {
  const body = await request.json();
  const code = (body.code ?? '').trim();
  const token = getPlayerToken(request);

  if (!code || !token) return json({ error: 'Missing code or token' }, 400);

  const needsTricks = !!themeFor({ url, cookies }).trickOrTreat;

  const outcome = await withGame(code, (game) => {
    if (game.creator_token !== token) {
      return { result: { error: 'Host only', code: 403 }, noWrite: true };
    }
    if (game.state !== 'reveal' && game.state !== 'done') {
      return { result: { error: 'The round is not over yet', code: 409 }, noWrite: true };
    }
    // Checked before anything is cleared: a loaded game is shared in memory, so
    // a half-reset game that then bails out would stay half-reset.
    const now = Math.floor(Date.now() / 1000);
    if (drawEntries(game).filter(([, p]) => isOnline(p, now)).length < 2) {
      return { result: { error: 'Need at least 2 online players', code: 400 }, noWrite: true };
    }
    if (needsTricks && (game.tricks?.length ?? 0) < MIN_TRICKS) {
      return { result: { error: 'Add at least one trick first', code: 400 }, noWrite: true };
    }

    resetRound(game);
    beginPicking(game);
    return { game, result: { ok: true } };
  });

  if (outcome === null) return json({ error: 'Game not found' }, 404);
  if ('error' in outcome) return json({ error: outcome.error }, (outcome as any).code ?? 400);
  return json({ ok: true });
};
