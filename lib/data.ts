// Server-side data layer: thin, typed query helpers over Supabase.
// All reads go through RLS — these run with the signed-in user's session.

import { cache } from "react";
import { createClient } from "@/lib/supabase/server";
import { getUser } from "@/lib/auth";
import type { LeagueRole } from "@core/league-constants";
import { gamePhase, type StatPhase } from "@core/phase";
import { playInSlotIds } from "@core/bracket";
import type {
  AvailabilityRow,
  BracketNodeRow,
  ConsentRow,
  DetectedEventRow,
  DraftPickRow,
  DraftRow,
  GameEventRow,
  GameGuestRow,
  GameRow,
  LineupRow,
  NotificationRow,
  PlayerGameStatRow,
  PostRow,
  RecordingRow,
  SeasonRow,
  TeamRow,
  TeamWithRoster,
  TimeSlotRow,
  TradeRow,
  VenueRow,
  VisionJobRow,
} from "@core/types";

export interface LeagueContext {
  id: string;
  name: string;
  slug: string;
  sport: string;
  primary_color: string;
  logo_url: string | null;
  join_code: string;
  settings: {
    email_domain?: string;
    trade_approval?: "auto" | "commissioner";
    /** Leagues that don't hand out jerseys turn the numbers off entirely
        rather than leaving an empty column everywhere. Default on. */
    jersey_numbers?: boolean;
    /** The league's palette, set by a commissioner in the Console. */
    appearance?: { preset?: string; accent?: string };
  };
  is_demo: boolean;
  role: LeagueRole;
}

/** Deduped per request — safe to call from layout and page. */
export const getLeague = cache(
  async (slug: string): Promise<LeagueContext | null> => {
    const supabase = await createClient();
    const { data } = await supabase
      .from("leagues")
      .select(
        "id, name, slug, sport, primary_color, logo_url, join_code, settings, is_demo, deleted_at",
      )
      .eq("slug", slug)
      .maybeSingle();
    if (!data) return null;
    // A soft-deleted league is gone from the app until restored from the
    // dashboard's Archived section — even for the commissioner (whose RLS
    // read access exists precisely so that restore can work).
    if (data.deleted_at) return null;
    // getUser() from lib/auth, not supabase.auth.getUser(): the Supabase call
    // is a network round trip every time, and this one is on the critical
    // path of every league page. The cached version has already paid for it.
    const me = await getUser();
    if (!me) return null;
    // Must be scoped to me: RLS exposes every member of a league I am in, and
    // maybeSingle() errors on more than one row, so omitting this 404s the
    // entire league the moment it has two members.
    const { data: membership } = await supabase
      .from("league_members")
      .select("role")
      .eq("league_id", data.id)
      .eq("user_id", me.id)
      .eq("status", "active")
      .maybeSingle();
    if (!membership) return null;
    return { ...data, role: membership.role as LeagueRole } as LeagueContext;
  },
);

export interface AnnouncementRow {
  id: string;
  title: string;
  body: string;
  created_at: string;
  author_name: string | null;
}

export async function getAnnouncements(
  leagueId: string,
  limit = 5,
): Promise<AnnouncementRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("announcements")
    .select("id, title, body, created_at, author:profiles!announcements_author_profile_fkey(full_name)")
    .eq("league_id", leagueId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) {
    console.error(`getAnnouncements(${leagueId}) failed: ${error.message}`);
    return [];
  }
  return (data ?? []).map((r) => ({
    id: r.id as string,
    title: r.title as string,
    body: r.body as string,
    created_at: r.created_at as string,
    author_name:
      (r.author as unknown as { full_name: string } | null)?.full_name ?? null,
  }));
}

export const getActiveSeason = cache(
  async (leagueId: string): Promise<SeasonRow | null> => {
    const supabase = await createClient();
    const { data } = await supabase
      .from("seasons")
      .select("*")
      .eq("league_id", leagueId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    return (data as SeasonRow) ?? null;
  },
);

export const getSeason = cache(
  async (seasonId: string): Promise<SeasonRow | null> => {
    const supabase = await createClient();
    const { data } = await supabase
      .from("seasons")
      .select("*")
      .eq("id", seasonId)
      .maybeSingle();
    return (data as SeasonRow) ?? null;
  },
);

export async function getSeasons(leagueId: string): Promise<SeasonRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("seasons")
    .select("*")
    .eq("league_id", leagueId)
    .order("created_at", { ascending: false });
  return (data as SeasonRow[]) ?? [];
}

export async function getTimeSlots(leagueId: string): Promise<TimeSlotRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("time_slots")
    .select("id, label, day_of_week, start_time, end_time, kind")
    .eq("league_id", leagueId)
    .order("day_of_week")
    .order("start_time");
  return (data as TimeSlotRow[]) ?? [];
}

export async function getVenues(leagueId: string): Promise<VenueRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("venues")
    .select("id, name, splittable")
    .eq("league_id", leagueId)
    .order("created_at");
  return (data as VenueRow[]) ?? [];
}

/** League teams. External (free-text ad-hoc opponent) teams are excluded by
    default so standings, drafts, and the scheduler never see them — pass
    includeExternal for surfaces that genuinely list every team. */
export async function getTeams(
  seasonId: string,
  { includeExternal = false }: { includeExternal?: boolean } = {},
): Promise<TeamRow[]> {
  const supabase = await createClient();
  let query = supabase
    .from("teams")
    .select("id, season_id, name, abbrev, color, logo_url, captain_id, is_external")
    .eq("season_id", seasonId)
    .order("created_at");
  if (!includeExternal) query = query.eq("is_external", false);
  const { data, error } = await query;
  if (error) {
    // Everything downstream (rosters, standings, drafts) empties out when
    // this fails — never let that happen silently.
    console.error(`getTeams(${seasonId}) failed: ${error.message}`);
  }
  return (data as TeamRow[]) ?? [];
}

export async function getTeamById(teamId: string): Promise<TeamRow | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("teams")
    .select("id, season_id, name, abbrev, color, logo_url, captain_id, is_external")
    .eq("id", teamId)
    .maybeSingle();
  return (data as TeamRow) ?? null;
}

export async function getTeamsWithRosters(
  seasonId: string,
): Promise<TeamWithRoster[]> {
  const supabase = await createClient();
  const teams = await getTeams(seasonId);
  // Scoped to this season's teams — the old unscoped read fetched every
  // roster row in every league the caller could see, which was both wasteful
  // and fragile (a single failure emptied every roster in the app).
  const { data: members, error } =
    teams.length === 0
      ? { data: [], error: null }
      : await supabase
          .from("team_members")
          .select(
            "id, team_id, user_id, jersey_number, is_captain, position, lineup_role, lineup_order, left_at, profile:profiles(full_name, avatar_url)",
          )
          .in("team_id", teams.map((t) => t.id))
          .is("left_at", null);
  if (error) {
    // Surfaces in the server logs — an empty roster caused by a failed read
    // must not be indistinguishable from a genuinely empty roster.
    console.error(`getTeamsWithRosters(${seasonId}) members read failed: ${error.message}`);
  }
  const byTeam = new Map<string, TeamWithRoster>();
  for (const t of teams) byTeam.set(t.id, { ...t, roster: [] });
  for (const m of members ?? []) {
    const team = byTeam.get(m.team_id as string);
    if (!team) continue;
    const profile = m.profile as unknown as {
      full_name: string;
      avatar_url: string | null;
    } | null;
    team.roster.push({
      id: m.id as string,
      user_id: m.user_id as string,
      full_name: profile?.full_name || "Unnamed",
      avatar_url: profile?.avatar_url ?? null,
      jersey_number: (m.jersey_number as number | null) ?? null,
      is_captain: Boolean(m.is_captain),
      position: (m.position as string | null) ?? null,
      lineup_role: m.lineup_role === "starter" ? "starter" : "reserve",
      lineup_order: (m.lineup_order as number | null) ?? null,
    });
  }
  for (const t of byTeam.values()) {
    // Starters first in the captain's own order, then everyone else — the
    // roster reads as the lineup rather than as an alphabetical list.
    t.roster.sort(
      (a, b) =>
        Number(b.lineup_role === "starter") - Number(a.lineup_role === "starter") ||
        (a.lineup_order ?? 99) - (b.lineup_order ?? 99) ||
        Number(b.is_captain) - Number(a.is_captain) ||
        a.full_name.localeCompare(b.full_name),
    );
  }
  return [...byTeam.values()];
}

/**
 * Active members not on any roster this season.
 *
 * Commissioners and admins are candidates too. Running the league and
 * playing in it is the normal case at a school — the previous filter of
 * player/captain only meant the one person with the power to fill rosters
 * was the one person who could never be put on one, and there was no other
 * route to a team in the whole app. Spectators stay out: signing up to
 * watch is not signing up to play.
 */
export async function getFreeAgents(
  leagueId: string,
  seasonId: string,
): Promise<
  {
    user_id: string;
    full_name: string;
    avatar_url: string | null;
    grade: number | null;
  }[]
> {
  const supabase = await createClient();
  const [{ data: members }, rostered] = await Promise.all([
    supabase
      .from("league_members")
      .select("user_id, role, profile:profiles(full_name, avatar_url, grade)")
      .eq("league_id", leagueId)
      .eq("status", "active")
      .neq("role", "spectator"),
    getTeamsWithRosters(seasonId),
  ]);
  const taken = new Set(
    rostered.flatMap((t) => t.roster.map((r) => r.user_id)),
  );
  return (members ?? [])
    .filter((m) => !taken.has(m.user_id as string))
    .map((m) => {
      const profile = m.profile as unknown as {
        full_name: string;
        avatar_url: string | null;
        grade: number | null;
      } | null;
      return {
        user_id: m.user_id as string,
        full_name: profile?.full_name || "Unnamed",
        avatar_url: profile?.avatar_url ?? null,
        grade: profile?.grade ?? null,
      };
    })
    .sort((a, b) => a.full_name.localeCompare(b.full_name));
}

/* --------------------------------- draft --------------------------------- */

export async function getDraft(seasonId: string): Promise<DraftRow | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("drafts")
    .select("*")
    .eq("season_id", seasonId)
    .maybeSingle();
  return (data as DraftRow) ?? null;
}

export async function getDraftPicks(draftId: string): Promise<DraftPickRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("draft_picks")
    .select("pick_no, round, team_id, user_id, auto_picked, profile:profiles(full_name)")
    .eq("draft_id", draftId)
    .order("pick_no");
  return (data ?? []).map((p) => ({
    pick_no: p.pick_no as number,
    round: p.round as number,
    team_id: p.team_id as string,
    user_id: p.user_id as string,
    auto_picked: Boolean(p.auto_picked),
    full_name:
      (p.profile as unknown as { full_name: string } | null)?.full_name ||
      "Unnamed",
  }));
}

export async function getDraftQueue(
  draftId: string,
  teamId: string,
): Promise<{ id: string; user_id: string; rank: number; full_name: string }[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("draft_queues")
    .select("id, user_id, rank, profile:profiles(full_name)")
    .eq("draft_id", draftId)
    .eq("team_id", teamId)
    .order("rank");
  return (data ?? []).map((q) => ({
    id: q.id as string,
    user_id: q.user_id as string,
    rank: q.rank as number,
    full_name:
      (q.profile as unknown as { full_name: string } | null)?.full_name ||
      "Unnamed",
  }));
}

/* ------------------------------ availability ------------------------------ */

export async function getSeasonAvailability(
  seasonId: string,
): Promise<AvailabilityRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("availability")
    .select("user_id, time_slot_id, status")
    .eq("season_id", seasonId);
  return (data as AvailabilityRow[]) ?? [];
}

export async function getMyAvailability(
  seasonId: string,
  userId: string,
): Promise<AvailabilityRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("availability")
    .select("user_id, time_slot_id, status")
    .eq("season_id", seasonId)
    .eq("user_id", userId);
  return (data as AvailabilityRow[]) ?? [];
}

/* --------------------------------- games --------------------------------- */

const GAME_SELECT = `id, season_id, week, home_team_id, away_team_id, venue_id,
  time_slot_id, scheduled_date, status, home_score, away_score, period,
  clock_ms, scorekeeper_id, is_playoff, is_adhoc, counts_for_standings,
  rules_override, bracket_node_id,
  home_team:teams!games_home_team_id_fkey(name, abbrev, color),
  away_team:teams!games_away_team_id_fkey(name, abbrev, color),
  time_slot:time_slots(label), venue:venues(name)`;

export async function getGames(seasonId: string): Promise<GameRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("games")
    .select(GAME_SELECT)
    .eq("season_id", seasonId)
    .order("week")
    .order("scheduled_date");
  return (data as unknown as GameRow[]) ?? [];
}

export async function getGame(gameId: string): Promise<GameRow | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("games")
    .select(GAME_SELECT)
    .eq("id", gameId)
    .maybeSingle();
  return (data as unknown as GameRow) ?? null;
}

export async function getGameEvents(gameId: string): Promise<GameEventRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("game_events")
    .select(
      "id, seq, period, clock_ms, team_id, user_id, guest_id, type, value, related_user_id, related_guest_id, voided, client_uuid",
    )
    .eq("game_id", gameId)
    .order("seq");
  // Merge the player keys: the pure stat/replay logic treats them as opaque,
  // so guest events flow through box scores and the console unchanged.
  // Writers split them back apart (recordEvent payloads from the console).
  return (
    (data as (GameEventRow & { related_guest_id: string | null })[]) ?? []
  ).map((e) => ({
    ...e,
    user_id: e.user_id ?? e.guest_id,
    related_user_id: e.related_user_id ?? e.related_guest_id,
  }));
}

export async function getGameGuests(gameId: string): Promise<GameGuestRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("game_guests")
    .select("id, game_id, team_id, display_name")
    .eq("game_id", gameId)
    .order("created_at");
  return (data as GameGuestRow[]) ?? [];
}

/** A league member playing for one side in one game, from another team or
    from none. Backed by an approved sub_requests row. */
export interface GameSub {
  requestId: string;
  teamId: string;
  userId: string;
  name: string;
  /** Their own team this season, for the "Sub · from …" label. */
  fromTeam: string | null;
  /** The commissioner's call: does this game count toward their season? */
  counts: boolean;
}

/** Approved subs for a game — the scorekeeper's direct adds and anything
    approved through the ask-and-approve flow alike, since both mean the same
    thing: this person plays for this side today. */
export async function getGameSubs(gameId: string, seasonId: string): Promise<GameSub[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("sub_requests")
    .select("id, team_id, fill_user_id, counts_toward_stats, fill:profiles!sub_requests_fill_user_id_fkey(full_name)")
    .eq("game_id", gameId)
    .eq("status", "approved")
    .not("fill_user_id", "is", null)
    .order("created_at");
  if (error) {
    console.error(`getGameSubs(${gameId}) failed: ${error.message}`);
    return [];
  }
  const rows = data ?? [];
  if (rows.length === 0) return [];
  const homeTeamOf = await rosterTeamByUser(
    seasonId,
    rows.map((r) => r.fill_user_id as string),
  );
  return rows.map((r) => ({
    requestId: r.id as string,
    teamId: r.team_id as string,
    userId: r.fill_user_id as string,
    name: (r.fill as unknown as { full_name: string } | null)?.full_name || "Unnamed",
    fromTeam: homeTeamOf.get(r.fill_user_id as string)?.name ?? null,
    counts: r.counts_toward_stats !== false,
  }));
}

/** Where each of these people is rostered this season. */
async function rosterTeamByUser(
  seasonId: string,
  userIds: string[],
): Promise<Map<string, { id: string; name: string }>> {
  const out = new Map<string, { id: string; name: string }>();
  if (userIds.length === 0) return out;
  const supabase = await createClient();
  const { data } = await supabase
    .from("team_members")
    .select("user_id, team:teams!inner(id, name, season_id)")
    .in("user_id", userIds)
    .is("left_at", null)
    .eq("team.season_id", seasonId);
  for (const row of data ?? []) {
    const t = row.team as unknown as { id: string; name: string } | null;
    if (t) out.set(row.user_id as string, { id: t.id, name: t.name });
  }
  return out;
}

export interface SubCandidate {
  userId: string;
  name: string;
  /** Null for someone in the league who isn't on any roster. */
  teamName: string | null;
}

/** Everyone who could sub into this game: active league members who play,
    minus both sides' rosters. Spectators signed up to watch. */
export async function getSubCandidates(
  leagueId: string,
  seasonId: string,
  sides: [string, string],
): Promise<SubCandidate[]> {
  const supabase = await createClient();
  const [{ data: members }, teams] = await Promise.all([
    supabase
      .from("league_members")
      .select("user_id, profile:profiles(full_name)")
      .eq("league_id", leagueId)
      .eq("status", "active")
      .neq("role", "spectator"),
    getTeamsWithRosters(seasonId),
  ]);
  const teamOf = new Map<string, string>();
  const inGame = new Set<string>();
  for (const t of teams) {
    for (const r of t.roster) {
      teamOf.set(r.user_id, t.name);
      if (sides.includes(t.id)) inGame.add(r.user_id);
    }
  }
  return (members ?? [])
    .filter((m) => !inGame.has(m.user_id as string))
    .map((m) => ({
      userId: m.user_id as string,
      name: (m.profile as unknown as { full_name: string } | null)?.full_name || "Unnamed",
      teamName: teamOf.get(m.user_id as string) ?? null,
    }))
    .sort(
      (a, b) =>
        (a.teamName ?? "~").localeCompare(b.teamName ?? "~") || a.name.localeCompare(b.name),
    );
}

export async function getLineups(gameId: string): Promise<LineupRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("lineup_states")
    .select("seq, team_id, on_court")
    .eq("game_id", gameId)
    .order("seq");
  return (data as LineupRow[]) ?? [];
}

/* --------------------------------- stats --------------------------------- */

/**
 * Every player's stat lines for one phase of the season. Regular season by
 * default: leaders, team pages, awards and the overview are all about the
 * regular season. Playoffs are a separate book that is never added into it,
 * and the play-in counts toward neither (see core/phase).
 */
export async function getSeasonPlayerStats(
  seasonId: string,
  phase: StatPhase = "regular",
): Promise<
  (PlayerGameStatRow & { user_id: string; avatar_url: string | null })[]
> {
  const supabase = await createClient();
  const [{ data: games }, nodes] = await Promise.all([
    supabase
      .from("games")
      .select("id, is_playoff, bracket_node_id")
      .eq("season_id", seasonId)
      .eq("is_playoff", phase === "playoffs")
      .in("status", ["final", "forfeit"]),
    phase === "playoffs" ? getBracketNodes(seasonId) : Promise.resolve([]),
  ]);
  const playIn = playInSlotIds(nodes);
  const ids = (games ?? [])
    .filter(
      (g) =>
        gamePhase(
          { is_playoff: g.is_playoff as boolean, bracket_node_id: g.bracket_node_id as string | null },
          playIn,
        ) === phase,
    )
    .map((g) => g.id as string);
  if (ids.length === 0) return [];
  const { data } = await supabase
    .from("player_game_stats")
    .select("*, profile:profiles(full_name, avatar_url)")
    .in("game_id", ids)
    // guest lines belong to one game only — they have no season identity
    .not("user_id", "is", null);
  return (data ?? []).map((r) => {
    const profile = r.profile as unknown as {
      full_name: string;
      avatar_url: string | null;
    } | null;
    return {
      ...(r as unknown as PlayerGameStatRow & { user_id: string }),
      full_name: profile?.full_name || "Unnamed",
      avatar_url: profile?.avatar_url ?? null,
    };
  });
}

export type PlayerLogRow = PlayerGameStatRow & {
  game: GameRow;
  /** Set when they played this game as a sub for another team. `counts`
      false means the commissioner kept it out of their season numbers. */
  sub: { counts: boolean } | null;
};

/**
 * Every game a player has a line in this season, sub games included.
 *
 * A sub whose game doesn't count has their line stored under the sub
 * request's id, not their user id — that is what keeps it out of every
 * season total. It still belongs on their own game log, marked, so it is
 * fetched back here by that id; callers leave it out of the averages.
 */
export async function getPlayerGameLog(
  seasonId: string,
  userId: string,
): Promise<PlayerLogRow[]> {
  const supabase = await createClient();
  const games = await getGames(seasonId);
  const byId = new Map(games.map((g) => [g.id, g]));
  const gameIds = games.map((g) => g.id);
  const { data: subs } = await supabase
    .from("sub_requests")
    .select("id, game_id, counts_toward_stats")
    .eq("fill_user_id", userId)
    .eq("status", "approved")
    .in("game_id", gameIds);
  const subByGame = new Map(
    (subs ?? []).map((s) => [s.game_id as string, { counts: s.counts_toward_stats !== false }]),
  );
  const uncountedIds = (subs ?? [])
    .filter((s) => s.counts_toward_stats === false)
    .map((s) => s.id as string);

  const [{ data: own }, { data: uncounted }] = await Promise.all([
    supabase.from("player_game_stats").select("*").eq("user_id", userId).in("game_id", gameIds),
    uncountedIds.length
      ? supabase.from("player_game_stats").select("*").in("guest_id", uncountedIds)
      : Promise.resolve({ data: [] }),
  ]);
  return ([...(own ?? []), ...(uncounted ?? [])] as unknown as PlayerGameStatRow[])
    .map((r) => ({ ...r, game: byId.get(r.game_id)!, sub: subByGame.get(r.game_id) ?? null }))
    .filter((r) => r.game)
    .sort((a, b) => (a.game.week ?? 0) - (b.game.week ?? 0));
}

/* --------------------------------- trades --------------------------------- */

export async function getTrades(seasonId: string): Promise<TradeRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("trades")
    .select(
      "id, season_id, from_team_id, to_team_id, status, proposed_by, note, created_at, items:trade_items(user_id, from_team_id, to_team_id, profile:profiles(full_name))",
    )
    .eq("season_id", seasonId)
    .order("created_at", { ascending: false });
  return (data ?? []).map((t) => ({
    ...(t as unknown as Omit<TradeRow, "items">),
    items: ((t.items as unknown[]) ?? []).map((raw) => {
      const it = raw as {
        user_id: string;
        from_team_id: string;
        to_team_id: string;
        profile: { full_name: string } | null;
      };
      return {
        user_id: it.user_id,
        from_team_id: it.from_team_id,
        to_team_id: it.to_team_id,
        full_name: it.profile?.full_name || "Unnamed",
      };
    }),
  }));
}

/**
 * How many trades are still waiting on somebody. Head-only count so the
 * sidebar badge costs a number rather than every trade's items.
 */
export const getOpenTradeCount = cache(
  async (seasonId: string): Promise<number> => {
    const supabase = await createClient();
    const { count } = await supabase
      .from("trades")
      .select("id", { count: "exact", head: true })
      .eq("season_id", seasonId)
      .in("status", ["proposed", "accepted"]);
    return count ?? 0;
  },
);

/* ---------------------------------- feed ---------------------------------- */

export async function getPosts(leagueId: string, limit = 20): Promise<PostRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("posts")
    .select("id, kind, body, created_at, team_id, author:profiles(full_name)")
    .eq("league_id", leagueId)
    .order("created_at", { ascending: false })
    .limit(limit);
  return (data ?? []).map((p) => ({
    id: p.id as string,
    kind: p.kind as PostRow["kind"],
    body: p.body as string,
    created_at: p.created_at as string,
    team_id: (p.team_id as string | null) ?? null,
    author_name:
      (p.author as unknown as { full_name: string } | null)?.full_name ?? null,
  }));
}

/* ------------------------------ notifications ------------------------------ */

export async function getNotifications(limit = 50): Promise<NotificationRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("notifications")
    .select("id, category, title, body, link, read_at, created_at")
    .order("created_at", { ascending: false })
    .limit(limit);
  return (data as NotificationRow[]) ?? [];
}

export const getUnreadCount = cache(async (): Promise<number> => {
  const supabase = await createClient();
  const { count } = await supabase
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .is("read_at", null);
  return count ?? 0;
});

/* -------------------------------- playoffs -------------------------------- */

export async function getBracketNodes(
  seasonId: string,
): Promise<BracketNodeRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("bracket_nodes")
    .select("id, round, position, home_source, away_source, game_id, winner_team_id")
    .eq("season_id", seasonId)
    .order("round")
    .order("position");
  return (data as BracketNodeRow[]) ?? [];
}

/* ---------------------------------- rules ---------------------------------- */

export interface RuleFileRow {
  id: string;
  name: string;
  storage_path: string;
  size_bytes: number;
  created_at: string;
  /** The one document shown on the page as the league's rule sheet. */
  is_primary: boolean;
}

export async function getLeagueRules(leagueId: string): Promise<string> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("league_rules")
    .select("content")
    .eq("league_id", leagueId)
    .maybeSingle();
  return (data?.content as string) ?? "";
}

export async function getRuleFiles(leagueId: string): Promise<RuleFileRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("rule_files")
    .select("id, name, storage_path, size_bytes, created_at, is_primary")
    .eq("league_id", leagueId)
    .order("is_primary", { ascending: false })
    .order("created_at", { ascending: false });
  return (data as RuleFileRow[]) ?? [];
}

/* -------------------------------- standings -------------------------------- */

import { computeStandings, oneOnOnesFrom } from "@core/standings";
import type { StandingsDisplayRow } from "@/components/standings-table";

export async function getSeasonStandings(seasonId: string): Promise<{
  rows: StandingsDisplayRow[];
  explanations: string[];
  /** Groups still level after the games — each needs a captains' 1v1. */
  needsOneOnOne: string[][];
}> {
  const supabase = await createClient();
  const [teams, games, { data: season }] = await Promise.all([
    getTeams(seasonId), // external ad-hoc opponents excluded by default
    getGames(seasonId),
    supabase.from("seasons").select("rules").eq("id", seasonId).maybeSingle(),
  ]);
  const regular = games.filter((g) => !g.is_playoff && g.counts_for_standings);
  const { standings, explanations, needsOneOnOne } = computeStandings(
    teams.map((t) => t.id),
    regular,
    { oneOnOnes: oneOnOnesFrom(season?.rules) },
  );
  const byId = new Map(teams.map((t) => [t.id, t]));
  return {
    rows: standings.map((s) => ({
      ...s,
      name: byId.get(s.teamId)?.name ?? "Unknown",
      abbrev: byId.get(s.teamId)?.abbrev ?? "?",
      color: byId.get(s.teamId)?.color ?? "#54749b",
    })),
    explanations,
    needsOneOnOne,
  };
}

/* ---------------------------- league lifecycle ---------------------------- */

export interface LeagueFootprint {
  teams: number;
  members: number;
  games: number;
  statLines: number;
  trades: number;
  bracketNodes: number;
}

/** What a delete would destroy — shown in the danger zone so the
    commissioner sees the scale before typing the league name. */
export async function getLeagueFootprint(
  leagueId: string,
): Promise<LeagueFootprint> {
  const supabase = await createClient();
  const { data: seasonRows } = await supabase
    .from("seasons")
    .select("id")
    .eq("league_id", leagueId);
  const seasonIds = (seasonRows ?? []).map((s) => s.id as string);
  const zero = Promise.resolve({ count: 0 });
  const bySeason = (table: string) =>
    seasonIds.length === 0
      ? zero
      : supabase
          .from(table)
          .select("id", { count: "exact", head: true })
          .in("season_id", seasonIds);

  const gameIds =
    seasonIds.length === 0
      ? []
      : ((
          await supabase.from("games").select("id").in("season_id", seasonIds)
        ).data ?? []).map((g) => g.id as string);

  const [teams, members, games, statLines, trades, bracketNodes] =
    await Promise.all([
      bySeason("teams"),
      supabase
        .from("league_members")
        .select("id", { count: "exact", head: true })
        .eq("league_id", leagueId)
        .eq("status", "active"),
      bySeason("games"),
      gameIds.length === 0
        ? zero
        : supabase
            .from("player_game_stats")
            .select("id", { count: "exact", head: true })
            .in("game_id", gameIds),
      bySeason("trades"),
      bySeason("bracket_nodes"),
    ]);
  return {
    teams: teams.count ?? 0,
    members: members.count ?? 0,
    games: games.count ?? 0,
    statLines: statLines.count ?? 0,
    trades: trades.count ?? 0,
    bracketNodes: bracketNodes.count ?? 0,
  };
}

/* -------------------------------- dashboard -------------------------------- */

export interface MyTeamRow {
  team_id: string;
  team_name: string;
  team_color: string;
  season_id: string;
  season_name: string;
  league_slug: string;
  league_name: string;
}

// cache(): the dashboard and getMyNextGame both need this — one query, not two.
export const getMyTeams = cache(async (userId: string): Promise<MyTeamRow[]> => {
  const supabase = await createClient();
  const { data } = await supabase
    .from("team_members")
    .select(
      "team:teams(id, name, color, season:seasons(id, name, status, league:leagues(slug, name)))",
    )
    .eq("user_id", userId)
    .is("left_at", null);
  return (data ?? [])
    .map((row) => {
      const team = row.team as unknown as {
        id: string;
        name: string;
        color: string;
        season: {
          id: string;
          name: string;
          status: string;
          league: { slug: string; name: string } | null;
        } | null;
      } | null;
      if (!team?.season?.league) return null;
      return {
        team_id: team.id,
        team_name: team.name,
        team_color: team.color,
        season_id: team.season.id,
        season_name: team.season.name,
        league_slug: team.season.league.slug,
        league_name: team.season.league.name,
      };
    })
    .filter((r): r is MyTeamRow => r !== null);
});

export async function getMyNextGame(
  userId: string,
): Promise<(GameRow & { league_slug: string }) | null> {
  const myTeams = await getMyTeams(userId);
  if (myTeams.length === 0) return null;
  const supabase = await createClient();
  const teamIds = myTeams.map((t) => t.team_id);
  const { data } = await supabase
    .from("games")
    .select(GAME_SELECT)
    .in("status", ["scheduled", "live"])
    .or(
      `home_team_id.in.(${teamIds.join(",")}),away_team_id.in.(${teamIds.join(",")})`,
    )
    .order("scheduled_date", { ascending: true, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  const game = data as unknown as GameRow;
  const seasonTeam = myTeams.find(
    (t) => t.team_id === game.home_team_id || t.team_id === game.away_team_id,
  );
  return { ...game, league_slug: seasonTeam?.league_slug ?? "" };
}

export async function getMyLastStatLine(
  userId: string,
): Promise<(PlayerGameStatRow & { game: GameRow | null }) | null> {
  const supabase = await createClient();
  // The game comes back embedded rather than through a second getGame()
  // call — the two queries were sequential, so this halves the wait on the
  // dashboard's slowest card.
  const { data } = await supabase
    .from("player_game_stats")
    .select(`*, game:games(${GAME_SELECT})`)
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  const { game, ...row } = data as unknown as PlayerGameStatRow & {
    game: GameRow | null;
  };
  return { ...row, game: game ?? null };
}

/* ------------------------------ subs & polls -------------------------------
   Everything the sub-request and scheduling-poll surfaces read. Kept here
   with the rest of the query layer so RLS stays the only place access is
   decided. */

export interface SubRequestRow {
  id: string;
  game_id: string;
  team_id: string;
  team_name: string;
  requested_by: string;
  absent_user_id: string | null;
  absent_name: string | null;
  fill_user_id: string | null;
  fill_name: string | null;
  scope: "team" | "league";
  status: "open" | "proposed" | "approved" | "declined" | "cancelled";
  note: string;
  decision_note: string;
  created_at: string;
}

export async function getSubRequests(gameId: string): Promise<SubRequestRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("sub_requests")
    .select(
      "id, game_id, team_id, requested_by, absent_user_id, fill_user_id, scope, status, note, decision_note, created_at, team:teams(name), absent:profiles!sub_requests_absent_user_id_fkey(full_name), fill:profiles!sub_requests_fill_user_id_fkey(full_name)",
    )
    .eq("game_id", gameId)
    .order("created_at", { ascending: false });
  if (error) {
    console.error(`getSubRequests(${gameId}) failed: ${error.message}`);
    return [];
  }
  return (data ?? []).map((r) => ({
    id: r.id as string,
    game_id: r.game_id as string,
    team_id: r.team_id as string,
    team_name: (r.team as unknown as { name: string } | null)?.name ?? "—",
    requested_by: r.requested_by as string,
    absent_user_id: (r.absent_user_id as string | null) ?? null,
    absent_name:
      (r.absent as unknown as { full_name: string } | null)?.full_name ?? null,
    fill_user_id: (r.fill_user_id as string | null) ?? null,
    fill_name: (r.fill as unknown as { full_name: string } | null)?.full_name ?? null,
    scope: r.scope as SubRequestRow["scope"],
    status: r.status as SubRequestRow["status"],
    note: (r.note as string) ?? "",
    decision_note: (r.decision_note as string) ?? "",
    created_at: r.created_at as string,
  }));
}

export async function getGameAbsences(
  gameId: string,
): Promise<{ user_id: string; team_id: string; reason: string; full_name: string }[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("game_absences")
    .select("user_id, team_id, reason, profile:profiles(full_name)")
    .eq("game_id", gameId);
  return (data ?? []).map((a) => ({
    user_id: a.user_id as string,
    team_id: a.team_id as string,
    reason: (a.reason as string) ?? "",
    full_name:
      (a.profile as unknown as { full_name: string } | null)?.full_name ?? "Unnamed",
  }));
}

export interface PollOptionRow {
  id: string;
  scheduled_date: string;
  time_slot_id: string | null;
  slot_label: string | null;
  venue_id: string | null;
  venue_name: string | null;
  yes: number;
  maybe: number;
  no: number;
  myVote: "yes" | "maybe" | "no" | null;
}

export interface SchedulePollRow {
  id: string;
  season_id: string;
  game_id: string | null;
  home_team_id: string;
  away_team_id: string;
  home_team_name: string;
  away_team_name: string;
  title: string;
  status: "open" | "locked" | "cancelled";
  closes_at: string | null;
  locked_option_id: string | null;
  created_at: string;
  options: PollOptionRow[];
}

/** Open and recently locked polls for a season, with live vote counts. */
export async function getSchedulePolls(
  seasonId: string,
): Promise<SchedulePollRow[]> {
  const supabase = await createClient();
  const [{ data: polls, error }, me] = await Promise.all([
    supabase
      .from("schedule_polls")
      .select(
        "id, season_id, game_id, home_team_id, away_team_id, title, status, closes_at, locked_option_id, created_at, home:teams!schedule_polls_home_team_id_fkey(name), away:teams!schedule_polls_away_team_id_fkey(name), options:schedule_poll_options(id, scheduled_date, time_slot_id, venue_id, slot:time_slots(label), venue:venues(name))",
      )
      .eq("season_id", seasonId)
      .neq("status", "cancelled")
      .order("created_at", { ascending: false }),
    getUser(),
  ]);
  if (error) {
    console.error(`getSchedulePolls(${seasonId}) failed: ${error.message}`);
    return [];
  }

  const optionIds = (polls ?? []).flatMap((p) =>
    ((p.options as unknown[]) ?? []).map((o) => (o as { id: string }).id),
  );
  const { data: votes } =
    optionIds.length === 0
      ? { data: [] }
      : await supabase
          .from("schedule_poll_votes")
          .select("option_id, user_id, vote")
          .in("option_id", optionIds);

  const tally = new Map<string, { yes: number; maybe: number; no: number }>();
  const mine = new Map<string, "yes" | "maybe" | "no">();
  const meId = me?.id;
  for (const v of votes ?? []) {
    const bucket = tally.get(v.option_id as string) ?? { yes: 0, maybe: 0, no: 0 };
    bucket[v.vote as "yes" | "maybe" | "no"] += 1;
    tally.set(v.option_id as string, bucket);
    if (meId && v.user_id === meId) {
      mine.set(v.option_id as string, v.vote as "yes" | "maybe" | "no");
    }
  }

  return (polls ?? []).map((p) => ({
    id: p.id as string,
    season_id: p.season_id as string,
    game_id: (p.game_id as string | null) ?? null,
    home_team_id: p.home_team_id as string,
    away_team_id: p.away_team_id as string,
    home_team_name: (p.home as unknown as { name: string } | null)?.name ?? "Home",
    away_team_name: (p.away as unknown as { name: string } | null)?.name ?? "Away",
    title: (p.title as string) ?? "",
    status: p.status as SchedulePollRow["status"],
    closes_at: (p.closes_at as string | null) ?? null,
    locked_option_id: (p.locked_option_id as string | null) ?? null,
    created_at: p.created_at as string,
    options: (((p.options as unknown[]) ?? []) as Record<string, unknown>[])
      .map((o) => {
        const counts = tally.get(o.id as string) ?? { yes: 0, maybe: 0, no: 0 };
        return {
          id: o.id as string,
          scheduled_date: o.scheduled_date as string,
          time_slot_id: (o.time_slot_id as string | null) ?? null,
          slot_label:
            (o.slot as unknown as { label: string } | null)?.label ?? null,
          venue_id: (o.venue_id as string | null) ?? null,
          venue_name: (o.venue as unknown as { name: string } | null)?.name ?? null,
          ...counts,
          myVote: mine.get(o.id as string) ?? null,
        };
      })
      .sort((a, b) => a.scheduled_date.localeCompare(b.scheduled_date)),
  }));
}

/* --------------------------- recaps and awards ---------------------------- */

export interface GameRecapRow {
  headline: string;
  body: string;
  source: string;
  created_at: string;
}

export async function getGameRecap(gameId: string): Promise<GameRecapRow | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("game_recaps")
    .select("headline, body, source, created_at")
    .eq("game_id", gameId)
    .maybeSingle();
  return (data as GameRecapRow) ?? null;
}

export interface WeeklyAwardRow {
  week: number;
  user_id: string | null;
  team_id: string | null;
  full_name: string;
  team_name: string;
  headline: string;
  blurb: string;
  stat_line: Record<string, number>;
  source: string;
}

/** The most recent Player of the Week card for a season. */
export async function getLatestAward(
  seasonId: string,
): Promise<WeeklyAwardRow | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("weekly_awards")
    .select(
      "week, user_id, team_id, headline, blurb, stat_line, source, profile:profiles(full_name), team:teams(name)",
    )
    .eq("season_id", seasonId)
    .eq("category", "player_of_the_week")
    .order("week", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  return {
    week: data.week as number,
    user_id: (data.user_id as string | null) ?? null,
    team_id: (data.team_id as string | null) ?? null,
    full_name:
      (data.profile as unknown as { full_name: string } | null)?.full_name ??
      "Unnamed player",
    team_name: (data.team as unknown as { name: string } | null)?.name ?? "—",
    headline: (data.headline as string) ?? "",
    blurb: (data.blurb as string) ?? "",
    stat_line: (data.stat_line as Record<string, number>) ?? {},
    source: (data.source as string) ?? "",
  };
}
/* ------------------------------------------------------------------ vision --
   Film is admin-only at the RLS layer, so these return empty for everyone
   else rather than needing a role check at the call site. */

export interface RecordingWithGame extends RecordingRow {
  game?: {
    id: string;
    week: number;
    scheduled_date: string | null;
    status: string;
    home_team_id: string;
    away_team_id: string;
  };
}

/** Every recording in the league, newest first. Walks seasons → games →
    recordings rather than a three-deep PostgREST filter: two extra round
    trips, one obvious query. */
export async function getLeagueRecordings(
  leagueId: string,
): Promise<RecordingWithGame[]> {
  const supabase = await createClient();
  const { data: seasons } = await supabase
    .from("seasons")
    .select("id")
    .eq("league_id", leagueId);
  const seasonIds = (seasons ?? []).map((s) => s.id as string);
  if (seasonIds.length === 0) return [];

  const { data: games } = await supabase
    .from("games")
    .select("id, week, scheduled_date, status, home_team_id, away_team_id")
    .in("season_id", seasonIds);
  const gameById = new Map((games ?? []).map((g) => [g.id as string, g]));
  if (gameById.size === 0) return [];

  const { data } = await supabase
    .from("recordings")
    .select("*")
    .in("game_id", [...gameById.keys()])
    .order("created_at", { ascending: false });

  return ((data as unknown as RecordingRow[]) ?? []).map((r) => ({
    ...r,
    game: gameById.get(r.game_id) as RecordingWithGame["game"],
  }));
}

export async function getGameRecordings(gameId: string): Promise<RecordingRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("recordings")
    .select("*")
    .eq("game_id", gameId)
    .order("created_at", { ascending: false });
  return (data as unknown as RecordingRow[]) ?? [];
}

export async function getRecording(id: string): Promise<RecordingRow | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("recordings")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  return (data as unknown as RecordingRow) ?? null;
}

export async function getDetectedEvents(
  recordingId: string,
): Promise<DetectedEventRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("detected_events")
    .select("*")
    .eq("recording_id", recordingId)
    .order("ts_ms", { ascending: true });
  return (data as unknown as DetectedEventRow[]) ?? [];
}

export async function getVisionJob(
  recordingId: string,
): Promise<VisionJobRow | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("vision_jobs")
    .select("*")
    .eq("recording_id", recordingId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as unknown as VisionJobRow) ?? null;
}

/** Consent rows for the league, joined to names for the roster table. */
export async function getConsents(leagueId: string): Promise<ConsentRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("consents")
    .select("*, profile:profiles(full_name)")
    .eq("league_id", leagueId);
  return ((data as unknown as (ConsentRow & { profile?: { full_name: string } | null })[]) ?? []).map(
    (c) => ({ ...c, full_name: c.profile?.full_name || "Unnamed" }),
  );
}

/** Players on this game's two rosters who have no unrevoked consent row.
    The same query the database gate raises on, so the UI can name the fix
    before the admin hits the wall. */
export async function getMissingConsents(
  recordingId: string,
): Promise<{ user_id: string; full_name: string }[]> {
  const supabase = await createClient();
  const { data } = await supabase.rpc("missing_consents", {
    p_recording: recordingId,
  });
  return (data as { user_id: string; full_name: string }[]) ?? [];
}

/** Short-lived signed URL for a private film object. Null when the file is
    gone — retention deletes the blob and keeps the row. */
export async function getFilmUrl(
  storagePath: string | null,
  expiresIn = 60 * 60,
): Promise<string | null> {
  if (!storagePath) return null;
  const supabase = await createClient();
  const { data } = await supabase.storage
    .from("film")
    .createSignedUrl(storagePath, expiresIn);
  return data?.signedUrl ?? null;
}

/** Every reviewed scanner call in the league — the training set. Confirmed
    rows teach made-versus-missed; confirmed-versus-rejected teaches what
    counts as a shot at all (see shotModelFromRows in @core/vision).
    Admin-only via RLS, like every other detected_events read. */
export async function getLeagueReviewedShots(
  leagueId: string,
): Promise<{ type: string; status: string; source: string; payload: Record<string, unknown> | null }[]> {
  const supabase = await createClient();
  const { data: seasons } = await supabase
    .from("seasons")
    .select("id")
    .eq("league_id", leagueId);
  const seasonIds = (seasons ?? []).map((s) => s.id as string);
  if (seasonIds.length === 0) return [];

  const { data: games } = await supabase
    .from("games")
    .select("id")
    .in("season_id", seasonIds);
  const gameIds = (games ?? []).map((g) => g.id as string);
  if (gameIds.length === 0) return [];

  const { data } = await supabase
    .from("detected_events")
    .select("type, status, source, payload")
    .in("game_id", gameIds)
    .in("status", ["confirmed", "rejected"])
    .eq("source", "model");
  return (
    (data as { type: string; status: string; source: string; payload: Record<string, unknown> | null }[]) ?? []
  );
}
