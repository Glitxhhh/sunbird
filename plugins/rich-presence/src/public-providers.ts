import { finite, json, publicImage, server, template, text, timeline } from "./model";
import type { Caller, Update } from "./model";
import type { Settings } from "./settings";

interface StatsTrack {
   id?: number;
   name?: string;
   albums?: { name?: string; image?: string }[];
   artists?: { name?: string }[];
}

export async function statsfm(settings: Settings, fetch: Caller): Promise<Update | null> {
   const username = settings.sfm_username.trim();
   if (!username) return null;
   const user = encodeURIComponent(username);
   const response = await json<{ item?: { track?: StatsTrack } }>(
      fetch, `https://api.stats.fm/api/v1/users/${user}/streams/current`,
   );
   const track = response.item?.track;
   if (!track?.name) return null;
   const artist = track.artists?.map(item => item.name).filter(Boolean).join(", ");
   const album = track.albums?.map(item => item.name).filter(Boolean).join(", ");
   const formats: Record<string, string> = {
      artistFirst: "{artist} – {track}", songFirst: "{track} – {artist}", artist: "{artist}", song: "{track}", album: "{album}",
   };
   const mode = settings.sfm_nameFormat;
   const customFormat = template(formats[mode] ?? settings.sfm_statusName, { artist, track: track.name, album });
   const coverUrl = track.albums?.[0]?.image;
   const cover = !settings.sfm_alwaysHideArt && !coverUrl?.includes("2a96cbd8b46e442fc41c2b86b821562f")
      ? publicImage(coverUrl) : undefined;
   const fallback = settings.sfm_missingArt === "placeholder" ? "placeholder" : settings.sfm_missingArt === "logo" ? "statsfm-large" : undefined;
   const buttons: NonNullable<Phoenix.RichActivity["buttons"]> = [];
   if (settings.sfm_shareUsername) buttons.push({ label: "Stats.fm Profile", url: `https://stats.fm/${user}` });
   if (settings.sfm_shareSong && track.id) buttons.push({ label: "View Song", url: `https://stats.fm/track/${track.id}` });
   return {
      app: "1325126169179197500",
      activity: {
         type: settings.sfm_useListeningStatus ? 2 : 0,
         details: text(mode === "app" ? track.name : customFormat ?? track.name),
         state: text(mode === "app" && customFormat !== "Stats.fm" ? customFormat ?? artist : artist),
         status_display_type: mode === "app" ? 0 : 2,
         buttons: buttons.length ? buttons : undefined,
         assets: {
            large_image: cover ?? fallback,
            large_text: text(album),
            ...(settings.sfm_showLogo && cover ? { small_image: "statsfm-large", small_text: "Stats.fm" } : {}),
         },
      },
   };
}

interface RadioResponse {
   SONGINFO?: { TITLE?: string; ARTIST?: string; ALBUM?: string };
   SONGTIMES?: { SONGSTART?: number; SONGEND?: number };
   MISC?: { ALBUMART?: string };
}

export async function gensokyoRadio(fetch: Caller): Promise<Update | null> {
   const response = await json<RadioResponse>(fetch, "https://gensokyoradio.net/api/station/playing/");
   const song = response.SONGINFO;
   if (!song?.TITLE) return null;
   const start = response.SONGTIMES?.SONGSTART;
   const end = response.SONGTIMES?.SONGEND;
   if (finite(end) && end <= Math.floor(Date.now() / 1000)) return null;
   const art = response.MISC?.ALBUMART;
   return {
      app: "1253772057926303804",
      activity: {
         type: 2,
         details: text(song.TITLE),
         state: text(song.ARTIST),
         timestamps: finite(start) && finite(end) && end > start ? { start, end } : undefined,
         assets: {
            large_image: art ? publicImage(`https://gensokyoradio.net/images/albums/500/${encodeURIComponent(art)}`) ?? "logo" : "logo",
            large_text: text(song.ALBUM),
            small_image: "logo",
            small_text: "Gensokyo Radio",
         },
      },
   };
}

interface Score {
   playerName?: string;
   accuracy?: number;
   mods?: { name?: string };
   rank?: { current?: string } | string;
   combo?: { current?: number; max?: number };
   maxCombo?: number;
   pp?: { current?: number; fc?: number };
   hits?: { 100?: number; 50?: number; 0?: number; sliderBreaks?: number };
}

interface Tosu {
   error?: unknown;
   state?: { number?: number; name?: string };
   session?: { playTime?: number };
   profile?: { mode?: { number?: number }; banchoStatus?: { number?: number; name?: string } };
   beatmap?: { set?: number; artist?: string; title?: string; version?: string; mapper?: string; stats?: { stars?: { total?: number } } };
   play?: Score;
   resultsScreen?: Score;
}

const modeIcons = ["373370493127884800", "373370519891738624", "373370543161999361", "373370588703621136"];
const modeNames = ["osu!", "osu!taiko", "osu!catch", "osu!mania"];

export async function osu(settings: Settings, fetch: Caller): Promise<Update | null> {
   const raw = settings.tosu_serverUrl.trim();
   if (!raw) return null;
   const base = server(raw.includes("://") ? raw : `http://${raw}`, true);
   if (!base) return null;
   const data = await json<Tosu>(fetch, `${base}/json/v2`);
   if (data.error || !data.state || data.state.number === 3) return null;
   const playing = data.state.number === 2;
   const results = data.state.number === 7;
   const score = playing ? data.play : results ? data.resultsScreen : undefined;
   const map = data.beatmap;
   const mapName = map?.title ? [
      map.artist ? `${map.artist} – ${map.title}` : map.title,
      map.version ? `[${map.version}]` : undefined,
      score?.mods?.name ? `+${score.mods.name}` : undefined,
      finite(map.stats?.stars?.total) ? `(${map.stats.stars.total.toFixed(2)}★)` : undefined,
   ].filter(Boolean).join(" ") : undefined;
   const mode = data.profile?.mode?.number ?? 0;
   const rank = typeof score?.rank === "string" ? score.rank : score?.rank?.current;
   const grade = rank?.toLowerCase().replace("x", "ss");
   const gradeIcon = grade && /^(?:ss|ssh|s|sh|a|b|c|d|f)$/.test(grade)
      ? `https://raw.githubusercontent.com/AutumnVN/gosu-rich-presence/main/grade/${grade}.png` : undefined;
   const combo = playing ? score?.combo?.current : score?.maxCombo;
   const summary = [
      finite(score?.accuracy) ? `${score.accuracy.toFixed(2)}%` : undefined,
      finite(combo) ? `${combo}x` : undefined,
      finite(score?.pp?.current) ? `${Math.round(score.pp.current)} pp` : undefined,
      score?.hits?.[0] ? `${score.hits[0]} misses` : undefined,
      !settings.tosu_privacyMode && (results || (playing && data.profile?.banchoStatus?.number !== 2))
         ? score?.playerName : undefined,
   ].filter(Boolean).join(" • ");
   return {
      app: "367827983903490050",
      activity: {
         type: results || (playing && data.profile?.banchoStatus?.number !== 2) ? 3 : 0,
         details: text(mapName || data.state.name || "osu!"),
         state: text(summary || data.profile?.banchoStatus?.name || data.state.name),
         timestamps: timeline(data.session?.playTime),
         assets: {
            large_image: finite(map?.set) && map.set > 0 ? `https://assets.ppy.sh/beatmaps/${map.set}/covers/list@2x.jpg` : undefined,
            large_text: text(map?.mapper),
            small_image: gradeIcon ?? modeIcons[mode],
            small_text: rank ?? modeNames[mode],
         },
      },
   };
}
