<script lang="ts">
  import type { GameStateResponse } from '../lib/types.js';
  import JoinQR from './JoinQR.svelte';
  import VoteLine from './VoteLine.svelte';
  import { TRICK_ODDS } from '../lib/trickOdds.js';
  import { currentTheme } from '../themes/client.js';

  // Some themes (Halloween) show each player's random costume instead of their initial.
  const costumes = currentTheme().costumes;

  // `joinUrl` is only passed on the host's screen: the QR sits beside the room
  // so people can scan it off the wall.
  // With `code`, the treat votes (and trick votes, on themes that have them) sit at
  // the bottom of the canvas as two slim lines, where the room is already looking.
  let {
    game,
    joinUrl = '',
    code = '',
    onRefresh,
    onOpenCupboard,
  }: {
    game: GameStateResponse;
    joinUrl?: string;
    code?: string;
    onRefresh?: () => void;
    onOpenCupboard?: () => void;
  } = $props();

  const theme = currentTheme();
  const copy = theme.copy;
  const trickWords = theme.trickOrTreat;
  const adventWords = theme.advent;

  // Advent: which doors this round opens. On a Friday or Monday two are waiting,
  // and naming them by day ("Friday's door 4 and Saturday's door 5") is what says
  // why. The pill states the doors; the line under it says what this round does,
  // or, on the host's screen, how to open both at once.
  let advent = $derived.by(() => {
    const n = game.advent_next;
    const w = adventWords;
    if (!n || !w) return null;
    const [a, b] = n.doors;
    if (!b) return { head: w.lobbyNext.replace('{door}', String(a.door)), note: game.two_winners ? w.lobbyOneForTwo : '', hint: false };
    const name = (d: { door: number; day: string }) => w.doorOfDay.replace('{day}', d.day).replace('{door}', String(d.door));
    const head = (n.waiting > 2 ? w.lobbyManyDoors.replace('{n}', String(n.waiting)) : w.lobbyTwoDoors)
      .replace('{first}', name(a))
      .replace('{second}', name(b));
    if (game.two_winners) return { head, note: w.lobbyTwoOn, hint: false };
    if (game.is_host) return { head, note: w.lobbyTwoHint, hint: true };
    return { head, note: w.lobbyTwoOff.replace('{door}', String(a.door)).replace('{next}', String(b.door)), hint: false };
  });
  let stocked = $derived(game.cupboard.filter((c) => c.stock > 0).map((c) => c.name));
  // The cupboard button's leading emoji, as a compact icon button.
  const cupboardIcon = copy['snacks.cupboardBtn'].split(' ')[0];

  function avatarColor(name: string): string {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
    const hue = ((h % 360) + 360) % 360;
    return `linear-gradient(160deg, hsl(${hue} 70% 60%), hsl(${(hue + 30) % 360} 60% 38%))`;
  }

  function avatarInitial(name: string): string {
    return (name || '?').trim().charAt(0).toUpperCase();
  }
</script>

<div class="stage-overlay lobby" class:lobby-with-qr={!!joinUrl}>
  {#if joinUrl}<JoinQR url={joinUrl} />{/if}
  <div class="lobby-room">
  <div class="overlay-headline">In the room{joinUrl ? ` · ${game.players.length}` : ''}</div>
  <div class="lobby-players">
    {#each game.players as player (player.token)}
      <div
        class="lobby-player"
        class:offline={!player.online}
        class:me={player.is_me}
        title="{player.name}{player.online ? '' : ' (offline)'}"
      >
        <div class="avatar" class:costume={costumes && !!player.costume} style="background: {avatarColor(player.name)};">
          {costumes && player.costume ? player.costume : avatarInitial(player.name)}
        </div>
        <div class="name">{player.is_me ? player.name + ' (you)' : player.name}</div>
      </div>
    {/each}
  </div>
  {#if game.players.length === 0}
    <div class="overlay-sub">Waiting for someone — anyone — to show up.</div>
  {/if}
  <!-- A host who only oversees isn't in the room list (or the draw). -->
  {#if game.host && !game.host_plays}
    <div class="lobby-host">Hosted by {game.host.is_me ? 'you' : game.host.name} · not in the draw</div>
  {/if}
    <!-- Advent calendar: the door this round opens, linked to the whole calendar. -->
    {#if advent}
      <a class="lobby-advent" href="/advent" target="_blank" rel="noreferrer">{advent.head}</a>
      {#if advent.note}<p class="lobby-advent-note" class:hint={advent.hint}>{advent.note}</p>{/if}
    {:else if game.advent_teaser}
      <!-- Before the first door, while the teaser runs (/admin): when it opens. -->
      <a class="lobby-advent" href="/advent" target="_blank" rel="noreferrer">{game.advent_teaser.lobby}</a>
    {/if}
    {#if game.spectators.length > 0}
      <div class="lobby-watchers" title="Watching, not in the draw">
        👀 Watching: {game.spectators.map((s) => (s.is_me ? `${s.name} (you)` : s.name)).join(', ')}
      </div>
    {/if}
  </div>
  {#if code}
    <div class="lobby-votes">
      <VoteLine
        kind="snack"
        {code}
        icon={copy['snacks.itemIcon'] || '🍫'}
        label={copy['snacks.title']}
        hint="Highest-voted wins the prize snack. A tie or no votes is random."
        items={game.suggestions}
        quick={stocked}
        placeholder="Tim Tams, Speculoos…"
        empty="Nothing yet. Tap + to suggest."
        readonly={game.is_spectator}
        {onRefresh}
      >
        {#snippet extra()}
          {#if onOpenCupboard}
            <button type="button" class="vline-ghost" aria-label={copy['snacks.cupboardBtn']} title={copy['snacks.cupboardBtn']} onclick={onOpenCupboard}>{cupboardIcon}</button>
          {/if}
        {/snippet}
      </VoteLine>
      {#if trickWords}
        <VoteLine
          kind="trick"
          {code}
          icon="🕷️"
          label={trickWords.title}
          hint={trickWords.hint.replace('{odds}', String(TRICK_ODDS))}
          items={game.tricks}
          placeholder={trickWords.placeholder}
          empty="Add a trick: the round needs one."
          attention={game.tricks.length === 0}
          readonly={game.is_spectator}
          {onRefresh}
        />
      {/if}
    </div>
  {/if}
</div>
