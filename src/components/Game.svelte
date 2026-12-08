<script lang="ts">
  import EffectsCanvas from './EffectsCanvas.svelte';
  import LobbyPhase from './LobbyPhase.svelte';
  import PickingPhase from './PickingPhase.svelte';
  import RevealPhase from './RevealPhase.svelte';
  import BarPicking from './BarPicking.svelte';
  import UnwrapPhase from './UnwrapPhase.svelte';
  import BarReveal from './BarReveal.svelte';
  import Snacks from './Snacks.svelte';
  import Chat from './Chat.svelte';
  import Cupboard from './Cupboard.svelte';
  import Countdown from './Countdown.svelte';
  import Fairness from './Fairness.svelte';
  import GiveCard from './GiveCard.svelte';
  import GoldenTicket from './GoldenTicket.svelte';
  import PrizeStrip from './PrizeStrip.svelte';
  import Toaster from './Toaster.svelte';
  import SoundToggle from './SoundToggle.svelte';
  import Tricks from './Tricks.svelte';
  import TrickOrTreat from './TrickOrTreat.svelte';
  import AdventDoor from './AdventDoor.svelte';
  import { currentTheme } from '../themes/client.js';
  import { isEventDay, isTeaseActive, hasEventPreviewParam, type OutingDates } from '../lib/specialPrize.js';
  import { sounds } from '../lib/sound.js';

  // Trick or treat exists only while the active theme provides its words. Only
  // read inside the {#if gameState} branches, which the server never renders.
  const trickOrTreat = !!currentTheme().trickOrTreat;
  import { UNWRAP_STEPS, DRUMROLL_MS } from '../lib/bars.js';
  import { MIN_TRICKS } from '../lib/trickOdds.js';
  import { post } from '../lib/api.js';
  import { showToast } from '../lib/toast.svelte.js';
  import { GameConnection } from '../lib/gameConnection.svelte.js';
  import type { GameStyle } from '../lib/types.js';

  let {
    code,
    initialToken = null,
    alreadyJoined = false,
    presetName = '',
    outing,
  }: {
    code: string;
    initialToken?: string | null;
    alreadyJoined?: boolean;
    presetName?: string;
    /** The outing's dates (admin setting). Absent = the shipped defaults. */
    outing?: OutingDates;
  } = $props();

  const REMEMBERED_NAME_KEY = 'chocolottery_player_name';
  const rememberedName = typeof localStorage !== 'undefined' ? localStorage.getItem(REMEMBERED_NAME_KEY) ?? '' : '';

  const conn = new GameConnection(code);
  let gameState = $derived(conn.state);
  let joined = $state(alreadyJoined);
  let playerName = $state(presetName || rememberedName);
  let joinError = $state('');
  // Opt-in on the join form: watch the round instead of playing. Never
  // remembered, so every new round starts from "play".
  let joinAsSpectator = $state(false);
  let joinLoading = $state(false);
  let showCupboard = $state(false);
  let chatOpen = $state(false);
  let copied = $state(false);
  let restartArmed = $state(false);
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  let effectsCanvas: ReturnType<typeof EffectsCanvas> | null = $state(null);
  let countdownRef: ReturnType<typeof Countdown> | null = $state(null);

  // Sound engine lives in lib/sound.ts; `tone` (countdown) + `sounds` (reveal) are imported.

  // ── Avatar helpers ────────────────────────────────────────────────────────
  function avatarColor(name: string): string {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
    const hue = ((h % 360) + 360) % 360;
    return `linear-gradient(160deg, hsl(${hue} 70% 60%), hsl(${(hue + 30) % 360} 60% 38%))`;
  }

  // ── Live connection ─────────────────────────────────────────────────────────
  // Polling + heartbeat + ETag/304 + adaptive cadence live in GameConnection.
  $effect(() => {
    if (!joined) return;
    conn.start();
    return () => conn.stop();
  });

  // ── Actions ───────────────────────────────────────────────────────────────
  async function join(name: string) {
    joinLoading = true;
    joinError = '';
    try {
      const { ok, data } = await post('/api/join', { code, name, spectator: joinAsSpectator });
      if (ok) {
        joined = true;
        localStorage.setItem(REMEMBERED_NAME_KEY, name);
      } else {
        joinError = data?.error || 'Failed to join';
      }
    } catch {
      joinError = 'Network error';
    } finally {
      joinLoading = false;
    }
  }

  function handleJoin(e: SubmitEvent) {
    e.preventDefault();
    const name = playerName.trim();
    if (!name) return;
    join(name);
  }

  async function handleStart() {
    if (!gameState) return;
    try {
      const { data } = await post('/api/start', { code });
      if (data.error) actionError = data.error;
      else conn.refresh();
    } catch { actionError = 'Could not start'; }
  }

  async function handlePick(index: number) {
    // A straw can be taken by someone else between this client's last poll
    // and the click landing — the server is the real source of truth here,
    // so a rejection needs its own feedback, not just the local pre-check.
    const { ok, data } = await post('/api/pick', { code, straw_index: index });
    if (ok) sounds.playPick();
    else showToast(data?.error === 'Straw already taken' ? "Someone beat you to that one" : 'Could not pick that one');
    conn.refresh();
  }

  // Picking has no auto-timer, so if someone's genuinely AFK the host can
  // force the round to finish instead of it hanging forever. Same arm/confirm
  // pattern as restart — this randomly hands out the remaining straws.
  // Bar mode: bars nobody has opened yet. The host's bypass unlocks these.
  let wrappedCount = $derived(
    gameState ? gameState.players.filter(p => p.straw_index != null && p.unwrap < UNWRAP_STEPS).length : 0
  );
  let resolveArmed = $state(false);
  let resolveTimer: ReturnType<typeof setTimeout> | null = null;
  async function handleForceResolve() {
    if (!resolveArmed) {
      resolveArmed = true;
      resolveTimer = setTimeout(() => { resolveArmed = false; resolveTimer = null; }, 4000);
    } else {
      if (resolveTimer) { clearTimeout(resolveTimer); resolveTimer = null; }
      resolveArmed = false;
      try {
        await post('/api/resolve', { code });
        conn.refresh();
      } catch { actionError = 'Could not resolve'; }
    }
  }

  // Give latecomers another 30s before the lobby auto-starts.
  async function handleExtend() {
    try {
      await post('/api/extend', { code });
      conn.refresh();
    } catch { actionError = 'Could not add time'; }
  }

  // Straws or chocolate bars for the next round. Lobby-only on the server too.
  async function handleStyle(next: GameStyle) {
    if (next === style) return;
    const { ok, data } = await post('/api/style', { code, style: next });
    if (!ok) showToast(data?.error ?? 'Could not switch');
    conn.refresh();
  }

  // Is the host in the draw? Off by default: the host runs the screen.
  async function handleHostPlays(next: boolean) {
    const { ok, data } = await post('/api/style', { code, host_plays: next });
    if (!ok) showToast(data?.error ?? 'Could not switch');
    conn.refresh();
  }

  // After a round: the same people play again, no lobby in between. The server
  // clears the old round and starts picking; every screen follows on its next poll.
  let anotherRoundBusy = $state(false);
  async function handleAnotherRound() {
    if (anotherRoundBusy) return;
    anotherRoundBusy = true;
    actionError = '';
    try {
      const { ok, data } = await post('/api/another-round', { code });
      if (!ok) actionError = data?.error ?? 'Could not start another round';
      conn.refresh();
    } catch { actionError = 'Could not start another round'; }
    finally { anotherRoundBusy = false; }
  }

  async function handleRestart() {
    if (!restartArmed) {
      restartArmed = true;
      restartTimer = setTimeout(() => { restartArmed = false; restartTimer = null; }, 4000);
    } else {
      if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
      restartArmed = false;
      try {
        await post('/api/restart', { code });
        conn.refresh();
      } catch {}
    }
  }

  // For the host's QR code. Browser-only, so it's filled in after mount. When
  // the host's screen is in the event layout, the QR carries it along, so
  // phones scanning it land in the same full-screen view without anyone
  // typing a query string.
  let joinUrl = $state('');
  $effect(() => {
    joinUrl = `${window.location.origin}/game/${code}${eventLayout ? '?event' : ''}`;
  });

  function copyShareUrl() {
    const url = `${window.location.origin}/game/${code}`;
    navigator.clipboard.writeText(url).then(() => {
      copied = true;
      setTimeout(() => (copied = false), 2000);
      showToast('Link copied. Share. Conquer.');
    });
  }

  // ── Derived state ─────────────────────────────────────────────────────────
  let phase = $derived(gameState?.state ?? 'lobby');
  let style = $derived<GameStyle>(gameState?.style ?? 'straws');
  let bars = $derived(style === 'bars');
  let isHost = $derived(gameState?.is_host ?? false);
  let inGame = $derived(gameState?.in_game ?? false);
  let isSpectator = $derived(gameState?.is_spectator ?? false);
  // Chat is for the people in the round; spectators only watch.
  let canChat = $derived(inGame && !isSpectator);
  let showRestartBtn = $derived(isHost && inGame && phase !== 'lobby');
  let actionError = $state('');

  // Trick or treat: the round can't start until the room has written a trick.
  let needsTrick = $derived(trickOrTreat && (gameState?.tricks?.length ?? 0) < MIN_TRICKS);

  let actionBtnText = $derived.by(() => {
    if (!gameState) return 'Start the lottery';
    if (phase === 'lobby') {
      const onlineCount = gameState.players.filter(p => p.online).length;
      if (onlineCount < 2) return 'Need 2+ players';
      return needsTrick ? 'Add a trick first' : `Start the lottery (${onlineCount})`;
    }
    if (phase === 'reveal' || phase === 'done') return 'New game';
    return '';
  });

  let actionBtnDisabled = $derived.by(() => {
    if (phase === 'lobby') {
      const onlineCount = gameState?.players.filter(p => p.online).length ?? 0;
      return onlineCount < 2 || needsTrick;
    }
    return false;
  });

  let showActionBtn = $derived(isHost && (phase === 'lobby' || phase === 'reveal' || phase === 'done'));

  // Track previous phase for countdown
  let prevPhase = $state<string | null>(null);
  let countdownActive = $state(false);

  // ── Timers ────────────────────────────────────────────────────────────────
  // Deadlines (Unix seconds) are authoritative on the server; the client just
  // ticks a local clock and counts down toward them. The lobby timer auto-starts
  // the round so we don't wait all day for joiners; picking gets a fixed short
  // window before straws auto-resolve.
  let nowTs = $state(Math.floor(Date.now() / 1000));
  $effect(() => {
    const id = setInterval(() => { nowTs = Math.floor(Date.now() / 1000); }, 1000);
    return () => clearInterval(id);
  });

  let onlineCount = $derived(gameState?.players.filter(p => p.online).length ?? 0);

  let lobbyDeadline = $derived(gameState?.lobby_deadline ?? null);
  let lobbyTimeLeft = $derived(
    phase === 'lobby' && lobbyDeadline != null ? Math.max(0, lobbyDeadline - nowTs) : null
  );

  // Lobby countdown hit zero with enough players → any client fires the
  // idempotent auto-start. The in-flight guard stops this client from spamming
  // while the poll catches up; the server no-ops duplicate/early calls.
  let autoStarting = $state(false);
  $effect(() => {
    if (phase === 'lobby' && lobbyTimeLeft === 0 && onlineCount >= 2 && !needsTrick && !autoStarting) {
      autoStarting = true;
      post('/api/autostart', { code })
        .then(() => conn.refresh())
        .finally(() => { autoStarting = false; });
    }
  });

  $effect(() => {
    const current = phase;
    // Picking follows the lobby, or (another round) the end of the last round.
    if ((prevPhase === 'lobby' || prevPhase === 'reveal' || prevPhase === 'done') && current === 'picking') {
      countdownRef?.run();
    }
    prevPhase = current;
  });

  // Bar-mode reveal opens with a drumroll (<BarReveal>); the phase bar must not
  // name the winner over the top of it.
  let drumroll = $state(false);
  let drumrollFor = false;
  $effect(() => {
    const revealing = bars && (phase === 'reveal' || phase === 'done');
    if (!revealing) { drumrollFor = false; drumroll = false; return; }
    if (drumrollFor) return;
    drumrollFor = true;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    drumroll = true;
    const t = setTimeout(() => (drumroll = false), DRUMROLL_MS);
    return () => clearTimeout(t);
  });

  let phaseDetailText = $state('Waiting for the brave to gather…');

  $effect(() => {
    if (!gameState) { phaseDetailText = 'Waiting for the brave to gather…'; return; }
    const onlineCount = gameState.players.filter(p => p.online).length;
    if (phase === 'lobby') {
      if (isSpectator) {
        phaseDetailText = `${onlineCount} in the draw. Waiting for ${gameState.host?.name ?? 'the host'} to start.`;
      } else if (!isHost) {
        phaseDetailText = onlineCount < 2
          ? `${onlineCount} here. Waiting for more.`
          : needsTrick
            ? 'Waiting for someone to write a trick.'
            : `${onlineCount} ready. Waiting for ${gameState.host?.name ?? 'the host'} to start.`;
      } else {
        phaseDetailText = onlineCount < 2
          ? `${onlineCount} here. Send the link to your colleagues.`
          : needsTrick
            ? 'Write at least one trick (see Trick votes) to unlock Start.'
            : `${onlineCount} ready. Press Start when everyone's in.`;
      }
    } else if (phase === 'picking') {
      const pickedCount = gameState.players.filter(p => p.picked).length;
      const remaining = gameState.players.length - pickedCount;
      if (remaining === 0) phaseDetailText = '🥁 The drumroll, please…';
      else if (watching) phaseDetailText = `${remaining} still to pick.`;
      else if (gameState.my_straw == null) phaseDetailText = '';
      else phaseDetailText = `Locked in. Waiting for ${remaining} more brave soul${remaining === 1 ? '' : 's'}.`;
    } else if (phase === 'unwrapping') {
      const wrapped = gameState.players.filter(p => p.unwrap < UNWRAP_STEPS).length;
      phaseDetailText = `${wrapped} bar${wrapped === 1 ? '' : 's'} still wrapped.`;
    } else if (phase === 'reveal' || phase === 'done') {
      const winner = gameState.players.find(p => p.token === gameState!.winner_token);
      phaseDetailText = drumroll
        ? '🥁 Everyone is open…'
        : winner
          ? (bars ? `🎟️ ${winner.name} found the golden ticket.` : `🍫 ${winner.name} wins.`)
          : 'Round over.';
    }
  });

  let phaseDetail = $derived(phaseDetailText);

  // This screen has nothing to pick: a spectator's, or a host who isn't in the draw.
  let watching = $derived(gameState?.spectating ?? false);

  let showGiveCard = $derived((phase === 'reveal' || phase === 'done') && (isHost || !!gameState?.prize_given_id));

  // Fairness modal (rendered by <Fairness>, which fetches its own data)
  let showFairness = $state(false);

  // ── Golden ticket (MOVION special edition) ────────────────────────────────
  // Both flags are read once: the window only matters at page load, and nobody
  // is going to have the tab open across midnight into the outing.
  const ticketActive = isTeaseActive(new Date(), outing);
  const ticketIsEventDay = isEventDay(new Date(), outing);

  // Event-day layout: the room on the wall only needs the game. No nav header,
  // no snack votes or cupboard — the stage takes their space; the game code
  // moves onto the stage bar so the join link can still be copied. On the day
  // it's on from the first render; `?event` previews it on any other day, set
  // after mount so the server-rendered markup never disagrees with hydration.
  let eventLayout = $state(ticketIsEventDay);
  $effect(() => { if (hasEventPreviewParam()) eventLayout = true; });

  // Only the payoff is left: the teaser (auto-opening modal, header button,
  // lobby banner) has done its job and is gone.
  let ticketOpen = $state(false);

  let winnerName = $derived(
    gameState?.players.find(p => p.token === gameState?.winner_token)?.name ?? ''
  );

  // On the day itself the ticket lands on the winner — but only once
  // <RevealPhase> has finished its own ~4.1s sequence, so the two don't collide.
  let payoffTimer: ReturnType<typeof setTimeout> | null = null;
  let payoffFired = false;

  $effect(() => {
    const current = phase;
    const hasWinner = !!gameState?.winner_token;
    // A restart (lobby) or another round (picking) re-arms it for the next round.
    if (current === 'lobby' || current === 'picking') payoffFired = false;
    if (!ticketIsEventDay || payoffFired) return;
    if (current !== 'reveal' && current !== 'done') return;
    if (!hasWinner) return;

    payoffFired = true;
    payoffTimer = setTimeout(() => {
      ticketOpen = true;
    }, 5200 + (bars ? DRUMROLL_MS : 0));
  });

  // Destroy-only cleanup: the effect above deliberately does not return one, or
  // the phase flip from `reveal` to `done` would cancel the pending payoff.
  $effect(() => () => {
    if (payoffTimer) clearTimeout(payoffTimer);
  });

  // Chat drawer
  function openChatDrawer() { chatOpen = true; }
  function closeChatDrawer() { chatOpen = false; }
</script>

<!-- Join modal -->
{#if !joined}
  <div class="modal">
    <div class="modal-card">
      <h2>Join the round</h2>
      <p class="muted">Game <span class="stamp">{code}</span></p>
      <form onsubmit={handleJoin} style="margin-top:18px;">
        <label>Display name
          <input type="text" bind:value={playerName} maxlength="30" required placeholder="your name" autofocus>
        </label>
        <label class="join-spectate">
          <input type="checkbox" bind:checked={joinAsSpectator} />
          <span>
            Just watching
            <small>See the round on your screen without taking part: no straw or bar, no chat, no votes.</small>
          </span>
        </label>
        <button type="submit" class="btn btn-primary" disabled={joinLoading || !playerName.trim()}>
          {joinLoading ? 'Joining…' : joinAsSpectator ? 'Watch' : 'Join'}
        </button>
        {#if joinError}<p class="error">{joinError}</p>{/if}
      </form>
    </div>
  </div>
{/if}

<!-- Effects canvas + toasts -->
<EffectsCanvas bind:this={effectsCanvas} />
<Toaster />

<!-- Bar mode: the prize lives inside the reveal canvas (BarReveal), beside the
     winner, so the stage never grows a scrollbar when the winner lands. -->
{#snippet barPrize()}
  {#if gameState}
    {#if trickOrTreat}<TrickOrTreat game={gameState} {sounds} />{/if}
    <AdventDoor game={gameState} delay={500} onHush={(ms) => effectsCanvas?.hush(ms)} onFireAt={(x, y) => effectsCanvas?.fireAt(x, y)} />
    {#if gameState.prize_snack}
      <p class="bar-prize-snack">
        <b>🍫 Prize snack</b> {gameState.prize_snack.text}
        <span>{gameState.prize_snack.random
          ? 'picked at random — democracy failed'
          : `${gameState.prize_snack.votes} vote${gameState.prize_snack.votes === 1 ? '' : 's'} · suggested by ${gameState.prize_snack.author_name}`}</span>
      </p>
    {/if}
    {#if showGiveCard}
      <GiveCard compact game={gameState} {code} {isHost} onRefresh={() => conn.refresh()} />
    {/if}
  {/if}
{/snippet}

<!-- Main game layout -->
{#if joined}
  <div class="parchment game-room" class:event-layout={eventLayout}>
    {#if !eventLayout}
    <header class="game-head">
      <div>
        <h1 class="title small">chocolottery</h1>
        <p class="muted">Game
          <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
          <span class="stamp" title="Click to copy share link" onclick={copyShareUrl}>
            {copied ? '✓ Copied!' : code}
          </span>
        </p>
      </div>
      <div class="head-actions">
        <!-- On phones these shrink to three icon buttons in one row (see .head-ico / .head-label). -->
        <button type="button" class="btn btn-ghost" aria-label="Fairness" onclick={() => (showFairness = true)}><span class="head-ico" aria-hidden="true">⚖️</span><span class="head-label"><span class="head-ico-wide" aria-hidden="true">⚖️ </span>Fairness</span></button>
        <a href="/leaderboard" class="btn btn-ghost" aria-label="Leaderboard"><span class="head-ico" aria-hidden="true">🏆</span><span class="head-label">Leaderboard</span></a>
        <a href="/" class="btn btn-ghost" aria-label="Home"><span class="head-ico" aria-hidden="true">🏠</span><span class="head-label">Home</span></a>
      </div>
    </header>
    {/if}

    {#if gameState}
      <!-- In the lobby the votes live inside the canvas, so the snack column goes. -->
      {@const votesInStage = phase === 'lobby' && !eventLayout}
      <div class="game-grid" class:stage-wide={bars && phase !== 'lobby'} class:votes-in-stage={votesInStage} class:no-chat={!canChat}>
        <!-- Snacks: left column on desktop. Dimmed during picking so
             attention goes to the straws, not vote-chasing or cupboard
             browsing — chat stays at full prominence next to it. -->
        {#if !eventLayout && !votesInStage}
          <section class="panel snacks-panel" class:dimmed={phase === 'picking' || phase === 'unwrapping'}>
            <Snacks game={gameState} {code} onOpenCupboard={() => (showCupboard = true)} onRefresh={() => conn.refresh()} />
            {#if trickOrTreat}<Tricks game={gameState} {code} onRefresh={() => conn.refresh()} />{/if}
          </section>
        {/if}

        <!-- Chat: right column on desktop, bottom drawer on mobile -->
        <section class="panel chat-panel" class:drawer-open={chatOpen} hidden={!canChat || undefined}>
          <Chat game={gameState} {code} onClose={closeChatDrawer} onRefresh={() => conn.refresh()} />
        </section>

        <!-- Stage: center on desktop, top on mobile -->
        <section class="panel stage-panel">
          <div class="phase-bar">
            <div class="phase-info">
              {#if eventLayout}
                <button type="button" class="stamp stamp-btn" title="Click to copy share link" onclick={copyShareUrl}>
                  {copied ? '✓ Copied!' : code}
                </button>
              {/if}
              <span class="phase-pill {phase}">{phase.charAt(0).toUpperCase() + phase.slice(1)}</span>
              {#if isSpectator}<span class="watch-pill" title="You're watching this round, not in it">👀 Watching</span>{/if}
              <span class="phase-detail">{phaseDetail}</span>
              {#if lobbyTimeLeft != null}
                <span class="pick-timer" class:urgent={lobbyTimeLeft <= 10}>
                  ⏳ {Math.floor(lobbyTimeLeft / 60)}:{(lobbyTimeLeft % 60).toString().padStart(2, '0')}
                  <span class="timer-caption">{onlineCount < 2 ? 'waiting for players' : 'until auto-start'}</span>
                </span>
              {/if}
              <SoundToggle />
            </div>
            {#if showActionBtn}
              <div class="phase-actions">
                {#if isHost && phase === 'lobby' && lobbyDeadline != null}
                  <button class="btn btn-ghost" onclick={handleExtend} title="Wait 30 more seconds for people to join">
                    +30s
                  </button>
                {/if}
                {#if phase !== 'lobby'}
                  <button
                    class="btn btn-primary big"
                    disabled={onlineCount < 2 || needsTrick || anotherRoundBusy}
                    title={onlineCount < 2 ? 'Needs 2+ players here' : 'Same players, straight into the next draw'}
                    onclick={handleAnotherRound}
                  >
                    ↻ Another round
                  </button>
                {/if}
                <button
                  class="btn big"
                  class:btn-primary={phase === 'lobby'}
                  class:btn-ghost={phase !== 'lobby'}
                  disabled={actionBtnDisabled}
                  onclick={phase === 'lobby' ? handleStart : () => { window.location.href = '/'; }}
                >
                  {actionBtnText}
                </button>
              </div>
            {/if}
          </div>

          <!-- The prize, on the host's screen only, for the whole round. -->
          {#if ticketActive && isHost}
            <PrizeStrip {style} />
          {/if}

          {#if phase === 'lobby'}
            <div class="cup-stage" class:bar-stage={bars} data-phase="lobby">
              <LobbyPhase
                game={gameState}
                joinUrl={isHost ? joinUrl : ''}
                code={eventLayout ? '' : code}
                onRefresh={() => conn.refresh()}
                onOpenCupboard={() => (showCupboard = true)}
              />
              <div class="straws"></div>
              <div class="cup"></div>
            </div>
            {#if isHost}
              <div class="style-row">
                <span>Play with</span>
                <div class="style-toggle" role="group" aria-label="Game style">
                  <button type="button" aria-pressed={style === 'straws'} onclick={() => handleStyle('straws')}>🥤 Straws</button>
                  <button type="button" aria-pressed={bars} onclick={() => handleStyle('bars')}>🍫 Chocolate bars</button>
                </div>
                <label class="host-plays">
                  <input
                    type="checkbox"
                    checked={gameState.host_plays}
                    onchange={(e) => handleHostPlays(e.currentTarget.checked)}
                  />
                  I'm playing too
                </label>
              </div>
            {:else if bars}
              <p class="style-row">This round: 🍫 chocolate bars. One has a golden ticket inside.</p>
            {/if}
          {:else if phase === 'picking'}
            <div class="cup-stage" class:bar-stage={bars} data-phase="picking" class:countdown={countdownActive}>
              {#if bars}
                <BarPicking game={gameState} onPick={handlePick} locked={countdownActive} />
              {:else}
                <PickingPhase game={gameState} onPick={handlePick} locked={countdownActive} />
              {/if}
              <Countdown bind:this={countdownRef} onActiveChange={(a) => (countdownActive = a)} />
            </div>
            {#if isHost}
              <button
                type="button"
                class="restart-btn"
                class:armed={resolveArmed}
                onclick={handleForceResolve}
              >
                {resolveArmed ? 'Really assign the rest at random? Click again to confirm' : '⏭ someone’s AFK — resolve now'}
              </button>
            {/if}
          {:else if phase === 'unwrapping'}
            <div class="cup-stage bar-stage" data-phase="unwrapping">
              <UnwrapPhase game={gameState} {code} onRefresh={() => conn.refresh()} />
            </div>
            {#if isHost}
              <button
                type="button"
                class="btn unlock-btn"
                class:btn-ghost={!resolveArmed}
                class:btn-primary={resolveArmed}
                onclick={handleForceResolve}
              >
                {resolveArmed
                  ? 'Unlock every bar and reveal the ticket? Click again to confirm'
                  : `${wrappedCount === 1 ? 'One bar is' : `${wrappedCount} bars are`} still wrapped. Unlock ${wrappedCount === 1 ? 'it' : 'them'} and reveal`}
              </button>
            {/if}
          {:else if (phase === 'reveal' || phase === 'done') && bars}
            <div class="cup-stage bar-stage" data-phase="reveal">
              <BarReveal
                game={gameState}
                {sounds}
                onFireConfetti={(big) => effectsCanvas?.fireConfetti(big)}
                onFireSparkles={() => effectsCanvas?.fireSparkles()}
                onFireFireworks={(bursts) => effectsCanvas?.fireFireworks(bursts)}
                onFireDrop={(x, y) => effectsCanvas?.fireDrop(x, y)}
                prize={eventLayout ? undefined : barPrize}
              />
            </div>
          {:else if phase === 'reveal' || phase === 'done'}
            <div class="cup-stage" data-phase="reveal">
              <RevealPhase
                game={gameState}
                {sounds}
                onFireConfetti={(big) => effectsCanvas?.fireConfetti(big)}
                onFireTears={() => effectsCanvas?.fireTears()}
                onFireSparkles={() => effectsCanvas?.fireSparkles()}
                onFireFireworks={(bursts) => effectsCanvas?.fireFireworks(bursts)}
                onFireDrop={(x, y) => effectsCanvas?.fireDrop(x, y)}
              />
            </div>
          {/if}

          <!-- Sealed draw: the fingerprint printed like a lot code, fixed at Start.
               After the reveal it links to the proof page. -->
          {#if gameState.draw_commit}
            {@const seal = `${gameState.draw_commit.slice(0, 4)}·${gameState.draw_commit.slice(4, 8)}`}
            <p class="draw-seal" title="Sealed draw, fixed at Start">
              {#if gameState.draw_salt}
                <a href="/verify/{code}">SEAL {seal}</a>
              {:else}
                SEAL {seal}
              {/if}
            </p>
          {/if}

          {#if actionError}<p class="error" style="margin: 10px 0 0;">{actionError}</p>{/if}

          <!-- Trick or treat door (straw mode; bar mode shows it inside the reveal canvas) -->
          {#if trickOrTreat && !eventLayout && !bars && (phase === 'reveal' || phase === 'done')}
            <TrickOrTreat game={gameState} {sounds} delay={5200} />
          {/if}

          <!-- Advent door (straw mode; bar mode shows it inside the reveal canvas) -->
          {#if !eventLayout && !bars && (phase === 'reveal' || phase === 'done')}
            <AdventDoor game={gameState} delay={5200} onHush={(ms) => effectsCanvas?.hush(ms)} onFireAt={(x, y) => effectsCanvas?.fireAt(x, y)} />
          {/if}

          <!-- Prize snack card -->
          {#if !eventLayout && !bars && gameState.prize_snack && (phase === 'reveal' || phase === 'done')}
            <div class="prize-card">
              <div class="prize-label">🍫 Prize snack</div>
              <div class="prize-text">{gameState.prize_snack.text}</div>
              <div class="prize-meta">
                {gameState.prize_snack.random
                  ? 'picked at random — democracy failed'
                  : `${gameState.prize_snack.votes} vote${gameState.prize_snack.votes === 1 ? '' : 's'} · suggested by ${gameState.prize_snack.author_name}`}
              </div>
            </div>
          {/if}

          <!-- Give card (post-reveal, host) -->
          {#if showGiveCard && !eventLayout && !bars}
            <GiveCard game={gameState} {code} {isHost} onRefresh={() => conn.refresh()} />
          {/if}

          <!-- Restart button (host only) -->
          {#if showRestartBtn}
            <button
              class="restart-btn"
              class:armed={restartArmed}
              onclick={handleRestart}
            >
              {restartArmed ? 'Really restart? Click again to confirm' : '↺ restart game'}
            </button>
          {/if}
        </section>
      </div>
    {:else}
      <p class="muted center" style="padding: 40px;">Loading game…</p>
    {/if}
  </div>

  <!-- Mobile chat backdrop -->
  <div id="chat-backdrop" class="chat-backdrop" hidden={!chatOpen || undefined} onclick={closeChatDrawer}></div>
  <!-- Mobile chat FAB -->
  {#if canChat}
    <button
      class="chat-fab"
      aria-label="Open chat"
      onclick={openChatDrawer}
    >
      💬
      {#if gameState && gameState.chat.length > 0}
        <span class="chat-fab-dot"></span>
      {/if}
    </button>
  {/if}

  <!-- Cupboard modal -->
  {#if showCupboard && gameState}
    <Cupboard
      game={gameState}
      {code}
      open={showCupboard}
      onClose={() => (showCupboard = false)}
    />
  {/if}

  <!-- Fairness modal -->
  {#if showFairness}
    <Fairness onClose={() => (showFairness = false)} />
  {/if}

  <!-- Golden ticket payoff: lands on the winner automatically on the day -->
  {#if ticketActive && ticketOpen}
    <GoldenTicket
      mode="payoff"
      {style}
      {winnerName}
      onClose={() => (ticketOpen = false)}
      onFireConfetti={(big) => effectsCanvas?.fireConfetti(big)}
      onFireFireworks={(bursts) => effectsCanvas?.fireFireworks(bursts)}
    />
  {/if}
{/if}
