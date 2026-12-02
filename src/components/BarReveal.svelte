<script lang="ts">
  // Bar-mode twin of <RevealPhase>. The last bar has just been opened (or the
  // host unlocked the rest), and until now nobody has seen the ticket. A short
  // drumroll in words first, then the golden bar takes centre stage, the ticket
  // lifts out of it (stop-motion, like the unwrap), and the name lands with
  // confetti on every screen.
  import type { Snippet } from 'svelte';
  import type { GameStateResponse } from '../lib/types.js';
  import { UNWRAP_STEPS, TICKET_SRC, DRUMROLL_MS } from '../lib/bars.js';
  import { currentTheme } from '../themes/client.js';
  import type { SoundName } from '../themes/types.js';
  import ChocolateBar from './ChocolateBar.svelte';
  import RevealCameo from './RevealCameo.svelte';

  interface Sounds {
    playWinFanfare: () => void;
    playApplause: (ms?: number) => void;
    playCheer: (ms?: number) => void;
    playPartyPopper: () => void;
    playTada: () => void;
    playSparkleChime: () => void;
    /** The roll and riser that fill the drumroll, unless the theme brings its own. */
    playRevealBuild: (ms: number) => void;
  }

  let {
    game,
    sounds,
    onFireConfetti,
    onFireSparkles,
    onFireFireworks,
    onFireDrop,
    prize,
  }: {
    game: GameStateResponse;
    /** The cupboard prize and the host's "mark given" control. Lives inside the
     *  canvas, next to the winner, so the reveal never needs a scrollbar. */
    prize?: Snippet;
    sounds: Sounds;
    onFireConfetti: (big: boolean) => void;
    onFireSparkles: () => void;
    onFireFireworks: (bursts?: number) => void;
    /** Confetti from a point, for the theme's cameo. */
    onFireDrop?: (x: number, y: number) => void;
  } = $props();

  // The first winner's bar is the hero; a second winner (host dealt two golden
  // tickets) shares the name line and shows a golden bar in the row below.
  // In the server's order (lowest bar first), which is also the advent doors' order.
  let winners = $derived(game.winner_tokens.flatMap(t => game.players.find(p => p.token === t) ?? []));
  let winner = $derived(winners[0] ?? null);
  let two = $derived(winners.length > 1);
  let winnerNames = $derived(winners.map(p => p.name).join(' & '));
  let iWon = $derived(winners.some(p => p.is_me));
  let others = $derived(
    game.players
      .filter(p => p.token !== game.winner_token && p.straw_index != null)
      .sort((a, b) => a.straw_index! - b.straw_index!)
  );

  // 0 = "Everyone is open.", 1 = "The golden ticket was in…", then the bar.
  let beat = $state(0);
  let started = $state(false);
  let lifted = $state(false);
  let showName = $state(false);

  // The active event theme swaps copy and adds sounds, never structure. Read
  // once: it's decided by the server before first paint.
  const theme = currentTheme();
  const copy = theme.copy;
  /** Play one of the theme's extra sounds, if the sound bundle has it. */
  const playThemed = (name?: SoundName) => (sounds as unknown as Record<string, (() => void) | undefined>)[name ?? '']?.();

  let me = $derived(game.players.find(p => p.is_me) ?? null);
  let message = $derived.by(() => {
    if (!winner) return '';
    if (iWon) return copy['reveal.winnerMsg'];
    if (game.host?.is_me && !game.host_plays) return copy[two ? 'reveal.hostMsgTwo' : 'reveal.hostMsg'];
    return me ? copy[two ? 'reveal.guestMsgTwo' : 'reveal.guestMsg'] : '';
  });

  const reducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

  // Run once on mount, same guard as <RevealPhase>.
  let hasRun = false;
  $effect(() => {
    if (hasRun) return;
    hasRun = true;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const later = (fn: () => void, ms: number) => timers.push(setTimeout(fn, reducedMotion ? 0 : ms));

    // The drumroll. `later` collapses to 0ms under reduced motion, so these
    // run back to back there and the bar simply appears.
    // A theme may bring its own opening sound; otherwise the stage isn't left
    // silent for the whole drumroll.
    if (theme.sounds.revealStart) playThemed(theme.sounds.revealStart);
    else if (!reducedMotion) sounds.playRevealBuild(DRUMROLL_MS);
    later(() => { beat = 1; }, DRUMROLL_MS / 2 - 50);
    later(() => {
      started = true;
      sounds.playSparkleChime();
      playThemed(theme.sounds.barLit);
      onFireSparkles();
    }, DRUMROLL_MS);

    later(() => { lifted = true; }, DRUMROLL_MS + 350);
    later(() => {
      showName = true;
      sounds.playPartyPopper();
      // Confetti for the whole room — the win is the event, not just for the winner.
      onFireConfetti(true);
      if (iWon) {
        sounds.playWinFanfare();
        sounds.playCheer(2400);
        sounds.playApplause(3000);
        onFireFireworks(7);
        later(() => { onFireConfetti(true); sounds.playTada(); }, 1100);
        later(() => onFireFireworks(4), 1600);
      } else {
        sounds.playApplause(2600);
        later(() => sounds.playTada(), 500);
        onFireFireworks(3);
      }
    }, DRUMROLL_MS + 1250);

    return () => timers.forEach(clearTimeout);
  });
</script>

<div class="bar-reveal">
  {#if winner && winner.straw_index != null && !started}
    <!-- Keyed so each line re-runs its entrance. -->
    {#key beat}
      <div class="bar-reveal-beat" aria-live="polite">
        <p class="bar-reveal-beat-line">{beat === 0 ? copy['reveal.beatOpen'] : copy[two ? 'reveal.beatTicketTwo' : 'reveal.beatTicket']}</p>
        <span class="bar-reveal-beat-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      </div>
    {/key}
  {:else if winner && winner.straw_index != null}
    <div class="bar-reveal-hero" class:lifted>
      <!-- Once lifted, the bar underneath is just chocolate: the ticket is the
           separate image climbing out of it. -->
      <ChocolateBar step={UNWRAP_STEPS} number={winner.straw_index + 1} golden={!lifted} />
      {#if lifted}
        <img
          class="bar-reveal-ticket"
          src={TICKET_SRC}
          alt="The MOVION Golden Ticket"
          width="1942"
          height="809"
        />
      {/if}
    </div>

    <div class="bar-reveal-side">
      <div class="bar-reveal-text" class:shown={showName}>
        {#if showName}
          <div class="overlay-headline">{copy[two ? 'reveal.headlineTwo' : 'reveal.headline']} {two ? 'bars' : 'bar'} Nº {winners.map(p => String(p.straw_index! + 1).padStart(2, '0')).join(' & ')}</div>
          <div class="winner-name">{winnerNames}</div>
          {#if message}<div class="overlay-sub">{message}</div>{/if}
        {/if}
      </div>
      {#if showName && prize}<div class="bar-reveal-prize">{@render prize()}</div>{/if}
    </div>
  {:else}
    <p class="bar-phase-text">Round over.</p>
  {/if}

  <!-- The theme's guest at the reveal (Santa, at Winter). Loaded once the bar lights
       up, plays when the name lands. -->
  {#if theme.cameo && winner && started}
    <RevealCameo cameo={theme.cameo} active={showName} winnerName={winnerNames} {two} {iWon} {onFireDrop} />
  {/if}

  {#if others.length && started}
    <div class="bar-reveal-rest">
      {#each others as p (p.token)}
        <figure>
          <ChocolateBar step={UNWRAP_STEPS} number={p.straw_index! + 1} golden={game.winner_tokens.includes(p.token)} />
          <figcaption>{p.is_me ? 'You' : p.name}</figcaption>
        </figure>
      {/each}
    </div>
  {/if}
</div>
