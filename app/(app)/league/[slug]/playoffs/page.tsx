import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { IconTrophy } from "@/components/icons";
import { EmptyState, Panel } from "@/components/ui";
import {
  getActiveSeason,
  getBracketNodes,
  getGames,
  getLeague,
  getTeams,
} from "@/lib/data";
import { hasPlayIn, roundName } from "@core/bracket";
import { isLeagueAdmin } from "@core/league-constants";
import {
  seriesLengthFor,
  seriesState,
  seriesSummary,
  type SeriesLength,
  type SeriesState,
} from "@core/series";
import type { BracketNodeRow, GameRow, TeamRow } from "@core/types";
import { catchUpBracket } from "../actions";
import { GenerateBracketForm, ResetBracketForm, SeriesLengthForm } from "./playoff-forms";

/** A slot's series — null until both teams are known and a game exists. The
    bracket's home side is the higher seed. Order of games doesn't matter:
    wins are a count. */
function slotSeries(
  bestOf: SeriesLength,
  high: string | null,
  low: string | null,
  slotGames: GameRow[],
): { state: SeriesState; high: string; low: string } | null {
  if (!high || !low || slotGames.length === 0) return null;
  return { state: seriesState(bestOf, high, low, slotGames), high, low };
}

export const metadata: Metadata = { title: "Playoffs" };

function NodeCard({
  node,
  seeds,
  teams,
  games,
  nodesById,
  slug,
  bestOf,
  slotGames,
}: {
  node: BracketNodeRow;
  seeds: string[];
  teams: Map<string, TeamRow>;
  games: Map<string, GameRow>;
  nodesById: Map<string, BracketNodeRow>;
  slug: string;
  bestOf: SeriesLength;
  /** Every game in this slot — one per game of its series. */
  slotGames: GameRow[];
}) {
  const resolve = (src: string): { teamId: string | null; label: string } => {
    if (src === "bye") return { teamId: null, label: "Bye" };
    if (src.startsWith("seed:")) {
      const n = parseInt(src.slice(5), 10);
      const teamId = seeds[n - 1] ?? null;
      return {
        teamId,
        label: teamId ? `(${n}) ${teams.get(teamId)?.name ?? "?"}` : `Seed ${n}`,
      };
    }
    if (src.startsWith("winner:")) {
      const prev = nodesById.get(src.slice(7));
      const teamId = prev?.winner_team_id ?? null;
      // A play-in feeds straight into this game: say which one.
      const seedsOf = prev
        ? [prev.home_source, prev.away_source].filter((x) => x.startsWith("seed:")).map((x) => x.slice(5))
        : [];
      return {
        teamId,
        label: teamId
          ? (teams.get(teamId)?.name ?? "?")
          : seedsOf.length === 2
            ? `Winner of ${seedsOf[0]} v ${seedsOf[1]}`
            : "Winner TBD",
      };
    }
    return { teamId: null, label: "TBD" };
  };

  const home = resolve(node.home_source);
  const away = resolve(node.away_source);
  const game = node.game_id ? games.get(node.game_id) : undefined;
  const series = slotSeries(bestOf, home.teamId, away.teamId, slotGames);

  const line = (side: { teamId: string | null; label: string }, score?: number) => {
    const winner = node.winner_team_id && side.teamId === node.winner_team_id;
    return (
      <div
        className={`flex items-center justify-between gap-2 rounded-control px-3 py-2 text-sm ${
          winner ? "bg-ink text-on-ink font-bold" : "bg-paper font-medium"
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {side.teamId ? (
            <span
              aria-hidden
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: teams.get(side.teamId)?.color ?? "#54749b" }}
            />
          ) : null}
          <span className="truncate">{side.label}</span>
        </span>
        {score !== undefined ? <span className="tabular">{score}</span> : null}
      </div>
    );
  };

  const when = (g: GameRow) =>
    g.status === "final" || g.status === "forfeit"
      ? "Final"
      : g.status === "live"
        ? "Live now"
        : g.scheduled_date
          ? new Date(`${g.scheduled_date}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" })
          : "Not yet scheduled";

  // In a series the card shows games won, not one game's points; the slot's
  // game_id is the game being played next, so the card links there.
  const winsFor = (teamId: string | null) =>
    !series || !teamId
      ? undefined
      : teamId === series.high
        ? series.state.highWins
        : teamId === series.low
          ? series.state.lowWins
          : undefined;

  const inner = (
    <div className="w-52 shrink-0 space-y-1.5 rounded-panel bg-paper p-2.5 sm:w-56">
      {bestOf > 1 ? (
        <>
          {line(home, winsFor(home.teamId))}
          {line(away, winsFor(away.teamId))}
          <p className="px-1 text-[11px] font-medium text-ink-faint">
            {series
              ? seriesSummary(
                  series.state,
                  teams.get(series.high)?.abbrev ?? "Higher seed",
                  teams.get(series.low)?.abbrev ?? "Lower seed",
                )
              : `Best of ${bestOf}`}
            {game && !node.winner_team_id
              ? ` · Game ${series ? series.state.played + 1 : 1}: ${when(game)}`
              : ""}
          </p>
        </>
      ) : (
        <>
          {line(home, game && game.status !== "scheduled" ? game.home_score : undefined)}
          {line(away, game && game.status !== "scheduled" ? game.away_score : undefined)}
          {game ? (
            <p className="px-1 text-[11px] font-medium text-ink-faint">{when(game)}</p>
          ) : null}
        </>
      )}
    </div>
  );

  return game ? (
    <Link href={`/league/${slug}/game/${game.id}`} className="block transition-transform hover:scale-[1.02]">
      {inner}
    </Link>
  ) : (
    inner
  );
}

export default async function PlayoffsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const league = await getLeague(slug);
  if (!league) notFound();
  const admin = isLeagueAdmin(league.role);
  const season = await getActiveSeason(league.id);

  if (!season) {
    return (
      <div className="card p-6">
        <EmptyState icon={<IconTrophy size={26} />} title="No season yet" />
      </div>
    );
  }

  // A playoff final entered by a non-admin scorekeeper can't move the bracket
  // (RLS: only admins write games and slots). An admin's visit settles it.
  if (admin) await catchUpBracket(season.id);

  const [nodes, teamList, games] = await Promise.all([
    getBracketNodes(season.id),
    getTeams(season.id),
    getGames(season.id),
  ]);
  const teams = new Map(teamList.map((t) => [t.id, t]));
  const gameById = new Map(games.map((g) => [g.id, g]));
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const seeds = (season.playoff_format as { seeds?: string[] })?.seeds ?? [];

  if (nodes.length === 0) {
    return (
      <div className="card space-y-4 p-6">
        <EmptyState
          icon={<IconTrophy size={26} />}
          title="Playoffs haven't started"
          body={
            admin
              ? "Generate the bracket when the regular season wraps — seeding comes from the standings."
              : "The bracket appears when the commissioner starts the playoffs."
          }
        />
        {admin && teamList.length >= 2 ? (
          <GenerateBracketForm
            slug={slug}
            seasonId={season.id}
            maxTeams={teamList.length}
          />
        ) : null}
      </div>
    );
  }

  const rounds = [...new Set(nodes.map((n) => n.round))].sort((a, b) => a - b);
  const maxRound = rounds[rounds.length - 1];
  const playIn = hasPlayIn(nodes);
  // Until a playoff game tips off, the bracket can still be rebuilt.
  const untouched = games.filter((g) => g.is_playoff).every((g) => g.status === "scheduled");
  const champion =
    nodes.find((n) => n.round === maxRound)?.winner_team_id ?? null;

  // Each slot's games — a best-of series puts several in one slot.
  const gamesBySlot = new Map<string, GameRow[]>();
  for (const g of games) {
    if (!g.bracket_node_id) continue;
    const list = gamesBySlot.get(g.bracket_node_id) ?? [];
    list.push(g);
    gamesBySlot.set(g.bracket_node_id, list);
  }
  const lengthOf = (round: number) => seriesLengthFor(round, season.playoff_format);

  return (
    <div className="space-y-5">
      {champion ? (
        <section className="card flex items-center justify-center gap-4 bg-ink p-8 text-center">
          <IconTrophy size={40} className="text-accent-ink" />
          <div>
            <p className="text-sm font-medium text-on-ink/60">Champions</p>
            <p className="text-3xl font-semibold tracking-tight text-on-ink">
              {teams.get(champion)?.name ?? "?"}
            </p>
          </div>
        </section>
      ) : null}

      <Panel eyebrow="Single elimination" title="Bracket">
        <div className="scroll-x -mx-1 flex gap-8 px-1 pb-2">
          {rounds.map((round) => (
            <div key={round} className="flex flex-col gap-4">
              <h3 className="text-xs font-bold uppercase tracking-wide text-ink-faint">
                {roundName(round, maxRound, playIn)}
                {lengthOf(round) > 1 ? (
                  <span className="mt-0.5 block font-medium normal-case tracking-normal">
                    Best of {lengthOf(round)}
                  </span>
                ) : null}
              </h3>
              <div className="flex flex-1 flex-col justify-around gap-4">
                {nodes
                  .filter((n) => n.round === round)
                  .map((node) => (
                    <NodeCard
                      key={node.id}
                      node={node}
                      seeds={seeds}
                      teams={teams}
                      games={gameById}
                      nodesById={nodesById}
                      slug={slug}
                      bestOf={lengthOf(round)}
                      slotGames={gamesBySlot.get(node.id) ?? []}
                    />
                  ))}
              </div>
            </div>
          ))}
        </div>
        <p className="mt-4 border-t border-rule pt-3.5 text-[12.5px] text-ink-muted">
          Winners advance automatically when playoff games go final — in a series,
          once a team has the wins it needs, and until then each final schedules
          the next game. Playoff games are scheduled from the Schedule tab like any
          other game.
        </p>
        {admin ? (
          <div className="mt-4 space-y-3 border-t border-rule pt-4">
            <div>
              <p className="text-[15px] font-semibold">Series length</p>
              <p className="max-w-[60ch] text-[14px] text-ink-body">
                Make any round a best of 3, 5 or 7. The higher seed hosts games 1, 2,
                5 and 7. You can lengthen a round even after its games are played —
                they count as the first games of the series and the next one is
                scheduled — until the next round tips off. You can&rsquo;t shorten a
                round past a win someone already has.
              </p>
            </div>
            {rounds.map((round) => {
              const roundNodes = nodes.filter((n) => n.round === round);
              const decided = roundNodes.filter((n) => n.winner_team_id && gamesBySlot.has(n.id));
              // Locked once there's nothing left to reopen: the championship is
              // decided, or a decided series' winner has started the next round.
              const nextRoundStarted = decided.some((n) =>
                nodes
                  .filter((m) => m.home_source === `winner:${n.id}` || m.away_source === `winner:${n.id}`)
                  .some((m) => (gamesBySlot.get(m.id) ?? []).some((g) => g.status !== "scheduled")),
              );
              const lockReason =
                round === maxRound && decided.length > 0
                  ? "championship decided"
                  : nextRoundStarted
                    ? "next round under way"
                    : null;
              return (
                <SeriesLengthForm
                  key={round}
                  slug={slug}
                  seasonId={season.id}
                  round={round}
                  roundLabel={roundName(round, maxRound, playIn)}
                  bestOf={lengthOf(round)}
                  lockReason={lockReason}
                />
              );
            })}
          </div>
        ) : null}
        {admin && untouched ? (
          <div className="mt-4 border-t border-rule pt-4">
            <p className="mb-3 max-w-[60ch] text-[14px] text-ink-body">
              No playoff game has started yet, so you can still rebuild the bracket — to add a
              play-in, change its size, or reseed after a late result.
            </p>
            <ResetBracketForm slug={slug} seasonId={season.id} />
          </div>
        ) : null}
      </Panel>
    </div>
  );
}
