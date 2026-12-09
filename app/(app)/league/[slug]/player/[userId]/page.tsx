import { notFound } from "next/navigation";
import { Avatar, StatTile, Panel } from "@/components/ui";
import {
  getActiveSeason,
  getLeague,
  getBracketNodes,
  getPlayerGameLog,
  getTeamsWithRosters,
  type PlayerLogRow,
} from "@/lib/data";
import { createClient } from "@/lib/supabase/server";
import { playInSlotIds } from "@core/bracket";
import { splitByPhase } from "@core/phase";
import { aggregateLines, perGame, twosMade, type SeasonTotals } from "@core/stats";

/** One book of a player's games — regular season or playoffs. */
function GameLogTable({ rows }: { rows: PlayerLogRow[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-ink-faint">
            <th className="py-1.5 pr-2 font-medium">Game</th>
            {["PTS", "REB", "AST", "STL", "BLK", "PF", "2PM", "3PM", "FTM", "+/−"].map((h) => (
              <th key={h} className="tabular px-2 py-1.5 text-right font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const opponentIsHome = r.game.away_team_id === r.team_id;
            const opponent = opponentIsHome ? r.game.home_team?.name : r.game.away_team?.name;
            const playedFor = opponentIsHome ? r.game.away_team?.name : r.game.home_team?.name;
            const uncounted = r.sub?.counts === false;
            return (
              <tr
                key={r.game_id}
                className={`border-t border-rule ${uncounted ? "text-ink-muted" : ""}`}
              >
                <td className="py-2.5 pr-2 font-medium">
                  {r.game.is_playoff ? "" : `Wk ${r.game.week} · `}
                  {opponentIsHome ? "@" : "vs"} {opponent ?? "?"}
                  {r.sub ? (
                    <span className="mt-0.5 block text-xs font-medium text-ink-faint">
                      Sub for {playedFor ?? "another team"}
                      {uncounted ? " · not counted" : ""}
                    </span>
                  ) : null}
                </td>
                <td className="tabular px-2 py-2.5 text-right font-semibold">{r.pts}</td>
                <td className="tabular px-2 py-2.5 text-right">{r.reb}</td>
                <td className="tabular px-2 py-2.5 text-right">{r.ast}</td>
                <td className="tabular px-2 py-2.5 text-right">{r.stl}</td>
                <td className="tabular px-2 py-2.5 text-right">{r.blk}</td>
                <td className="tabular px-2 py-2.5 text-right">{r.pf}</td>
                <td className="tabular px-2 py-2.5 text-right">{twosMade(r)}</td>
                <td className="tabular px-2 py-2.5 text-right">{r.tpm}</td>
                <td className="tabular px-2 py-2.5 text-right">{r.ftm}</td>
                <td className="tabular px-2 py-2.5 text-right">
                  {r.plus_minus > 0 ? `+${r.plus_minus}` : r.plus_minus}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Per-game averages, one row per book (regular season, playoffs). +/− is
    the running total, as everywhere else in the app. */
function AveragesTable({ rows }: { rows: { label: string; totals: SeasonTotals }[] }) {
  const avg = (n: number, games: number) => perGame(n, games).toFixed(1);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-ink-faint">
            <th className="py-1.5 pr-2 font-medium"> </th>
            {["GP", "PTS", "REB", "AST", "STL", "BLK", "2PM", "3PM", "FTM", "+/−"].map((h) => (
              <th key={h} className="tabular px-2 py-1.5 text-right font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ label, totals: t }) => (
            <tr key={label} className="border-t border-rule">
              <td className="py-2.5 pr-2 font-semibold whitespace-nowrap">{label}</td>
              <td className="tabular px-2 py-2.5 text-right">{t.games}</td>
              <td className="tabular px-2 py-2.5 text-right font-semibold">{avg(t.pts, t.games)}</td>
              <td className="tabular px-2 py-2.5 text-right">{avg(t.reb, t.games)}</td>
              <td className="tabular px-2 py-2.5 text-right">{avg(t.ast, t.games)}</td>
              <td className="tabular px-2 py-2.5 text-right">{avg(t.stl, t.games)}</td>
              <td className="tabular px-2 py-2.5 text-right">{avg(t.blk, t.games)}</td>
              <td className="tabular px-2 py-2.5 text-right">{avg(twosMade(t), t.games)}</td>
              <td className="tabular px-2 py-2.5 text-right">{avg(t.tpm, t.games)}</td>
              <td className="tabular px-2 py-2.5 text-right">{avg(t.ftm, t.games)}</td>
              <td className="tabular px-2 py-2.5 text-right">
                {t.plus_minus > 0 ? `+${t.plus_minus}` : t.plus_minus}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function PlayerPage({
  params,
}: {
  params: Promise<{ slug: string; userId: string }>;
}) {
  const { slug, userId } = await params;
  const league = await getLeague(slug);
  if (!league) notFound();
  const season = await getActiveSeason(league.id);

  const supabase = await createClient();
  const { data: profile } = await supabase
    .from("profiles")
    .select("full_name, avatar_url, grade, positions")
    .eq("id", userId)
    .maybeSingle();
  if (!profile) notFound();

  const [log, bracket] = season
    ? await Promise.all([getPlayerGameLog(season.id, userId), getBracketNodes(season.id)])
    : [[], []];
  // Three books, never added together: the regular season (the headline
  // numbers), the playoffs, and the play-in — which counts toward neither
  // average and only appears on its own log.
  const books = splitByPhase(log, playInSlotIds(bracket));
  // A sub game the commissioner chose not to count stays on the log, marked,
  // but out of every total and average.
  const counted = (rows: PlayerLogRow[]) => rows.filter((r) => r.sub?.counts !== false);
  const totals = aggregateLines(counted(books.regular));
  const playoffTotals = aggregateLines(counted(books.playoffs));
  const teams = season ? await getTeamsWithRosters(season.id) : [];
  const myTeam = teams.find((t) => t.roster.some((r) => r.user_id === userId));

  return (
    <div className="space-y-5">
      <section className="card flex flex-wrap items-center gap-4 p-6">
        <Avatar
          name={profile.full_name || "?"}
          src={profile.avatar_url as string | null}
          size={64}
        />
        <div className="min-w-0 flex-1">
          <h2 className="text-2xl font-semibold tracking-tight">
            {profile.full_name || "Unnamed player"}
          </h2>
          <p className="text-sm text-ink-body">
            {myTeam ? myTeam.name : "Free agent"}
            {profile.grade ? ` · Grade ${profile.grade}` : ""}
            {(profile.positions as string[] | null)?.length
              ? ` · ${(profile.positions as string[]).join(" / ")}`
              : ""}
          </p>
        </div>
        {totals.games > 0 ? (
          <div className="flex gap-4 text-center">
            {[
              [perGame(totals.pts, totals.games).toFixed(1), "PPG"],
              [perGame(totals.reb, totals.games).toFixed(1), "RPG"],
              [perGame(totals.ast, totals.games).toFixed(1), "APG"],
            ].map(([v, label]) => (
              <div key={label}>
                <p className="num text-3xl">{v}</p>
                <p className="text-xs font-medium text-ink-faint">{label}</p>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {totals.games > 0 ? (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <StatTile label="Games" value={totals.games} />
          <StatTile label="3PM" value={totals.tpm} />
          <StatTile label="FTM" value={totals.ftm} />
          <StatTile
            label="+/−"
            value={totals.plus_minus > 0 ? `+${totals.plus_minus}` : totals.plus_minus}
          />
        </div>
      ) : null}

      {totals.games > 0 || playoffTotals.games > 0 ? (
        <Panel eyebrow="Per game" title="Averages">
          <AveragesTable
            rows={[
              { label: "Regular season", totals },
              { label: "Playoffs", totals: playoffTotals },
            ].filter((r) => r.totals.games > 0)}
          />
          {playoffTotals.games > 0 || books.playin.length > 0 ? (
            <p className="mt-3 text-[12.5px] text-ink-muted">
              Regular season and playoffs are kept apart — the numbers up top are
              regular season only. The play-in counts toward neither.
            </p>
          ) : null}
        </Panel>
      ) : null}

      <Panel
        eyebrow={
          books.playoffs.length > 0 || books.playin.length > 0 ? "Regular season" : "Every game"
        }
        title="Game log"
      >
        {books.regular.length === 0 ? (
          <p className="text-sm text-ink-faint">
            No regular-season games recorded{season ? "" : " — no active season"}.
          </p>
        ) : (
          <>
            <GameLogTable rows={books.regular} />
            {log.some((r) => r.sub?.counts === false) ? (
              <p className="mt-3 text-[12.5px] text-ink-muted">
                Games marked “not counted” were played as a sub and are left out of the totals
                and averages above.
              </p>
            ) : null}
          </>
        )}
      </Panel>

      {books.playoffs.length > 0 ? (
        <Panel eyebrow="Playoffs" title="Playoff game log">
          <GameLogTable rows={books.playoffs} />
        </Panel>
      ) : null}

      {books.playin.length > 0 ? (
        <Panel eyebrow="Not in any average" title="Play-in">
          <GameLogTable rows={books.playin} />
        </Panel>
      ) : null}
    </div>
  );
}
