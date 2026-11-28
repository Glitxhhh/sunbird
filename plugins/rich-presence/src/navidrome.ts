import { finite, json, publicImage, query, server, template, text, timeline, type } from "./model";
import type { Activity, Caller, Update } from "./model";
import type { Settings } from "./settings";

interface Track {
   id: string;
   username?: string;
   title?: string;
   artist?: string;
   album?: string;
   year?: number;
   suffix?: string;
   bitRate?: number;
   duration?: number;
   minutesAgo?: number;
   coverArt?: string;
   state?: string;
   positionMs?: number;
   playbackRate?: number;
}

interface NowPlaying {
   "subsonic-response"?: {
      status: string;
      nowPlaying?: { entry?: Track[] };
   };
}

interface LastFmImage {
   size?: string;
   "#text"?: string;
}

interface LastFmResponse {
   album?: { image?: LastFmImage[] };
   track?: { album?: { image?: LastFmImage[] } };
}

interface Clock {
   id: string;
   start: number;
   pausedAt?: number;
   rate: number;
   minutesAgo: number;
   exact: boolean;
   lastPosition: number;
}

export function navidrome(settings: Settings, fetch: Caller, presence: Phoenix.RichPresence) {
   let clock: Clock | undefined;
   let art: { key: string; url?: string; expires: number } | undefined;

   async function artwork(track: Track): Promise<string | undefined> {
      if (settings.nd_albumArtMode === "public") {
         return publicImage(settings.nd_publicCoverUrl
            .replaceAll("{coverArt}", encodeURIComponent(track.coverArt ?? ""))
            .replaceAll("{id}", encodeURIComponent(track.id)));
      }
      if (settings.nd_albumArtMode !== "lastfm" || !settings.nd_lastfmApiKey || !track.artist) return;
      const key = JSON.stringify([track.artist, track.album ?? track.title]);
      const now = Date.now();
      if (art?.key === key && now < art.expires) return art.url;

      const getArt = async (method: string, extra: Record<string, string>) => {
         const params = query({ method, api_key: settings.nd_lastfmApiKey, artist: track.artist!, format: "json", ...extra });
         const response = await json<LastFmResponse>(fetch, `https://ws.audioscrobbler.com/2.0/?${params}`);
         const images = response.album?.image ?? response.track?.album?.image;
         return images?.slice().reverse().map(image => publicImage(image["#text"])).find(Boolean);
      };

      let url: string | undefined;
      try {
         if (track.album) url = await getArt("album.getinfo", { album: track.album });
         if (!url && track.title) url = await getArt("track.getinfo", { track: track.title });
      } catch {
         // A cover lookup must not interrupt track updates.
      }
      art = { key, url, expires: now + (url ? 300_000 : 60_000) };
      return url;
   }

   function timestamps(track: Track, paused: boolean, now: number): Activity["timestamps"] | null {
      const duration = finite(track.duration) && track.duration > 0 ? track.duration * 1000 : undefined;
      const minutesAgo = finite(track.minutesAgo) ? track.minutesAgo : 0;
      const exact = finite(track.positionMs);
      const rate = finite(track.playbackRate) && track.playbackRate > 0 ? track.playbackRate : 1;
      const reportedPosition = exact ? track.positionMs! : minutesAgo * 60000;
      const sameTrack = clock?.id === track.id ? clock : undefined;
      const priorPosition = sameTrack?.pausedAt === undefined
         ? (sameTrack ? (now - sameTrack.start) * sameTrack.rate : reportedPosition)
         : sameTrack.lastPosition;
      const sought = exact && Math.abs(reportedPosition - priorPosition) > 2000;
      const fallbackJump = !exact && sameTrack &&
         (minutesAgo < sameTrack.minutesAgo || minutesAgo > sameTrack.minutesAgo + 1);
      const changed = !sameTrack || sameTrack.rate !== rate || sameTrack.exact !== exact ||
         Boolean(sameTrack.pausedAt) !== paused || sought || fallbackJump;
      const position = exact || !sameTrack || fallbackJump ? reportedPosition : priorPosition;
      const start = changed ? now - position / rate : sameTrack.start;
      const pausedAt = paused ? sameTrack?.pausedAt ?? now : undefined;
      clock = { id: track.id, start, pausedAt, rate, minutesAgo, exact, lastPosition: position };
      if (pausedAt !== undefined) {
         return settings.nd_hideOnPause ? null : { start: Math.floor(pausedAt / 1000) };
      }
      // Servers without playbackReport may keep returning a completed track.
      const elapsed = Math.max(0, (now - start) * rate);
      if (duration !== undefined && elapsed >= duration) return null;
      const time = timeline(elapsed, duration, rate, now);
      return time;
   }

   return async (): Promise<Update | null> => {
      const base = server(settings.nd_serverUrl);
      const username = settings.nd_username.trim();
      if (!base || !username || !(settings.nd_apiKey || settings.nd_password)) {
         clock = undefined;
         return null;
      }
      let auth: Record<string, string>;
      if (settings.nd_apiKey) {
         auth = { apiKey: settings.nd_apiKey };
      } else {
         const { salt, token } = presence.subsonicToken(settings.nd_password);
         auth = { u: username, s: salt, t: token };
      }
      const params = query({ ...auth, v: "1.16.1", c: "sunbird-rpc", f: "json" });
      const data = (await json<NowPlaying>(fetch, `${base}/rest/getNowPlaying?${params}`))["subsonic-response"];
      if (data?.status !== "ok") throw new Error("Navidrome rejected the request");
      const entries = (data.nowPlaying?.entry ?? []).filter(entry =>
         entry.id && entry.username?.toLowerCase() === username.toLowerCase() &&
         !["stopped", "expired"].includes(entry.state?.toLowerCase() ?? ""));
      const track = entries.find(entry => entry.state?.toLowerCase() !== "paused") ?? entries[0];
      if (!track) {
         clock = undefined;
         return null;
      }

      const paused = track.state?.toLowerCase() === "paused";
      const time = timestamps(track, paused, Date.now());
      if (time === null) return null;
      const fields = {
         song: track.title, artist: track.artist, album: settings.nd_showAlbum ? track.album : undefined, year: track.year,
         quality: [track.suffix?.toUpperCase(), track.bitRate ? `${track.bitRate} kbps` : undefined].filter(Boolean).join(" "),
      };
      const status = paused ? 2 : settings.nd_statusDisplayType === "track" ? 2
         : settings.nd_statusDisplayType === "artist" ? 1 : 0;
      const app = settings.nd_clientId.trim() || "1470554657506984069";
      const details = template(settings.nd_detailsString, fields) ?? template(settings.nd_nameString, fields);
      const artist = template(settings.nd_stateString, fields);
      const cover = await artwork(track);
      return {
         app,
         activity: {
            type: paused ? 0 : type(settings.nd_activityType, 2),
            details: paused ? text(`${details ?? "Navidrome"} (Paused)`) : details,
            state: artist,
            status_display_type: status,
            timestamps: time,
            assets: {
               large_image: cover ?? "navidrome",
               large_text: settings.nd_showAlbum ? template(settings.nd_largeTextString, fields) : undefined,
               ...(settings.nd_showSmallImage ? { small_image: "navidrome", small_text: "Navidrome" } : {}),
            },
         },
      };
   };
}
