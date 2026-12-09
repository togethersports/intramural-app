import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { IconChart } from "@/components/icons";
import { Avatar, EmptyState, Meter, Panel } from "@/components/ui";
import {
  getActiveSeason,
  getLeague,
  getSeasonPlayerStats,
  getTeamsWithRosters,
} from "@/lib/data";
import { PHASES, parsePhase, phaseLabel, type StatPhase } from "@core/phase";
import {
  aggregateLines,
  perGame,
  type SeasonTotals,
} from "@core/stats";
import { SeasonTable } from "./season-table";

/** Regular season | Playoffs. Links, not state: the view is shareable and
    renders on the server. */
function PhaseSwitch({ slug, phase }: { slug: string; phase: StatPhase }) {
  return (
    <nav aria-label="Season phase" className="flex gap-1 rounded-full bg-surface p-1.5 sm:w-fit">
      {PHASES.map((p) => {
        const active = p.value === phase;
        return (
          <Link
            key={p.value}
            href={
              p.value === "regular"
                ? `/league/${slug}/stats`
                : `/league/${slug}/stats?phase=${p.value}`
            }
            aria-current={active ? "page" : undefined}
            className={
              active
                ? "inline-flex min-h-11 flex-1 items-center justify-center rounded-full bg-ink px-5 text-sm font-semibold text-on-ink sm:flex-none"
                : "inline-flex min-h-11 flex-1 items-center justify-center rounded-full px-5 text-[15px] font-medium text-ink-body transition-colors hover:bg-rule hover:text-ink sm:flex-none"
            }
          >
            {p.label}
          </Link>
        );
      })}
    </nav>
  );
}

export const metadata: Metadata = { title: "Stats" };

interface PlayerSeason {
  userId: string;
  name: string;
  avatarUrl: string | null;
  teamName: string;
  teamColor: string;
  totals: SeasonTotals;
}

export default async function StatsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ phase?: string | string[] }>;
}) {
  const { slug } = await params;
  const phase = parsePhase((await searchParams).phase);
  const league = await getLeague(slug);
  if (!league) notFound();
  const season = await getActiveSeason(league.id);
  if (!season) {
    return (
      <div className="card p-6">
        <EmptyState icon={<IconChart size={26} />} title="No season yet" />
      </div>
    );
  }

  const [rows, teams] = await Promise.all([
    getSeasonPlayerStats(season.id, phase),
    getTeamsWithRosters(season.id),
  ]);
  const teamById = new Map(teams.map((t) => [t.id, t]));
  // A player's team is the one they're rostered on — not the team on their
  // first stat line, which after a sub appearance could be someone else's.
  const rosterTeam = new Map<string, string>();
  for (const t of teams) for (const r of t.roster) rosterTeam.set(r.user_id, t.id);

  const byPlayer = new Map<
    string,
    { name: string; avatarUrl: string | null; teamId: string; lines: typeof rows }
  >();
  for (const r of rows) {
    if (!byPlayer.has(r.user_id))
      byPlayer.set(r.user_id, {
        name: r.full_name ?? "Unnamed",
        avatarUrl: r.avatar_url ?? null,
        teamId: rosterTeam.get(r.user_id) ?? r.team_id,
        lines: [],
      });
    byPlayer.get(r.user_id)!.lines.push(r);
  }
  const players: PlayerSeason[] = [...byPlayer.entries()].map(
    ([userId, { name, avatarUrl, teamId, lines }]) => ({
      userId,
      name,
      avatarUrl,
      teamName: teamById.get(teamId)?.name ?? "—",
      teamColor: teamById.get(teamId)?.color ?? "#54749b",
      totals: aggregateLines(lines),
    }),
  );

  if (players.length === 0) {
    return (
      <div className="space-y-5">
        <PhaseSwitch slug={slug} phase={phase} />
        <div className="card p-6">
          <EmptyState
            icon={<IconChart size={26} />}
            title={phase === "playoffs" ? "No playoff stats yet" : "No stats yet"}
            body={
              phase === "playoffs"
                ? "Playoff leaders fill in after the first playoff game goes final. They are kept apart from the regular season, and the play-in counts toward neither."
                : "Leaderboards fill in after the first tracked game goes final."
            }
          />
        </div>
      </div>
    );
  }

  const categories: {
    key: string;
    label: string;
    value: (p: PlayerSeason) => number;
    fmt: (v: number) => string;
  }[] = [
    { key: "ppg", label: "Points", value: (p) => perGame(p.totals.pts, p.totals.games), fmt: (v) => v.toFixed(1) },
    { key: "rpg", label: "Rebounds", value: (p) => perGame(p.totals.reb, p.totals.games), fmt: (v) => v.toFixed(1) },
    { key: "apg", label: "Assists", value: (p) => perGame(p.totals.ast, p.totals.games), fmt: (v) => v.toFixed(1) },
    { key: "spg", label: "Steals", value: (p) => perGame(p.totals.stl, p.totals.games), fmt: (v) => v.toFixed(1) },
    { key: "bpg", label: "Blocks", value: (p) => perGame(p.totals.blk, p.totals.games), fmt: (v) => v.toFixed(1) },
    { key: "3pm", label: "Threes made", value: (p) => perGame(p.totals.tpm, p.totals.games), fmt: (v) => v.toFixed(1) },
  ];

  return (
    <div className="space-y-5">
      <PhaseSwitch slug={slug} phase={phase} />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {categories.map((cat) => {
          const top = [...players]
            .filter((p) => cat.value(p) >= 0)
            .sort((a, b) => cat.value(b) - cat.value(a))
            .slice(0, 5);
          const max = top.length > 0 ? cat.value(top[0]) : 0;
          return (
            <Panel
              key={cat.key}
              eyebrow={phase === "playoffs" ? "Playoff leaders" : "Leaders"}
              title={cat.label}
            >
              <ol className="space-y-2.5">
                {top.map((p) => (
                  <li key={p.userId}>
                    <Link
                      href={`/league/${slug}/player/${p.userId}`}
                      className="flex items-center gap-2.5 hover:underline"
                    >
                      <Avatar name={p.name} src={p.avatarUrl} size={26} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold leading-tight">
                          {p.name}
                        </span>
                        <Meter
                          value={max > 0 ? cat.value(p) : 0}
                          max={max || 1}
                          className="mt-1 h-1.5"
                        />
                      </span>
                      <span className="num text-lg">
                        {cat.fmt(cat.value(p))}
                      </span>
                    </Link>
                  </li>
                ))}
              </ol>
            </Panel>
          );
        })}
      </div>

      <Panel eyebrow="Full stats" title={phaseLabel(phase)} flush>
        <SeasonTable
          // A new phase is a new table: remount so it opens on that phase's
          // default view instead of keeping the other tab's toggle.
          key={phase}
          defaultMode={phase === "playoffs" ? "avg" : "totals"}
          slug={slug}
          rows={players.map((p) => ({
            userId: p.userId,
            name: p.name,
            teamName: p.teamName,
            teamColor: p.teamColor,
            totals: p.totals,
          }))}
        />
      </Panel>
    </div>
  );
}
