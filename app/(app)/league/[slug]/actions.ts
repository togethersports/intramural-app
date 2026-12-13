"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getGame, getGameEvents, getGameGuests, getLineups, getSeasonAvailability, getTeams, getTeamsWithRosters } from "@/lib/data";
import { computeBoxScore } from "@core/stats";
import { generateSchedule, slotDateFor } from "@core/scheduler";
import {
  computeStandings,
  deleteBlockedReason,
  oneOnOnesFrom,
  withOneOnOne,
} from "@core/standings";
import { buildBracket, maxPlayIn } from "@core/bracket";
import {
  canChangeSeriesLength,
  isSeriesLength,
  seriesLengthFor,
  seriesState,
  withSeriesLength,
  type SeriesGame,
} from "@core/series";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { generateGameRecap } from "@/lib/ai/recap";
import { postAnnouncement as fanOutAnnouncement } from "@/lib/announce";
import { isPushConfigured, sendPush } from "@/lib/notify/apns";
import { removeUploadedImage, uploadImage } from "@/lib/uploads";
import { isLeagueAdmin, isValidPosition } from "@core/league-constants";
import type { LeagueRole } from "@core/league-constants";
import { normalizeHex } from "@core/theme";

export type ActionState = { error: string | null; notice?: string | null };

const NOT_CONFIGURED = "Backend not configured — see /setup.";

function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? "").trim();
}

function revalidateLeague(slug: string) {
  revalidatePath(`/league/${slug}`, "layout");
}

/* --------------------------------- console --------------------------------- */

/** Buzz only the caller's own devices, and say exactly what happened.
 *
 * Push has three silent failure modes — no device registered, no APNs key on
 * the server, a token Apple has retired — and none of them surface anywhere
 * a commissioner looks. This is the one-tap answer: it reads the caller's
 * own device rows (own-row RLS, no RPC needed), sends, and reports the
 * distinction. It never touches anyone else's phone. */
export async function sendTestPush(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const slug = str(formData, "slug");
  const supabase = await createClient();
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return { error: "Not signed in" };

  const { data: devices, error } = await supabase
    .from("device_tokens")
    .select("token, bundle_id")
    .eq("user_id", userRes.user.id)
    .is("invalidated_at", null);
  if (error) return { error: error.message };
  if (!devices || devices.length === 0) {
    return {
      error:
        "No device is registered for your account. Open the Intramural app on your iPhone, sign in, and allow notifications — then try again.",
    };
  }
  if (!isPushConfigured()) {
    return {
      error: `Found ${devices.length} registered device${devices.length === 1 ? "" : "s"}, but the server has no APNs key. Set APNS_KEY_P8, APNS_KEY_ID and APNS_TEAM_ID in Vercel, redeploy, then try again.`,
    };
  }

  let delivered = 0;
  let detail = "";
  for (const d of devices) {
    const r = await sendPush({
      to: d.token,
      topic: d.bundle_id,
      title: "Intramural",
      body: "Test notification — push is working.",
      path: `/league/${slug}`,
    });
    if (r.result.ok && !r.result.skipped) delivered += 1;
    else detail = r.result.detail;
  }

  return delivered > 0
    ? {
        error: null,
        notice: `Sent to ${delivered} of ${devices.length} device${devices.length === 1 ? "" : "s"}. It should appear on your phone within a few seconds.`,
      }
    : { error: `Apple refused the send: ${detail || "no detail returned."}` };
}

/** Post an announcement: one RPC writes it and files every member's inbox
    notification atomically; the fan-out then pushes to registered devices.
    The admin check lives in the RPC, so this action carries no authority of
    its own. */
export async function announceLeague(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const slug = str(formData, "slug");
  const title = str(formData, "title");
  const body = str(formData, "body");
  if (!title) return { error: "Give the announcement a title." };

  const supabase = await createClient();
  const { data: league } = await supabase
    .from("leagues")
    .select("id, name")
    .eq("slug", slug)
    .maybeSingle();
  if (!league) return { error: "League not found." };

  const result = await fanOutAnnouncement(supabase, {
    leagueId: league.id,
    leagueSlug: slug,
    leagueName: league.name,
    title,
    body,
  });
  if (result.error) return { error: result.error };
  revalidateLeague(slug);
  const pushed =
    result.delivered > 0
      ? ` Buzzed ${result.delivered} device${result.delivered === 1 ? "" : "s"}.`
      : result.devices > 0
        ? " Devices are registered but push isn't configured yet — inboxes still got it."
        : " No devices registered yet — it's in everyone's inbox.";
  return { error: null, notice: `Announcement posted.${pushed}` };
}

/** The whole settings blob, so a partial write can be merged into it. */
async function readLeagueSettings(slug: string) {
  const supabase = await createClient();
  const { data } = await supabase
    .from("leagues")
    .select("id, settings, logo_url")
    .eq("slug", slug)
    .maybeSingle();
  return {
    id: (data?.id as string | undefined) ?? null,
    settings: (data?.settings as Record<string, unknown> | null) ?? {},
    logoUrl: (data?.logo_url as string | null) ?? null,
  };
}

export async function updateLeagueSettings(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const slug = str(formData, "slug");
  const name = str(formData, "name");
  if (!name) return { error: "Give the league a name — it can't be blank." };

  const supabase = await createClient();
  // Merge rather than replace: appearance lives in the same blob, and
  // overwriting it here silently reset every league's palette.
  const { settings } = await readLeagueSettings(slug);
  const { error } = await supabase
    .from("leagues")
    .update({
      name,
      primary_color: str(formData, "color") || undefined,
      settings: {
        ...settings,
        email_domain: str(formData, "email_domain") || undefined,
        trade_approval:
          str(formData, "trade_approval") === "auto" ? "auto" : "commissioner",
        jersey_numbers: formData.get("jersey_numbers") === "on",
      },
    })
    .eq("slug", slug);
  if (error) return { error: error.message };
  revalidateLeague(slug);
  return { error: null, notice: "Settings saved." };
}

/** The league crest. Commissioners and admins, any time. */
export async function updateLeagueLogo(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const slug = str(formData, "slug");
  const { id, logoUrl } = await readLeagueSettings(slug);
  if (!id) return { error: "League not found." };

  const supabase = await createClient();

  if (str(formData, "intent") === "remove") {
    const { error } = await supabase
      .from("leagues")
      .update({ logo_url: null })
      .eq("id", id);
    if (error) return { error: error.message };
    await removeUploadedImage("badges", logoUrl);
    revalidateLeague(slug);
    return { error: null, notice: "Logo removed." };
  }

  const file = formData.get("logo");
  if (!(file instanceof File)) return { error: "Choose an image first." };
  const uploaded = await uploadImage("badges", id, "league", file);
  if (uploaded.error) return { error: uploaded.error };

  const { error } = await supabase
    .from("leagues")
    .update({ logo_url: uploaded.url })
    .eq("id", id);
  if (error) {
    await removeUploadedImage("badges", uploaded.url);
    return { error: error.message };
  }
  await removeUploadedImage("badges", logoUrl);
  revalidateLeague(slug);
  return { error: null, notice: "Logo updated." };
}

/** The palette everyone in the league sees, unless they override it. */
export async function updateLeagueAppearance(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const slug = str(formData, "slug");
  const preset = str(formData, "preset");
  if (preset !== "court" && preset !== "sideline") {
    return { error: "Pick one of the two themes." };
  }
  const accent = normalizeHex(str(formData, "accent"));
  if (!accent) {
    return { error: "Give the accent as a hex colour, like #FF5C48." };
  }

  const { settings } = await readLeagueSettings(slug);
  const supabase = await createClient();
  const { error } = await supabase
    .from("leagues")
    .update({ settings: { ...settings, appearance: { preset, accent } } })
    .eq("slug", slug);
  if (error) return { error: error.message };
  revalidateLeague(slug);
  return { error: null, notice: "League colours updated for everyone." };
}

export async function createSeason(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const slug = str(formData, "slug");
  const leagueId = str(formData, "league_id");
  const name = str(formData, "name");
  const startsOn = str(formData, "starts_on");
  const numWeeks = parseInt(str(formData, "num_weeks") || "6", 10);
  if (!name || !startsOn) return { error: "Name and start date are required." };
  const ends = new Date(`${startsOn}T00:00:00Z`);
  ends.setUTCDate(ends.getUTCDate() + numWeeks * 7 + 21); // regular season + playoff margin
  const supabase = await createClient();
  const { error } = await supabase.from("seasons").insert({
    league_id: leagueId,
    name,
    starts_on: startsOn,
    ends_on: ends.toISOString().slice(0, 10),
    num_weeks: numWeeks,
    rules: {
      roster_min: parseInt(str(formData, "roster_min") || "4", 10),
      roster_max: parseInt(str(formData, "roster_max") || "10", 10),
      min_players_per_slot: parseInt(str(formData, "min_players") || "4", 10),
      max_games_per_team_per_week: parseInt(str(formData, "max_games_week") || "1", 10),
      matchups_per_pair: parseInt(str(formData, "matchups_per_pair") || "1", 10),
    },
  });
  if (error) return { error: error.message };
  revalidateLeague(slug);
  return { error: null, notice: "Season created." };
}

export async function setSeasonStatus(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase
    .from("seasons")
    .update({ status: str(formData, "status") })
    .eq("id", str(formData, "season_id"));
  revalidateLeague(str(formData, "slug"));
}

export async function addTimeSlot(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase.from("time_slots").insert({
    league_id: str(formData, "league_id"),
    label: str(formData, "label"),
    day_of_week: parseInt(str(formData, "day_of_week"), 10),
    start_time: str(formData, "start_time"),
    end_time: str(formData, "end_time"),
    kind: str(formData, "kind") || "lunch",
  });
  if (error) return { error: error.message };
  revalidateLeague(str(formData, "slug"));
  return { error: null };
}

export async function deleteTimeSlot(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.from("time_slots").delete().eq("id", str(formData, "slot_id"));
  revalidateLeague(str(formData, "slug"));
}

export async function addVenue(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase.from("venues").insert({
    league_id: str(formData, "league_id"),
    name: str(formData, "name"),
    splittable: formData.get("splittable") === "on",
  });
  if (error) return { error: error.message };
  revalidateLeague(str(formData, "slug"));
  return { error: null };
}

export async function deleteVenue(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.from("venues").delete().eq("id", str(formData, "venue_id"));
  revalidateLeague(str(formData, "slug"));
}

/* ---------------------------------- teams ---------------------------------- */

export async function createTeam(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const name = str(formData, "name");
  if (name.length < 2) return { error: "Team name is too short." };
  const captainId = str(formData, "captain_id");
  const supabase = await createClient();
  const { data: team, error } = await supabase
    .from("teams")
    .insert({
      season_id: str(formData, "season_id"),
      name,
      abbrev: str(formData, "abbrev") || name.slice(0, 3).toUpperCase(),
      color: str(formData, "color") || "#54749b",
      captain_id: captainId || null,
    })
    .select("id")
    .single();
  if (error) return { error: error.message };
  if (captainId && team) {
    // `teams.captain_id` is set with the team above and is the whole record
    // of captaincy. There used to be a matching league_members role stamped
    // here, guarded with `.eq("role", "player")` so it would not clobber an
    // admin — which meant naming an admin as captain quietly did nothing.
    await supabase.from("team_members").insert({
      team_id: team.id,
      user_id: captainId,
      is_captain: true,
    });
  }
  revalidateLeague(str(formData, "slug"));
  return { error: null };
}

export async function deleteTeam(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.from("teams").delete().eq("id", str(formData, "team_id"));
  revalidateLeague(str(formData, "slug"));
}

export async function addPlayerToTeam(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.from("team_members").insert({
    team_id: str(formData, "team_id"),
    user_id: str(formData, "user_id"),
  });
  revalidateLeague(str(formData, "slug"));
}

export async function removeFromTeam(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase
    .from("team_members")
    .update({ left_at: new Date().toISOString() })
    .eq("id", str(formData, "member_id"));
  revalidateLeague(str(formData, "slug"));
}

export async function setJersey(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const n = parseInt(str(formData, "jersey_number"), 10);
  const supabase = await createClient();
  await supabase
    .from("team_members")
    .update({ jersey_number: Number.isFinite(n) ? n : null })
    .eq("id", str(formData, "member_id"));
  revalidateLeague(str(formData, "slug"));
}

/* ------------------------- team identity & lineups -------------------------
   These are the captain's own surface. RLS decides who may write (migration
   0014 grants a captain update rights on their own team and its roster
   rows); the actions themselves stay thin so there is exactly one place
   where "who is allowed" is answered. */

export async function updateTeamCard(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const teamId = str(formData, "team_id");
  const name = str(formData, "name");
  if (name.length < 2) {
    return { error: "Team names need at least two characters." };
  }
  const abbrev = (str(formData, "abbrev") || name.slice(0, 3))
    .toUpperCase()
    .slice(0, 3);

  const supabase = await createClient();
  const { error } = await supabase
    .from("teams")
    .update({ name: name.slice(0, 40), abbrev, color: str(formData, "color") || undefined })
    .eq("id", teamId);
  if (error) {
    return {
      error: `${error.message}. Only the team's captain or a commissioner can rename it.`,
    };
  }
  revalidateLeague(str(formData, "slug"));
  return { error: null, notice: "Team card saved." };
}

export async function updateTeamBadge(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const teamId = str(formData, "team_id");
  const leagueId = str(formData, "league_id");

  const supabase = await createClient();
  const { data: team } = await supabase
    .from("teams")
    .select("logo_url")
    .eq("id", teamId)
    .maybeSingle();
  const previous = (team?.logo_url as string | null) ?? null;

  if (str(formData, "intent") === "remove") {
    const { error } = await supabase
      .from("teams")
      .update({ logo_url: null })
      .eq("id", teamId);
    if (error) return { error: error.message };
    await removeUploadedImage("badges", previous);
    revalidateLeague(str(formData, "slug"));
    return { error: null, notice: "Badge removed." };
  }

  const file = formData.get("badge");
  if (!(file instanceof File)) return { error: "Choose an image first." };
  // Filed under the league so one storage policy covers every team in it.
  const uploaded = await uploadImage("badges", leagueId, `team-${teamId}`, file);
  if (uploaded.error) return { error: uploaded.error };

  const { error } = await supabase
    .from("teams")
    .update({ logo_url: uploaded.url })
    .eq("id", teamId);
  if (error) {
    await removeUploadedImage("badges", uploaded.url);
    return { error: error.message };
  }
  await removeUploadedImage("badges", previous);
  revalidateLeague(str(formData, "slug"));
  return { error: null, notice: "Badge updated." };
}

/**
 * The whole roster in one submit: each player's position, jersey, and
 * whether they start. Saved together because a lineup is a shape — five
 * starters — and saving one row at a time lets a captain leave it invalid.
 */
export async function updateLineup(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const teamId = str(formData, "team_id");
  const sport = str(formData, "sport") || "basketball";
  const memberIds = formData.getAll("member_id").map((m) => String(m));

  const supabase = await createClient();
  const starters = new Set(
    formData.getAll("starter").map((s) => String(s)),
  );

  let order = 0;
  for (const memberId of memberIds) {
    const isStarter = starters.has(memberId);
    const position = str(formData, `position:${memberId}`);
    const jersey = Number.parseInt(str(formData, `jersey:${memberId}`), 10);
    if (isStarter) order += 1;
    const { error } = await supabase
      .from("team_members")
      .update({
        lineup_role: isStarter ? "starter" : "reserve",
        lineup_order: isStarter ? order : null,
        position: position && isValidPosition(sport, position) ? position : null,
        jersey_number:
          Number.isFinite(jersey) && jersey >= 0 && jersey <= 99 ? jersey : null,
      })
      .eq("id", memberId)
      .eq("team_id", teamId);
    if (error) {
      return {
        error: `${error.message}. Only this team's captain or a commissioner can set the lineup.`,
      };
    }
  }

  revalidateLeague(str(formData, "slug"));
  return {
    error: null,
    notice: `Lineup saved — ${starters.size} starting, ${
      memberIds.length - starters.size
    } in reserve.`,
  };
}

/* -------------------------------- the sub pool ------------------------------
   A player putting their own hand up to fill in for any team that is short.
   Separate from availability, which is about which periods they are free —
   this is about whether they want the call at all. */

export async function setSubAvailability(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return;
  const available = str(formData, "available") === "1";
  await supabase
    .from("league_members")
    .update({
      sub_available: available,
      sub_note: available ? str(formData, "note").slice(0, 140) || null : null,
    })
    .eq("league_id", str(formData, "league_id"))
    .eq("user_id", userRes.user.id);
  revalidateLeague(str(formData, "slug"));
}

/* ------------------------------ player status -------------------------------
   "Can I play at all right now" — injured, away, or fine. Distinct from the
   availability grid (which periods am I free) and from the sub pool (will I
   fill in for others). A captain reads this before building a lineup, which
   is why it lives on the league membership rather than on the profile: a
   torn ankle is true in every league, but "away" usually isn't. */

export async function setPlayerStatus(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return;

  const status = str(formData, "player_status");
  if (!["available", "injured", "away"].includes(status)) return;
  const until = str(formData, "status_until");

  await supabase
    .from("league_members")
    .update({
      player_status: status,
      status_note: status === "available" ? null : str(formData, "status_note").slice(0, 140) || null,
      status_until: status === "available" || !until ? null : until,
    })
    .eq("league_id", str(formData, "league_id"))
    .eq("user_id", userRes.user.id);

  revalidateLeague(str(formData, "slug"));
}

/* ---------------------------------- draft ---------------------------------- */

export async function createDraft(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const seasonId = str(formData, "season_id");
  const teams = await getTeams(seasonId);
  if (teams.length < 2) return { error: "Create at least two teams first." };
  const supabase = await createClient();
  const { error } = await supabase.from("drafts").insert({
    season_id: seasonId,
    format: str(formData, "format") === "linear" ? "linear" : "snake",
    pick_seconds: parseInt(str(formData, "pick_seconds") || "60", 10),
    rounds: parseInt(str(formData, "rounds") || "5", 10),
    pick_order: teams.map((t) => t.id),
  });
  if (error) return { error: error.message };
  await supabase
    .from("seasons")
    .update({ status: "draft" })
    .eq("id", seasonId)
    .eq("status", "setup");
  revalidateLeague(str(formData, "slug"));
  return { error: null };
}

export async function setDraftStatus(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const status = str(formData, "status");
  if (!["live", "paused", "setup"].includes(status)) return;
  const supabase = await createClient();
  await supabase
    .from("drafts")
    .update({ status, last_pick_at: status === "live" ? new Date().toISOString() : undefined })
    .eq("id", str(formData, "draft_id"));
  revalidateLeague(str(formData, "slug"));
}

export async function makePickAction(
  draftId: string,
  userId: string,
  slug: string,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase.rpc("make_pick", {
    p_draft: draftId,
    p_user: userId,
  });
  if (error) return { error: error.message };
  revalidateLeague(slug);
  return { error: null };
}

export async function autoPickAction(
  draftId: string,
  slug: string,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase.rpc("auto_pick", { p_draft: draftId });
  if (error) return { error: error.message };
  revalidateLeague(slug);
  return { error: null };
}

export async function undoPickAction(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.rpc("undo_last_pick", { p_draft: str(formData, "draft_id") });
  revalidateLeague(str(formData, "slug"));
}

export async function queueAdd(
  draftId: string,
  teamId: string,
  userId: string,
  rank: number,
  slug: string,
) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.from("draft_queues").upsert(
    { draft_id: draftId, team_id: teamId, user_id: userId, rank },
    { onConflict: "draft_id,team_id,user_id" },
  );
  revalidateLeague(slug);
}

export async function queueRemove(queueId: string, slug: string) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.from("draft_queues").delete().eq("id", queueId);
  revalidateLeague(slug);
}

/* ------------------------------- availability ------------------------------- */

export async function setAvailability(
  seasonId: string,
  timeSlotId: string,
  status: "yes" | "maybe" | "no",
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return { error: "Not signed in" };
  const { error } = await supabase.from("availability").upsert(
    {
      user_id: userRes.user.id,
      season_id: seasonId,
      time_slot_id: timeSlotId,
      status,
    },
    { onConflict: "user_id,season_id,time_slot_id" },
  );
  return { error: error?.message ?? null };
}

export async function nudgeAvailability(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const seasonId = str(formData, "season_id");
  const leagueId = str(formData, "league_id");
  const slug = str(formData, "slug");
  const supabase = await createClient();
  const [{ data: members }, submitted] = await Promise.all([
    supabase
      .from("league_members")
      .select("user_id")
      .eq("league_id", leagueId)
      .eq("status", "active")
      .neq("role", "spectator"),
    getSeasonAvailability(seasonId),
  ]);
  const done = new Set(submitted.map((a) => a.user_id));
  const missing = (members ?? [])
    .map((m) => m.user_id as string)
    .filter((u) => !done.has(u));
  if (missing.length > 0) {
    await supabase.from("notifications").insert(
      missing.map((user_id) => ({
        user_id,
        league_id: leagueId,
        category: "availability_nudge",
        title: "Fill out your availability",
        body: "Your captain needs to know when you can play.",
        link: `/league/${slug}/availability`,
      })),
    );
  }
}

/* -------------------------------- scheduling -------------------------------- */

export async function generateScheduleAction(
  _prev: ActionState & { conflicts?: { matchup: string; reason: string }[] },
  formData: FormData,
): Promise<ActionState & { conflicts?: { matchup: string; reason: string }[] }> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const seasonId = str(formData, "season_id");
  const slug = str(formData, "slug");
  const leagueId = str(formData, "league_id");
  const supabase = await createClient();

  const [{ data: seasonRow }, teams, availability] = await Promise.all([
    supabase.from("seasons").select("*").eq("id", seasonId).single(),
    getTeamsWithRosters(seasonId),
    getSeasonAvailability(seasonId),
  ]);
  if (!seasonRow) return { error: "Season not found." };
  const [{ data: slotRows }, { data: venueRows }] = await Promise.all([
    supabase.from("time_slots").select("*").eq("league_id", leagueId),
    supabase.from("venues").select("*").eq("league_id", leagueId),
  ]);
  const slots = (slotRows ?? []).map((s) => ({
    id: s.id as string,
    dayOfWeek: s.day_of_week as number,
    label: s.label as string,
  }));
  const venues = (venueRows ?? []).map((v) => ({
    id: v.id as string,
    splittable: Boolean(v.splittable),
  }));
  if (teams.length < 2) return { error: "Need at least two teams." };
  if (slots.length === 0) return { error: "Define time slots in the console first." };
  if (venues.length === 0) return { error: "Add a venue in the console first." };

  // availability[team][slot] = yes + 0.5×maybe, over rostered players
  const byUser = new Map<string, Map<string, string>>();
  for (const a of availability) {
    if (!byUser.has(a.user_id)) byUser.set(a.user_id, new Map());
    byUser.get(a.user_id)!.set(a.time_slot_id, a.status);
  }
  const availMatrix: Record<string, Record<string, number>> = {};
  for (const team of teams) {
    availMatrix[team.id] = {};
    for (const slot of slots) {
      let count = 0;
      for (const member of team.roster) {
        const s = byUser.get(member.user_id)?.get(slot.id);
        if (s === "yes") count += 1;
        else if (s === "maybe") count += 0.5;
      }
      availMatrix[team.id][slot.id] = Math.floor(count);
    }
  }

  const rules = (seasonRow.rules ?? {}) as {
    min_players_per_slot?: number;
    max_games_per_team_per_week?: number;
    matchups_per_pair?: number;
  };
  const result = generateSchedule({
    teams: teams.map((t) => t.id),
    weeks: seasonRow.num_weeks as number,
    slots,
    venues,
    availability: availMatrix,
    minPlayers: rules.min_players_per_slot ?? 4,
    maxGamesPerTeamPerWeek: rules.max_games_per_team_per_week ?? 1,
    matchupsPerPair: rules.matchups_per_pair ?? 1,
  });

  // regenerate: replace untouched scheduled regular-season games
  await supabase
    .from("games")
    .delete()
    .eq("season_id", seasonId)
    .eq("status", "scheduled")
    .eq("is_playoff", false);

  const slotById = new Map(slots.map((s) => [s.id, s]));
  if (result.games.length > 0) {
    const { error } = await supabase.from("games").insert(
      result.games.map((g) => ({
        season_id: seasonId,
        week: g.week,
        home_team_id: g.home,
        away_team_id: g.away,
        time_slot_id: g.slotId,
        venue_id: g.venueId,
        scheduled_date: slotDateFor(
          seasonRow.starts_on as string,
          g.week,
          slotById.get(g.slotId)?.dayOfWeek ?? 1,
        ),
      })),
    );
    if (error) return { error: error.message };
  }

  const teamName = new Map(teams.map((t) => [t.id, t.name]));
  revalidateLeague(slug);
  return {
    error: null,
    notice: `Placed ${result.games.length} games.`,
    conflicts: result.conflicts.map((c) => ({
      matchup: `${teamName.get(c.matchup[0]) ?? c.matchup[0]} vs ${teamName.get(c.matchup[1]) ?? c.matchup[1]}`,
      reason: c.reason,
    })),
  };
}

export async function createGame(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const home = str(formData, "home_team_id");
  const away = str(formData, "away_team_id");
  if (!home || !away || home === away)
    return { error: "Pick two different teams." };
  const supabase = await createClient();
  const { error } = await supabase.from("games").insert({
    season_id: str(formData, "season_id"),
    week: parseInt(str(formData, "week") || "1", 10),
    home_team_id: home,
    away_team_id: away,
    time_slot_id: str(formData, "time_slot_id") || null,
    venue_id: str(formData, "venue_id") || null,
    scheduled_date: str(formData, "scheduled_date") || null,
  });
  if (error) return { error: error.message };
  revalidateLeague(str(formData, "slug"));
  return { error: null };
}

/* -------------------------------- ad-hoc games ------------------------------
   A game spun up on the spot, no schedule dependency: any two teams
   (repeat matchups fine), or a free-text opponent that becomes an
   is_external team row so the whole stats pipeline works unchanged. */

/** Find-or-create the external team an ad-hoc free-text opponent plays as. */
async function resolveExternalTeam(
  seasonId: string,
  name: string,
): Promise<{ id: string | null; error: string | null }> {
  const supabase = await createClient();
  const trimmed = name.trim().slice(0, 60);
  if (trimmed.length < 2) return { id: null, error: "Give the visiting team a name." };
  const { data: existing } = await supabase
    .from("teams")
    .select("id")
    .eq("season_id", seasonId)
    .eq("is_external", true)
    .ilike("name", trimmed)
    .maybeSingle();
  if (existing) return { id: existing.id as string, error: null };
  const { data: created, error } = await supabase
    .from("teams")
    .insert({
      season_id: seasonId,
      name: trimmed,
      abbrev: trimmed.replace(/[^A-Za-z0-9]/g, "").slice(0, 3).toUpperCase() || "VIS",
      color: "#5A6472", // neutral slate — visiting teams get no school colour
      is_external: true,
    })
    .select("id")
    .single();
  if (error) return { id: null, error: error.message };
  return { id: created.id as string, error: null };
}

export async function createAdhocGame(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const slug = str(formData, "slug");
  const seasonId = str(formData, "season_id");
  const supabase = await createClient();
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return { error: "Not signed in" };

  const sideId = async (side: "home" | "away") => {
    const teamId = str(formData, `${side}_team_id`);
    if (teamId && teamId !== "__guest") return { id: teamId, error: null };
    return resolveExternalTeam(seasonId, str(formData, `${side}_guest_name`));
  };
  const home = await sideId("home");
  if (home.error) return { error: home.error };
  const away = await sideId("away");
  if (away.error) return { error: away.error };
  if (!home.id || !away.id || home.id === away.id)
    return { error: "Pick two different teams." };

  // per-game rule overrides — stored whole; merged over season rules on load
  const override: Record<string, number> = {};
  for (const key of ["periods", "period_minutes", "foul_limit"]) {
    const n = parseInt(str(formData, key), 10);
    if (Number.isFinite(n) && n > 0) override[key] = n;
  }

  const { data: season } = await supabase
    .from("seasons")
    .select("starts_on, num_weeks")
    .eq("id", seasonId)
    .single();
  if (!season) return { error: "Season not found." };
  const weeksIn = Math.floor(
    (Date.now() - new Date(`${season.starts_on}T00:00:00`).getTime()) /
      (7 * 24 * 3600 * 1000),
  );
  const week = Math.min(Math.max(weeksIn + 1, 1), season.num_weeks as number);

  const { data: game, error } = await supabase
    .from("games")
    .insert({
      season_id: seasonId,
      week,
      home_team_id: home.id,
      away_team_id: away.id,
      venue_id: str(formData, "venue_id") || null,
      scheduled_date:
        str(formData, "scheduled_date") || new Date().toISOString().slice(0, 10),
      is_adhoc: true,
      counts_for_standings: formData.get("counts") === "on",
      rules_override: override,
      scorekeeper_id: userRes.user.id,
    })
    .select("id")
    .single();
  if (error) return { error: error.message };
  revalidateLeague(slug);
  if (str(formData, "mode") === "start") {
    redirect(`/league/${slug}/game/${game.id}/live`);
  }
  redirect(`/league/${slug}/schedule`);
}

/** Mid-game settings edit: rules and the standings flag live outside the
    event stream, so changing them never touches recorded events. */
export async function updateGameSettings(
  gameId: string,
  settings: {
    rules_override?: Record<string, number>;
    counts_for_standings?: boolean;
  },
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase
    .from("games")
    .update(settings)
    .eq("id", gameId);
  return { error: error?.message ?? null };
}

/** Swap in the right team after a mis-created game. A home/away swap never
    touches events (an event's team_id means "who did it", which a swap
    doesn't change); replacing a team remaps that team's events to the
    replacement, and the schedule page reports how many attributions no
    longer match the new roster. */
export async function reassignGameTeams(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const gameId = str(formData, "game_id");
  const slug = str(formData, "slug");
  const newHome = str(formData, "home_team_id");
  const newAway = str(formData, "away_team_id");
  if (!newHome || !newAway || newHome === newAway) return;
  const supabase = await createClient();
  const { data: game } = await supabase
    .from("games")
    .select(
      "home_team_id, away_team_id, home_score, away_score, status, counts_for_standings",
    )
    .eq("id", gameId)
    .maybeSingle();
  if (!game) return;
  // A finished official game is the season's ledger and stays put. A finished
  // *exhibition* is fair game: that is exactly the game somebody threw
  // together against a placeholder team, which is what needs fixing.
  const finished = game.status === "final" || game.status === "forfeit";
  if (finished && game.counts_for_standings) return;
  const oldHome = game.home_team_id as string;
  const oldAway = game.away_team_id as string;
  if (newHome === oldHome && newAway === oldAway) return;

  // remap events only for teams leaving the game entirely
  const kept = new Set([newHome, newAway]);
  const remaps: [string, string][] = [];
  if (!kept.has(oldHome)) remaps.push([oldHome, newHome === oldAway ? newAway : newHome]);
  if (!kept.has(oldAway)) remaps.push([oldAway, newAway === oldHome ? newHome : newAway]);
  for (const [from, to] of remaps) {
    for (const table of ["game_events", "lineup_states", "game_guests"]) {
      await supabase.from(table).update({ team_id: to }).eq("game_id", gameId).eq("team_id", from);
    }
  }

  const pureSwap = newHome === oldAway && newAway === oldHome;
  await supabase
    .from("games")
    .update({
      home_team_id: newHome,
      away_team_id: newAway,
      // scores follow the slot on a pure swap; a replacement keeps them
      home_score: pureSwap ? game.away_score : game.home_score,
      away_score: pureSwap ? game.home_score : game.away_score,
    })
    .eq("id", gameId);

  // how many recorded attributions no longer hold on the new rosters?
  let unmapped = 0;
  if (remaps.length > 0) {
    const [{ data: events }, { data: members }, { data: guests }] = await Promise.all([
      supabase
        .from("game_events")
        .select("user_id, guest_id")
        .eq("game_id", gameId)
        .eq("voided", false)
        .not("user_id", "is", null),
      supabase
        .from("team_members")
        .select("user_id")
        .in("team_id", [newHome, newAway])
        .is("left_at", null),
      supabase.from("game_guests").select("id").eq("game_id", gameId),
    ]);
    const known = new Set([
      ...(members ?? []).map((m) => m.user_id as string),
      ...(guests ?? []).map((g) => g.id as string),
    ]);
    unmapped = (events ?? []).filter((e) => e.user_id && !known.has(e.user_id as string)).length;
  }

  revalidateLeague(slug);
  redirect(
    unmapped > 0
      ? `/league/${slug}/schedule?remap=${unmapped}`
      : `/league/${slug}/schedule`,
  );
}

export async function rescheduleGame(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const gameId = str(formData, "game_id");
  const slug = str(formData, "slug");
  const supabase = await createClient();
  const { data: before } = await supabase
    .from("games")
    .select("home_team_id, away_team_id, scheduled_date, time_slot_id")
    .eq("id", gameId)
    .single();
  await supabase
    .from("games")
    .update({
      week: parseInt(str(formData, "week") || "1", 10),
      time_slot_id: str(formData, "time_slot_id") || null,
      venue_id: str(formData, "venue_id") || null,
      scheduled_date: str(formData, "scheduled_date") || null,
      status: str(formData, "status") || "scheduled",
    })
    .eq("id", gameId);
  if (before) {
    for (const team of [before.home_team_id, before.away_team_id]) {
      await supabase.rpc("notify_team", {
        p_team: team,
        p_category: "schedule_change",
        p_title: "Game rescheduled",
        p_body: "One of your games moved — check the new time.",
        p_link: `/league/${slug}/schedule`,
      });
    }
  }
  revalidateLeague(slug);
}

export type DeleteGameState = { error: string | null };

export async function deleteGame(
  _prev: DeleteGameState,
  formData: FormData,
): Promise<DeleteGameState> {
  if (!isSupabaseConfigured()) return { error: null };
  const supabase = await createClient();
  const gameId = str(formData, "game_id");
  const { data: game } = await supabase
    .from("games")
    .select("status, counts_for_standings, is_playoff, home_team_id, away_team_id")
    .eq("id", gameId)
    .maybeSingle();
  if (!game) return { error: "That game no longer exists — refresh the page." };

  // The rule is @core's, shared with the buttons that offer Delete, so the
  // screen and the server cannot disagree again. They used to: this returned
  // early for any started game that counted, so a live official game showed
  // a Delete button that did nothing at all — live games aren't in the
  // standings, so there was nothing there to protect.
  const blocked = deleteBlockedReason(game);
  if (blocked) return { error: blocked };

  // Every table that hangs off a game cascades, so this is the whole delete.
  // Its result is checked: a refusal used to redirect exactly like success.
  // RLS doesn't raise on a refused delete, it just matches nothing — so ask
  // for the deleted row back and treat an empty answer as the refusal it is.
  const { data: gone, error } = await supabase
    .from("games")
    .delete()
    .eq("id", gameId)
    .select("id");
  if (error) return { error: `Couldn't delete the game: ${error.message}` };
  if (!gone?.length) {
    return { error: "Only the commissioner or a league admin can delete games." };
  }
  await dropOrphanedVisitors([game.home_team_id as string, game.away_team_id as string]);

  const slug = str(formData, "slug");
  revalidateLeague(slug);
  // The game page no longer exists — land somewhere that does.
  redirect(`/league/${slug}/schedule`);
}

/** Write a finished game's recap again — after a team is renamed, a stat is
    corrected, or the API key is fixed. Commissioner only; the recap's write
    policy says the same, this just says so in words. */
export async function rewriteRecap(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const gameId = str(formData, "game_id");
  const { data: game } = await supabase
    .from("games")
    .select("season:seasons(league_id)")
    .eq("id", gameId)
    .maybeSingle();
  const leagueId = (game?.season as unknown as { league_id: string } | null)?.league_id;
  if (!leagueId) return { error: "That game no longer exists — refresh the page." };
  const { data: admin } = await supabase.rpc("is_league_admin", { p_league: leagueId });
  if (!admin) return { error: "Only the commissioner or a league admin can rewrite a recap." };

  const result = await generateGameRecap(gameId, supabase);
  if (result.source === "skipped") return { error: result.detail };
  if (!result.ok) return { error: `Couldn't save the recap: ${result.detail}` };

  revalidateLeague(str(formData, "slug"));
  return result.source === "claude"
    ? { error: null, notice: "Rewritten by Claude." }
    : { error: null, notice: `Written from the box score. ${result.reason ?? ""}`.trim() };
}

/** Take a visiting team into the league for real. An ad-hoc opponent starts
    as an is_external row so the stats pipeline works without a roster; this
    is how it graduates — it then appears in Teams, the draft, standings and
    every other surface that filters external teams out. Keeps its name,
    abbreviation and colour, all editable on the team page afterwards. */
/** Clear away a visiting team — one typed into a pickup game whose games
    are gone. Refused while it still has any: a team's games cascade with
    it, and deleting games has its own rules (the standings, the bracket),
    which a team delete would skip. Delete those games first. */
export async function removeExternalTeam(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const teamId = str(formData, "team_id");
  // It goes into a filter string below, so it must be exactly an id.
  if (!/^[0-9a-f-]{36}$/i.test(teamId)) return { error: "That team no longer exists — refresh the page." };
  const { count } = await supabase
    .from("games")
    .select("id", { count: "exact", head: true })
    .or(`home_team_id.eq.${teamId},away_team_id.eq.${teamId}`);
  if ((count ?? 0) > 0) {
    return {
      error: `This team still has ${count === 1 ? "a game" : `${count} games`}. Delete ${count === 1 ? "it" : "them"} from the schedule first, then remove the team.`,
    };
  }
  const { data: gone, error } = await supabase
    .from("teams")
    .delete()
    .eq("id", teamId)
    .eq("is_external", true)
    .select("id");
  if (error) return { error: `Couldn't remove the team: ${error.message}` };
  if (!gone?.length) {
    return { error: "Only the commissioner or a league admin can remove a visiting team." };
  }
  revalidateLeague(str(formData, "slug"));
  return { error: null };
}

/** A visiting team exists only for its games. When the last one goes, so
    does the team — otherwise it lingers in Visiting teams with nothing
    behind it, which is how "hi" and "hello" were left over. */
async function dropOrphanedVisitors(teamIds: string[]) {
  const supabase = await createClient();
  const { data: visitors } = await supabase
    .from("teams")
    .select("id")
    .in("id", teamIds)
    .eq("is_external", true);
  for (const t of visitors ?? []) {
    const { count } = await supabase
      .from("games")
      .select("id", { count: "exact", head: true })
      .or(`home_team_id.eq.${t.id},away_team_id.eq.${t.id}`);
    if ((count ?? 0) === 0) {
      await supabase.from("teams").delete().eq("id", t.id).eq("is_external", true);
    }
  }
}

export async function adoptExternalTeam(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase
    .from("teams")
    .update({ is_external: false })
    .eq("id", str(formData, "team_id"))
    .eq("is_external", true);
  revalidateLeague(str(formData, "slug"));
}

/** Flip a game between exhibition and official. Promotion is refused when
    either side is an external (free-text) team — standings can only count
    games between two teams that are actually in the season. */
export async function setGameCounts(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  const gameId = str(formData, "game_id");
  const counts = str(formData, "counts") === "true";
  if (counts) {
    const { data: game } = await supabase
      .from("games")
      .select("home_team_id, away_team_id")
      .eq("id", gameId)
      .maybeSingle();
    if (!game) return;
    const { data: external } = await supabase
      .from("teams")
      .select("id")
      .in("id", [game.home_team_id, game.away_team_id])
      .eq("is_external", true);
    if ((external ?? []).length > 0) return;
  }
  await supabase
    .from("games")
    .update({ counts_for_standings: counts })
    .eq("id", gameId);
  revalidateLeague(str(formData, "slug"));
}

export async function setScorekeeper(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const gameId = str(formData, "game_id");
  const userId = str(formData, "user_id");
  const slug = str(formData, "slug");
  const leagueId = str(formData, "league_id");
  const supabase = await createClient();
  await supabase
    .from("games")
    .update({ scorekeeper_id: userId || null })
    .eq("id", gameId);
  if (userId) {
    await supabase.from("notifications").insert({
      user_id: userId,
      league_id: leagueId,
      category: "scorekeeper",
      title: "You're keeping book",
      body: "You've been assigned as scorekeeper for a game.",
      link: `/league/${slug}/game/${gameId}/live`,
    });
  }
  revalidateLeague(slug);
}

/* ---------------------------------- tracker --------------------------------- */

export interface TrackerEvent {
  seq: number;
  period: number;
  clock_ms: number | null;
  team_id: string | null;
  user_id: string | null;
  type: string;
  value: number | null;
  related_user_id: string | null;
  client_uuid: string;
  /** Set (with user_id null) when the player is a game guest. */
  guest_id?: string | null;
  /** Same split for the second player on subs and assists. */
  related_guest_id?: string | null;
}

/** Free-text player for one game. The id is client-minted so the console
    can add a guest offline and sync them before their events; the upsert
    makes retries idempotent. */
export async function addGameGuest(
  gameId: string,
  guest: { id: string; team_id: string; display_name: string },
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const name = guest.display_name.trim().slice(0, 60);
  if (!name) return { error: "Give the player a name." };
  const supabase = await createClient();
  const { error } = await supabase.from("game_guests").upsert(
    { id: guest.id, game_id: gameId, team_id: guest.team_id, display_name: name },
    { onConflict: "id" },
  );
  return { error: error?.message ?? null };
}

/** Put a league member from another team (or none) on one side for this
    game. The checks — scorekeeper, league member, not already playing in
    this game — live in the add_game_sub function, where the client can't
    skip them. Needs a connection: unlike a guest, a sub is a real person
    whose stats will land on their own season, so the server has to agree
    first. */
export async function addGameSub(
  gameId: string,
  teamId: string,
  userId: string,
  counts = true,
): Promise<ActionState & { requestId?: string }> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("add_game_sub", {
    p_game: gameId,
    p_team: teamId,
    p_user: userId,
    p_counts: counts,
  });
  if (error) return { error: error.message };
  return { error: null, requestId: data as string };
}

/** The commissioner's toggle: does this game count toward the sub's season. */
export async function setGameSubCounts(
  requestId: string,
  counts: boolean,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_game_sub_counts", {
    p_request: requestId,
    p_counts: counts,
  });
  return { error: error?.message ?? null };
}

export async function removeGameSub(requestId: string): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase.rpc("remove_game_sub", { p_request: requestId });
  return { error: error?.message ?? null };
}

export async function recordEvent(
  gameId: string,
  event: TrackerEvent,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return { error: "Not signed in" };
  const { error } = await supabase.from("game_events").insert({
    game_id: gameId,
    ...event,
    created_by: userRes.user.id,
  });
  // duplicate client_uuid = already synced; treat as success
  if (error && !error.message.includes("duplicate")) return { error: error.message };
  return { error: null };
}

export async function voidEvent(
  gameId: string,
  eventId: string,
  voided: boolean,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase
    .from("game_events")
    .update({ voided })
    .eq("id", eventId)
    .eq("game_id", gameId);
  return { error: error?.message ?? null };
}

/** Void keyed by client_uuid — the console doesn't learn server ids for
    events it created itself, and this stays idempotent across retries. */
export async function voidEventByClientId(
  gameId: string,
  clientUuid: string,
  voided: boolean,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase
    .from("game_events")
    .update({ voided })
    .eq("game_id", gameId)
    .eq("client_uuid", clientUuid);
  return { error: error?.message ?? null };
}

export async function saveLineup(
  gameId: string,
  teamId: string,
  onCourt: string[],
  seq: number,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase.from("lineup_states").insert({
    game_id: gameId,
    team_id: teamId,
    on_court: onCourt,
    seq,
  });
  return { error: error?.message ?? null };
}

export async function setGameState(
  gameId: string,
  state: {
    status?: string;
    period?: number;
    clock_ms?: number | null;
    home_score?: number;
    away_score?: number;
  },
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { error } = await supabase.from("games").update(state).eq("id", gameId);
  return { error: error?.message ?? null };
}

/** Materializes a replayed box score into player_game_stats, splitting the
    opaque player keys back into auth users vs game guests. Shared by
    finalize and abandon. */
async function writeStatLines(
  gameId: string,
  box: ReturnType<typeof computeBoxScore>,
): Promise<{ error: string | null; rows: { user_id: string | null; pts: number; reb: number }[] }> {
  const supabase = await createClient();
  const guestIds = new Set((await getGameGuests(gameId)).map((g) => g.id));

  // A sub whose game doesn't count toward their season is stored the way a
  // walk-on guest is: by name, for this game only. Every season number —
  // averages, leaders, awards, the phone's PPG — groups lines by user, so
  // none of them reads it, while this game's box score still shows the line.
  // The guest row reuses the sub request's id, so a second finalize writes
  // the same row instead of a duplicate.
  const { data: quietSubs } = await supabase
    .from("sub_requests")
    .select("id, team_id, fill_user_id, fill:profiles!sub_requests_fill_user_id_fkey(full_name)")
    .eq("game_id", gameId)
    .eq("status", "approved")
    .eq("counts_toward_stats", false);
  const asGuest = new Map<string, string>(); // user id → guest id
  for (const s of quietSubs ?? []) {
    const userId = s.fill_user_id as string | null;
    if (!userId || !box.players.has(userId)) continue;
    const { error } = await supabase.from("game_guests").upsert(
      {
        id: s.id as string,
        game_id: gameId,
        team_id: s.team_id as string,
        display_name:
          (s.fill as unknown as { full_name: string } | null)?.full_name || "Sub",
      },
      { onConflict: "id" },
    );
    if (error) return { error: error.message, rows: [] };
    asGuest.set(userId, s.id as string);
    guestIds.add(s.id as string);
  }
  if (asGuest.size > 0) {
    // In case this game was finalized before the choice was made.
    await supabase
      .from("player_game_stats")
      .delete()
      .eq("game_id", gameId)
      .in("user_id", [...asGuest.keys()]);
  }

  const all = [...box.players.entries()].map(([rawKey, line]) => {
    const key = asGuest.get(rawKey) ?? rawKey;
    return {
    game_id: gameId,
    user_id: guestIds.has(key) ? null : key,
    guest_id: guestIds.has(key) ? key : null,
    team_id: line.team_id,
    pts: line.pts, fgm: line.fgm, fga: line.fga, tpm: line.tpm, tpa: line.tpa,
    ftm: line.ftm, fta: line.fta, oreb: line.oreb, dreb: line.dreb,
    reb: line.reb, ast: line.ast, stl: line.stl, blk: line.blk,
    tov: line.tov, pf: line.pf, plus_minus: line.plus_minus,
    };
  });
  const userRows = all.filter((r) => r.user_id !== null);
  const guestRows = all.filter((r) => r.guest_id !== null);
  if (userRows.length > 0) {
    const { error } = await supabase
      .from("player_game_stats")
      .upsert(userRows, { onConflict: "game_id,user_id" });
    if (error) return { error: error.message, rows: all };
  }
  if (guestRows.length > 0) {
    // ON CONFLICT can't target the partial unique index through PostgREST,
    // so guest lines are replace-on-write instead of upserted.
    await supabase
      .from("player_game_stats")
      .delete()
      .eq("game_id", gameId)
      .not("guest_id", "is", null);
    const { error } = await supabase.from("player_game_stats").insert(guestRows);
    if (error) return { error: error.message, rows: all };
  }
  return { error: null, rows: all };
}

export async function finalizeGame(
  gameId: string,
  slug: string,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const [game, events, lineups] = await Promise.all([
    getGame(gameId),
    getGameEvents(gameId),
    getLineups(gameId),
  ]);
  if (!game) return { error: "Game not found." };

  const box = computeBoxScore(events, lineups, game.home_team_id, game.away_team_id);

  const { error: statError, rows } = await writeStatLines(gameId, box);
  if (statError) return { error: statError };

  const { error: gameError } = await supabase
    .from("games")
    .update({
      status: "final",
      home_score: box.homeScore,
      away_score: box.awayScore,
    })
    .eq("id", gameId);
  if (gameError) return { error: gameError.message };

  // top scorer for the headline — guests have no profile, so a guest-led
  // final just drops the stat-line clause
  const top = rows.sort((a, b) => b.pts - a.pts)[0];
  let topName = "";
  if (top?.user_id) {
    const { data: p } = await supabase
      .from("profiles")
      .select("full_name")
      .eq("id", top.user_id)
      .maybeSingle();
    topName = p?.full_name ?? "";
  }
  const homeName = game.home_team?.name ?? "Home";
  const awayName = game.away_team?.name ?? "Away";
  const headline = `FINAL: ${homeName} ${box.homeScore}, ${awayName} ${box.awayScore}.${
    top && topName ? ` ${topName}: ${top.pts} pts, ${top.reb} reb.` : ""
  }`;

  for (const team of [game.home_team_id, game.away_team_id]) {
    await supabase.rpc("notify_team", {
      p_team: team,
      p_category: "final_score",
      p_title: "Final score",
      p_body: headline,
      p_link: `/league/${slug}/game/${gameId}`,
    });
  }
  const { data: seasonRow } = await supabase
    .from("seasons")
    .select("league_id")
    .eq("id", game.season_id)
    .single();
  if (seasonRow) {
    await supabase.rpc("post_auto", {
      p_league: seasonRow.league_id,
      p_season: game.season_id,
      p_body: headline,
      p_meta: { game_id: gameId },
    });
  }

  // A playoff final moves its series on: either someone now has the wins
  // the round needs (advance them) or the next game of the series is
  // scheduled. A best of 1 — the default — is decided by this game alone.
  if (game.is_playoff && game.bracket_node_id) {
    await progressSeries(game.season_id, game.bracket_node_id);
  }

  // The recap, written from the stat lines that were just materialized.
  // Deliberately awaited rather than fired and forgotten: a serverless
  // function can be frozen the moment it returns, so a floating promise here
  // would be a recap that sometimes never gets written. It is a single short
  // model call and it never blocks the finalize — a failure falls back to
  // prose assembled from the box score, and the weekly sweep retries anything
  // that still has no recap at all.
  try {
    await generateGameRecap(gameId, supabase);
  } catch (err) {
    console.error(`Recap for ${gameId} failed: ${(err as Error).message}`);
  }

  revalidateLeague(slug);
  return { error: null };
}

/** Cut a game short without corrupting anything: the partial box score is
    materialized and kept, the game is marked abandoned (which the standings
    engine never counts), and nothing is posted or notified. */
export async function abandonGame(
  gameId: string,
  slug: string,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const [game, events, lineups] = await Promise.all([
    getGame(gameId),
    getGameEvents(gameId),
    getLineups(gameId),
  ]);
  if (!game) return { error: "Game not found." };
  if (game.status !== "live")
    return { error: "Only a live game can be abandoned." };

  const box = computeBoxScore(events, lineups, game.home_team_id, game.away_team_id);
  const { error: statError } = await writeStatLines(gameId, box);
  if (statError) return { error: statError };

  const { error } = await supabase
    .from("games")
    .update({
      status: "abandoned",
      home_score: box.homeScore,
      away_score: box.awayScore,
    })
    .eq("id", gameId);
  if (error) return { error: error.message };
  revalidateLeague(slug);
  return { error: null };
}

/* --------------------------------- playoffs --------------------------------- */

/** Every game in one bracket slot, oldest first. Game 1's home side is the
    higher seed — the bracket always places it there — so the series' seeds
    come from that game rather than re-resolving the bracket. */
async function slotGames(
  supabase: Awaited<ReturnType<typeof createClient>>,
  nodeId: string,
): Promise<(SeriesGame & { id: string })[]> {
  const { data } = await supabase
    .from("games")
    .select("id, home_team_id, away_team_id, home_score, away_score, status, created_at")
    .eq("bracket_node_id", nodeId)
    .order("created_at", { ascending: true });
  return (data ?? []) as unknown as (SeriesGame & { id: string })[];
}

/**
 * After a playoff final: settle the slot's series, or schedule its next game.
 * The series length comes from the season's playoff_format for the slot's
 * round, so a best of 1 (the default) advances on this one game exactly as
 * before series existed.
 */
async function progressSeries(seasonId: string, nodeId: string) {
  const supabase = await createClient();
  const [{ data: node }, { data: season }, games] = await Promise.all([
    supabase.from("bracket_nodes").select("id, round, winner_team_id").eq("id", nodeId).maybeSingle(),
    supabase.from("seasons").select("num_weeks, playoff_format").eq("id", seasonId).single(),
    slotGames(supabase, nodeId),
  ]);
  if (!node || node.winner_team_id || games.length === 0) return;

  const bestOf = seriesLengthFor(node.round as number, season?.playoff_format);
  const state = seriesState(bestOf, games[0].home_team_id, games[0].away_team_id, games);

  if (state.winner) {
    await advanceBracketAfterFinal(seasonId, nodeId, { winner: state.winner });
    return;
  }
  if (state.next) {
    const { data: g } = await supabase
      .from("games")
      .insert({
        season_id: seasonId,
        week: (season?.num_weeks ?? 0) + (node.round as number),
        home_team_id: state.next.homeTeamId,
        away_team_id: state.next.awayTeamId,
        is_playoff: true,
        bracket_node_id: nodeId,
      })
      .select("id")
      .single();
    // The slot's game_id always points at the game being played next, so
    // the bracket card links to it.
    if (g) await supabase.from("bracket_nodes").update({ game_id: g.id }).eq("id", nodeId);
  }
}

/**
 * Bring every undecided slot up to date: advance a series that has its
 * winner, schedule a series game that's missing. Only an admin can write
 * games and bracket slots (RLS), so a final entered by a non-admin
 * scorekeeper can't move the bracket itself — the Playoffs page runs this
 * for admins, which settles anything left behind. Idempotent: a slot that's
 * already current is left alone.
 */
export async function catchUpBracket(seasonId: string): Promise<void> {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  const { data: nodes } = await supabase
    .from("bracket_nodes")
    .select("id")
    .eq("season_id", seasonId)
    .is("winner_team_id", null)
    .order("round");
  for (const n of nodes ?? []) await progressSeries(seasonId, n.id as string);
}

/** Set how many games a playoff round's series is: best of 1, 3, 5 or 7.
    Changeable mid-round — even after the round's games are played, which
    reopens its series with those games standing as the first ones — as long
    as it can't decide a series retroactively and the next round hasn't
    started. */
export async function setSeriesLengthAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const seasonId = str(formData, "season_id");
  const slug = str(formData, "slug");
  const round = parseInt(str(formData, "round"), 10);
  const bestOf = parseInt(str(formData, "best_of"), 10);
  if (!Number.isInteger(round) || round < 1) return { error: "Pick a round." };
  if (!isSeriesLength(bestOf)) return { error: "A series is best of 1, 3, 5 or 7." };

  const supabase = await createClient();
  const { data: season } = await supabase
    .from("seasons")
    .select("league_id, playoff_format")
    .eq("id", seasonId)
    .maybeSingle();
  if (!season) return { error: "That season no longer exists — refresh the page." };
  const { data: admin } = await supabase.rpc("is_league_admin", { p_league: season.league_id });
  if (!admin) return { error: "Only the commissioner or a league admin can set series lengths." };

  const { data: allNodes } = await supabase
    .from("bracket_nodes")
    .select("id, round, home_source, away_source, winner_team_id")
    .eq("season_id", seasonId);
  const nodes = (allNodes ?? []).filter((n) => (n.round as number) === round);
  if (!nodes.length) return { error: "That round isn't in the bracket." };
  const finalRound = Math.max(...(allNodes ?? []).map((n) => n.round as number)) === round;

  // Where each slot stands, and whether the next-round game its winner feeds
  // has tipped off. A slot decided by a bye has no games: it stays decided.
  const slots = await Promise.all(
    nodes.map(async (n) => {
      const games = await slotGames(supabase, n.id as string);
      const fed = (allNodes ?? []).filter(
        (m) => m.home_source === `winner:${n.id}` || m.away_source === `winner:${n.id}`,
      );
      const fedGames = (
        await Promise.all(fed.map((m) => slotGames(supabase, m.id as string)))
      ).flat();
      const state =
        games.length > 0
          ? seriesState(bestOf, games[0].home_team_id, games[0].away_team_id, games)
          : null;
      return {
        id: n.id as string,
        fed: fed.map((m) => m.id as string),
        fedGames,
        highWins: state?.highWins ?? 0,
        lowWins: state?.lowWins ?? 0,
        decided: Boolean(n.winner_team_id) && games.length > 0,
        downstreamStarted: fedGames.some((g) => g.status !== "scheduled"),
      };
    }),
  );
  const check = canChangeSeriesLength(bestOf, slots, { finalRound });
  if (!check.ok) return { error: check.reason };

  const { error } = await supabase
    .from("seasons")
    .update({ playoff_format: withSeriesLength(season.playoff_format, round, bestOf) })
    .eq("id", seasonId);
  if (error) return { error: error.message };

  // Reopen every slot that was decided under the old length. Its games stand
  // exactly as played; only the recorded winner comes off, the next round's
  // not-yet-started game (made when that winner advanced) is taken down, and
  // the series' next game is scheduled. The next round's game is made again,
  // automatically, once both of its series are decided.
  let reopened = 0;
  for (const s of slots.filter((x) => x.decided)) {
    const unstarted = s.fedGames.filter((g) => g.status === "scheduled").map((g) => g.id);
    if (unstarted.length) {
      const { error: delError } = await supabase.from("games").delete().in("id", unstarted);
      if (delError) return { error: `Couldn't take down the next round's game: ${delError.message}` };
    }
    if (s.fed.length) {
      await supabase.from("bracket_nodes").update({ game_id: null }).in("id", s.fed);
    }
    const { error: nodeError } = await supabase
      .from("bracket_nodes")
      .update({ winner_team_id: null })
      .eq("id", s.id);
    if (nodeError) return { error: nodeError.message };
    await progressSeries(seasonId, s.id);
    reopened++;
  }

  revalidateLeague(slug);
  return {
    error: null,
    notice:
      bestOf === 1
        ? "That round is single games."
        : reopened > 0
          ? `That round is now best of ${bestOf}. The games already played count as game 1, and game 2 is scheduled.`
          : `That round is now best of ${bestOf}.`,
  };
}

async function advanceBracketAfterFinal(
  seasonId: string,
  nodeId: string,
  { winner }: { winner: string },
) {
  const supabase = await createClient();
  await supabase
    .from("bracket_nodes")
    .update({ winner_team_id: winner })
    .eq("id", nodeId);

  const { data: season } = await supabase
    .from("seasons")
    .select("num_weeks, playoff_format, league_id")
    .eq("id", seasonId)
    .single();
  const seeds: string[] =
    (season?.playoff_format as { seeds?: string[] })?.seeds ?? [];

  const { data: nodes } = await supabase
    .from("bracket_nodes")
    .select("*")
    .eq("season_id", seasonId);
  const byId = new Map((nodes ?? []).map((n) => [n.id as string, n]));

  const resolveSource = (src: string): string | null => {
    if (src.startsWith("seed:")) return seeds[parseInt(src.slice(5), 10) - 1] ?? null;
    if (src.startsWith("winner:")) {
      const n = byId.get(src.slice(7));
      return (n?.winner_team_id as string | null) ?? null;
    }
    return null;
  };

  const nextNodes = (nodes ?? []).filter(
    (n) =>
      n.home_source === `winner:${nodeId}` || n.away_source === `winner:${nodeId}`,
  );
  for (const next of nextNodes) {
    const home = resolveSource(next.home_source as string);
    const away = resolveSource(next.away_source as string);
    if (home && away && !next.game_id) {
      const { data: g } = await supabase
        .from("games")
        .insert({
          season_id: seasonId,
          week: (season?.num_weeks ?? 0) + (next.round as number),
          home_team_id: home,
          away_team_id: away,
          is_playoff: true,
          bracket_node_id: next.id,
        })
        .select("id")
        .single();
      if (g) {
        await supabase
          .from("bracket_nodes")
          .update({ game_id: g.id })
          .eq("id", next.id);
      }
    }
  }

  // championship decided?
  const maxRound = Math.max(...(nodes ?? []).map((n) => n.round as number));
  const finalNode = (nodes ?? []).find(
    (n) => (n.round as number) === maxRound,
  );
  if (finalNode && finalNode.id === nodeId && season) {
    await supabase
      .from("seasons")
      .update({ status: "complete" })
      .eq("id", seasonId);
    const { data: champ } = await supabase
      .from("teams")
      .select("name")
      .eq("id", winner)
      .single();
    await supabase.rpc("post_auto", {
      p_league: season.league_id,
      p_season: seasonId,
      p_body: `${champ?.name ?? "Champions"} win the championship.`,
      p_meta: { champion_team_id: winner },
    });
    await supabase
      .from("awards")
      .delete()
      .eq("season_id", seasonId)
      .eq("kind", "champion");
    await supabase.from("awards").insert({
      season_id: seasonId,
      kind: "champion",
      team_id: winner,
      is_auto: true,
    });
  }
}

/** Record who won a captains' 1v1 — the last standings tiebreaker, played
    off the books. Stored on the season's rules; a second result between the
    same two teams replaces the first. */
export async function recordOneOnOne(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const seasonId = str(formData, "season_id");
  const winner = str(formData, "winner");
  const loser = str(formData, "loser");
  if (!winner || !loser || winner === loser) return;
  const supabase = await createClient();
  const { data: season } = await supabase
    .from("seasons")
    .select("rules")
    .eq("id", seasonId)
    .maybeSingle();
  if (!season) return;
  const rules = (season.rules ?? {}) as Record<string, unknown>;
  // The seasons write policy is admins-only, so this is the permission check.
  await supabase
    .from("seasons")
    .update({
      rules: { ...rules, captains_1v1: withOneOnOne(oneOnOnesFrom(rules), winner, loser) },
    })
    .eq("id", seasonId);
  revalidateLeague(str(formData, "slug"));
}

export async function generateBracketAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const seasonId = str(formData, "season_id");
  const slug = str(formData, "slug");
  const numTeams = parseInt(str(formData, "num_teams") || "4", 10);
  // Play-in games for the last spots: each one brings in one more team.
  const playIn = Math.max(0, parseInt(str(formData, "play_in") || "0", 10) || 0);
  const supabase = await createClient();

  const { data: existing } = await supabase
    .from("bracket_nodes")
    .select("id")
    .eq("season_id", seasonId)
    .limit(1);
  if ((existing ?? []).length > 0)
    return { error: "A bracket already exists for this season." };

  const [teams, { data: gameRows }, { data: seasonRow }] = await Promise.all([
    getTeams(seasonId),
    supabase
      .from("games")
      .select("home_team_id, away_team_id, home_score, away_score, status")
      .eq("season_id", seasonId)
      .eq("is_playoff", false)
      .eq("counts_for_standings", true),
    supabase.from("seasons").select("rules").eq("id", seasonId).maybeSingle(),
  ]);
  if (teams.length < 2) return { error: "Not enough teams." };
  // Seeding is the standings — including any captains' 1v1 already played.
  const { standings, needsOneOnOne } = computeStandings(
    teams.map((t) => t.id),
    (gameRows ?? []) as {
      home_team_id: string; away_team_id: string;
      home_score: number; away_score: number; status: string;
    }[],
    { oneOnOnes: oneOnOnesFrom(seasonRow?.rules) },
  );
  if (playIn > maxPlayIn(numTeams, teams.length)) {
    return {
      error: `A ${numTeams}-team bracket can take at most ${maxPlayIn(numTeams, teams.length)} play-in games with ${teams.length} teams.`,
    };
  }
  const seeds = standings
    .slice(0, Math.min(numTeams + playIn, teams.length))
    .map((s) => s.teamId);
  // A tie still waiting on its 1v1 decides who gets in, or who plays whom:
  // seeding it by a coin flip would be the bracket picking for them.
  const blocking = needsOneOnOne.find((group) =>
    group.some((id) => seeds.includes(id)),
  );
  if (blocking) {
    const names = blocking.map((id) => teams.find((t) => t.id === id)?.name ?? "a team");
    return {
      error: `${names.join(" and ")} are still tied after head-to-head. Record their captains' 1v1 on the Standings page, then generate the bracket.`,
    };
  }

  const plan = buildBracket(seeds.length, playIn);
  // insert round by round so winner: sources can reference real uuids
  const idByKey = new Map<string, string>();
  for (const node of plan.sort((a, b) => a.round - b.round || a.position - b.position)) {
    const translate = (src: string) =>
      src.startsWith("winner:") ? `winner:${idByKey.get(src.slice(7))}` : src;
    const { data: inserted, error } = await supabase
      .from("bracket_nodes")
      .insert({
        season_id: seasonId,
        round: node.round,
        position: node.position,
        home_source: translate(node.homeSource),
        away_source: translate(node.awaySource),
      })
      .select("id")
      .single();
    if (error) return { error: error.message };
    idByKey.set(`${node.round}-${node.position}`, inserted.id);
  }

  // Create every game whose two sides are already known — round 1, plus,
  // with a play-in, the top seeds' games that don't wait on it — and
  // auto-advance byes.
  const { data: nodes } = await supabase
    .from("bracket_nodes")
    .select("*")
    .eq("season_id", seasonId)
    .order("round");
  const { data: season } = await supabase
    .from("seasons")
    .select("num_weeks")
    .eq("id", seasonId)
    .single();
  for (const node of nodes ?? []) {
    const home = (node.home_source as string).startsWith("seed:")
      ? seeds[parseInt((node.home_source as string).slice(5), 10) - 1]
      : null;
    const away = (node.away_source as string).startsWith("seed:")
      ? seeds[parseInt((node.away_source as string).slice(5), 10) - 1]
      : null;
    if (home && away) {
      const { data: g } = await supabase
        .from("games")
        .insert({
          season_id: seasonId,
          week: (season?.num_weeks ?? 0) + (node.round as number),
          home_team_id: home,
          away_team_id: away,
          is_playoff: true,
          bracket_node_id: node.id,
        })
        .select("id")
        .single();
      if (g)
        await supabase.from("bracket_nodes").update({ game_id: g.id }).eq("id", node.id);
    } else if ((node.round as number) === 1 && (home || away)) {
      // bye — auto-advance, then propagate (may create round-2 games)
      await advanceBracketAfterFinal(seasonId, node.id as string, {
        winner: (home ?? away)!,
      });
    }
  }

  await supabase
    .from("seasons")
    .update({
      status: "playoffs",
      playoff_format: { type: "single_elim", seeds },
    })
    .eq("id", seasonId);

  revalidateLeague(slug);
  return {
    error: null,
    notice: playIn
      ? `Bracket created: ${numTeams} teams, with ${playIn} play-in ${playIn === 1 ? "game" : "games"} for the last ${playIn === 1 ? "spot" : "spots"}.`
      : `Bracket created with ${seeds.length} teams.`,
  };
}

/** Take a bracket down so it can be built again — with a play-in, a
    different size, or new seeding after a late result. Only before any
    playoff game has started: once one has, the bracket is the record of
    who got through. */
export async function resetBracketAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const seasonId = str(formData, "season_id");
  const slug = str(formData, "slug");
  const supabase = await createClient();

  const { data: season } = await supabase
    .from("seasons")
    .select("league_id")
    .eq("id", seasonId)
    .maybeSingle();
  if (!season) return { error: "That season no longer exists — refresh the page." };
  const { data: admin } = await supabase.rpc("is_league_admin", { p_league: season.league_id });
  if (!admin) return { error: "Only the commissioner or a league admin can start the bracket over." };

  const { data: playoffGames } = await supabase
    .from("games")
    .select("id, status")
    .eq("season_id", seasonId)
    .eq("is_playoff", true);
  if ((playoffGames ?? []).some((g) => g.status !== "scheduled")) {
    return {
      error: "A playoff game has already started, so the bracket stays. Finish the playoffs as seeded.",
    };
  }

  const ids = (playoffGames ?? []).map((g) => g.id as string);
  if (ids.length) {
    const { error } = await supabase.from("games").delete().in("id", ids);
    if (error) return { error: `Couldn't remove the playoff games: ${error.message}` };
  }
  const { error: nodesError } = await supabase.from("bracket_nodes").delete().eq("season_id", seasonId);
  if (nodesError) return { error: `Couldn't remove the bracket: ${nodesError.message}` };
  await supabase
    .from("seasons")
    .update({ status: "active", playoff_format: { type: "single_elim" } })
    .eq("id", seasonId);

  revalidateLeague(slug);
  return { error: null, notice: "Bracket cleared. Build it again below." };
}

/* ----------------------------------- feed ----------------------------------- */

export async function postAnnouncement(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const body = str(formData, "body");
  if (!body) return { error: "Write something first." };
  const supabase = await createClient();
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return { error: "Not signed in" };
  const teamId = str(formData, "team_id");
  const leagueId = str(formData, "league_id");
  const slug = str(formData, "slug");
  const { error } = await supabase.from("posts").insert({
    league_id: leagueId,
    season_id: str(formData, "season_id") || null,
    author_id: userRes.user.id,
    team_id: teamId || null,
    kind: teamId ? "team" : "announcement",
    body,
  });
  if (error) return { error: error.message };

  // A league-wide post from an admin is an announcement in every sense — it
  // used to land in the feed and nowhere else, so nobody's phone ever rang.
  // Same fan-out the console and the phone app use: inbox for every member,
  // push for every registered device. A team post stays a team post.
  let notice: string | null = null;
  if (!teamId) {
    const { data: me } = await supabase
      .from("league_members")
      .select("role")
      .eq("league_id", leagueId)
      .eq("user_id", userRes.user.id)
      .eq("status", "active")
      .maybeSingle();
    if (me && isLeagueAdmin(me.role as LeagueRole)) {
      const { data: league } = await supabase
        .from("leagues")
        .select("name")
        .eq("id", leagueId)
        .maybeSingle();
      const name = (league?.name as string) ?? "Your league";
      // The post is already saved; a failed buzz must never undo it.
      const fanOut = await fanOutAnnouncement(supabase, {
        leagueId,
        leagueSlug: slug,
        leagueName: name,
        title: name,
        body,
      });
      notice = fanOut.error
        ? "Posted to the feed, but notifying the league failed."
        : fanOut.devices === 0
          ? "Posted. Nobody has the phone app set up for alerts yet."
          : fanOut.delivered > 0
            ? `Posted, and pushed to ${fanOut.delivered} device${fanOut.delivered === 1 ? "" : "s"}.`
            : `Posted to the league's inbox. Push didn't send: ${fanOut.detail || "the APNs key isn't configured."}`;
    }
  }

  revalidateLeague(slug);
  return { error: null, notice };
}

/* --------------------------------- trades ---------------------------------- */

export async function proposeTradeAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const offer = formData.getAll("offer").map(String).filter(Boolean);
  const request = formData.getAll("request").map(String).filter(Boolean);
  if (offer.length === 0 || request.length === 0)
    return { error: "Select players on both sides." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("propose_trade", {
    p_season: str(formData, "season_id"),
    p_from_team: str(formData, "from_team_id"),
    p_to_team: str(formData, "to_team_id"),
    p_offer: offer,
    p_request: request,
    p_note: str(formData, "note"),
  });
  if (error) return { error: error.message };
  revalidateLeague(str(formData, "slug"));
  return { error: null, notice: "Trade proposed." };
}

export async function respondTradeAction(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.rpc("respond_trade", {
    p_trade: str(formData, "trade_id"),
    p_accept: str(formData, "accept") === "true",
  });
  revalidateLeague(str(formData, "slug"));
}

export async function resolveTradeAction(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.rpc("resolve_trade", {
    p_trade: str(formData, "trade_id"),
    p_approve: str(formData, "approve") === "true",
  });
  revalidateLeague(str(formData, "slug"));
}

export async function cancelTradeAction(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.rpc("cancel_trade", { p_trade: str(formData, "trade_id") });
  revalidateLeague(str(formData, "slug"));
}

/* ---------------------------------- rules ----------------------------------- */

export async function saveRules(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const supabase = await createClient();
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return { error: "Not signed in" };
  const { error } = await supabase.from("league_rules").upsert(
    {
      league_id: str(formData, "league_id"),
      content: String(formData.get("content") ?? ""),
      updated_by: userRes.user.id,
    },
    { onConflict: "league_id" },
  );
  if (error) return { error: error.message };
  revalidateLeague(str(formData, "slug"));
  return { error: null, notice: "Rules saved." };
}

const MAX_RULE_FILE_BYTES = 10 * 1024 * 1024;

export async function uploadRuleFile(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!isSupabaseConfigured()) return { error: NOT_CONFIGURED };
  const leagueId = str(formData, "league_id");
  const slug = str(formData, "slug");
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { error: "Choose a file first." };
  }
  if (file.size > MAX_RULE_FILE_BYTES) {
    return { error: "That file is over 10 MB. Upload a smaller one." };
  }

  const supabase = await createClient();
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return { error: "Not signed in" };

  const safeName = file.name.replace(/[^\w.\-() ]+/g, "_").slice(0, 120);
  const storagePath = `${leagueId}/${Date.now()}-${safeName}`;
  const { error: uploadError } = await supabase.storage
    .from("rules")
    .upload(storagePath, file, {
      contentType: file.type || "application/octet-stream",
    });
  if (uploadError) return { error: uploadError.message };

  const { error } = await supabase.from("rule_files").insert({
    league_id: leagueId,
    name: safeName,
    storage_path: storagePath,
    size_bytes: file.size,
    uploaded_by: userRes.user.id,
  });
  if (error) {
    // don't leave an orphaned blob behind
    await supabase.storage.from("rules").remove([storagePath]);
    return { error: error.message };
  }
  revalidateLeague(slug);
  return { error: null, notice: `Uploaded ${safeName}.` };
}

/** Make one document the league's rule sheet — it renders on the Rules page
    instead of sitting in the list as another download. Passing the id that
    is already primary clears it, so the toggle goes both ways. A partial
    unique index guarantees at most one per league whatever happens here. */
export async function setPrimaryRuleFile(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  const leagueId = str(formData, "league_id");
  const fileId = str(formData, "file_id");
  const { data: current } = await supabase
    .from("rule_files")
    .select("id, is_primary")
    .eq("id", fileId)
    .maybeSingle();
  if (!current) return;
  // Clear first: the index refuses two primaries in the same league, and the
  // clear is also the whole job when this file was already the primary one.
  await supabase
    .from("rule_files")
    .update({ is_primary: false })
    .eq("league_id", leagueId)
    .eq("is_primary", true);
  if (!current.is_primary) {
    await supabase.from("rule_files").update({ is_primary: true }).eq("id", fileId);
  }
  revalidateLeague(str(formData, "slug"));
}

/** Take an announcement back. The row policy from 0021 limits this to league
    admins, and the inbox copies cascade away with it — an announcement you
    retract should not keep sitting in everyone's inbox. Phones that already
    buzzed have already buzzed; nothing can unring that. */
export async function deleteAnnouncement(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.from("announcements").delete().eq("id", str(formData, "announcement_id"));
  revalidateLeague(str(formData, "slug"));
}

/** Remove a post from the league feed. The policy has allowed admins and
    authors since 0005; this is the button for it. */
export async function deleteLeaguePost(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase.from("posts").delete().eq("id", str(formData, "post_id"));
  revalidateLeague(str(formData, "slug"));
}

export async function deleteRuleFile(formData: FormData) {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  const fileId = str(formData, "file_id");
  const { data: file } = await supabase
    .from("rule_files")
    .select("storage_path")
    .eq("id", fileId)
    .maybeSingle();
  if (!file) return;
  await supabase.storage.from("rules").remove([file.storage_path]);
  await supabase.from("rule_files").delete().eq("id", fileId);
  revalidateLeague(str(formData, "slug"));
}

/* ------------------------------ notifications ------------------------------- */

export async function markAllNotificationsRead() {
  if (!isSupabaseConfigured()) return;
  const supabase = await createClient();
  await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .is("read_at", null);
  revalidatePath("/inbox");
}
