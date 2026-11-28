import { finite, json, publicImage, query, server, template, text, type } from "./model";
import type { Activity, Caller, Update } from "./model";
import type { Settings } from "./settings";

interface Track {
   id: string;
   username?: string;
   title?: string;
   artist?: string;
   album?: string;
   albumId?: string;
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

interface AlbumInfo {
   "subsonic-response"?: {
      status: string;
      albumInfo?: { smallImageUrl?: string; mediumImageUrl?: string; largeImageUrl?: string };
   };
}

function signedCover(base: string, url: string | undefined): string | undefined {
   if (!url) return;
   const token = /^(?:https?:\/\/[\w.:[\]-]+)?(?:\/[\w.%-]+)*\/share\/img\/([\w-]+\.[\w-]+\.[\w-]+)(?:\?size=\d+)?$/.exec(url)?.[1];
   if (!token || token.length > 512) return;
   // Only the artwork token is portable. Reverse proxies can change the URL returned by getAlbumInfo2.
   return `${base}/share/img/${token}?size=300`;
}

interface Clock {
   id: string;
   start: number;
   pausedAt?: number;
   rate: number;
   minutesAgo: number;
   exact: boolean;
   starting: boolean;
   lastPosition: number;
   driftDirection: number;
}

interface Artwork {
   url?: string;
   expires: number;
   pending?: Promise<string | undefined>;
   refreshRequested?: boolean;
}

export function navidrome(
   settings: Settings,
   fetch: Caller,
   presence: Phoenix.RichPresence,
   onArtworkReady: () => void,
) {
   let clock: Clock | undefined;
   const covers = new Map<string, Artwork>();
   let pendingCovers = 0;
   let currentCoverKey: string | undefined;

   async function artwork(track: Track, base: string, username: string, params: string): Promise<string | undefined> {
      currentCoverKey = undefined;
      if (settings.nd_albumArtMode === "public") {
         return publicImage(settings.nd_publicCoverUrl
            .replaceAll("{coverArt}", encodeURIComponent(track.coverArt ?? ""))
            .replaceAll("{id}", encodeURIComponent(track.id)));
      }
      let key: string;
      let lookup: () => Promise<string | undefined>;
      if (settings.nd_albumArtMode === "instance" && track.albumId) {
         const id = track.albumId;
         key = JSON.stringify(["instance", base, username, id]);
         lookup = async () => {
            const data = await json<AlbumInfo>(fetch, `${base}/rest/getAlbumInfo2?${params}&id=${encodeURIComponent(id)}`);
            const response = data["subsonic-response"];
            if (response?.status !== "ok") return;
            const info = response.albumInfo;
            return [info?.smallImageUrl, info?.mediumImageUrl, info?.largeImageUrl]
               .map(url => signedCover(base, url)).find(Boolean);
         };
      } else if (settings.nd_albumArtMode === "lastfm" && settings.nd_lastfmApiKey && track.artist) {
         const artist = track.artist;
         const apiKey = settings.nd_lastfmApiKey;
         key = JSON.stringify(["lastfm", artist, track.album ?? track.title]);
         const getArt = async (method: string, extra: Record<string, string>) => {
            const queryString = query({ method, api_key: apiKey, artist, format: "json", ...extra });
            const response = await json<LastFmResponse>(fetch, `https://ws.audioscrobbler.com/2.0/?${queryString}`);
            const images = response.album?.image ?? response.track?.album?.image;
            return images?.slice().reverse().map(image => publicImage(image["#text"])).find(Boolean);
         };
         lookup = async () => {
            const albumArt = track.album ? await getArt("album.getinfo", { album: track.album }) : undefined;
            return albumArt ?? (track.title ? await getArt("track.getinfo", { track: track.title }) : undefined);
         };
      } else {
         return;
      }
      currentCoverKey = key;
      const cached = covers.get(key);
      if (cached?.pending || (cached && Date.now() < cached.expires)) {
         covers.delete(key);
         covers.set(key, cached);
         return coverForActivity(cached, key);
      }
      // A slow lookup for the preceding track should not hold up the new track.
      if (pendingCovers >= 2) return cached?.url;
      const entry: Artwork = { expires: 0, url: cached?.url };
      pendingCovers++;
      entry.pending = lookup().catch(() => undefined).then(url => {
         entry.url = url ?? entry.url;
         entry.expires = Date.now() + (url ? 3_600_000 : 60_000);
         entry.pending = undefined;
         pendingCovers--;
         if (entry.refreshRequested && url && currentCoverKey === key) onArtworkReady();
         return entry.url;
      });
      covers.delete(key);
      covers.set(key, entry);
      if (covers.size > 32) {
         for (const [oldest, cover] of covers) {
            if (!cover.pending) {
               covers.delete(oldest);
               break;
            }
         }
      }
      return coverForActivity(entry, key);
   }

   async function coverForActivity(entry: Artwork, key: string): Promise<string | undefined> {
      if (entry.url || !entry.pending) return entry.url;
      const url = await Promise.race([
         entry.pending,
         phoenix.sleep(300).then(() => null),
      ]);
      if (url === null) {
         // A slow cover can arrive after the activity. Refresh it without waiting for the next poll.
         entry.refreshRequested = currentCoverKey === key;
         return entry.url;
      }
      return url;
   }

   function timestamps(track: Track, paused: boolean, now: number): Activity["timestamps"] | null {
      const duration = finite(track.duration) && track.duration > 0 ? track.duration * 1000 : undefined;
      const minutesAgo = finite(track.minutesAgo) ? track.minutesAgo : 0;
      const starting = track.state?.toLowerCase() === "starting";
      const positionMs = finite(track.positionMs) ? track.positionMs : undefined;
      // Navidrome holds starting at the first reported position until the player confirms playback.
      const exact = !starting && positionMs !== undefined;
      const rate = finite(track.playbackRate) && track.playbackRate > 0 ? track.playbackRate : 1;
      const reportedPosition = exact ? positionMs : Math.max(minutesAgo * 60000, positionMs ?? 0);
      const sameTrack = clock?.id === track.id && (!starting || clock.starting || clock.pausedAt !== undefined)
         ? clock : undefined;
      const priorPosition = sameTrack?.pausedAt === undefined
         ? (sameTrack ? (now - sameTrack.start) * sameTrack.rate : reportedPosition)
         : sameTrack.lastPosition;
      const drift = exact ? (reportedPosition - priorPosition) / rate : 0;
      const driftDirection = !paused && Math.abs(drift) > 500 ? Math.sign(drift) : 0;
      // A single small correction can be request jitter. Sustained drift should not wait for a seek.
      const resync = Math.abs(drift) > 2000 || (driftDirection !== 0 && driftDirection === sameTrack?.driftDirection);
      const fallbackJump = !exact && sameTrack &&
         (minutesAgo < sameTrack.minutesAgo || minutesAgo > sameTrack.minutesAgo + 1);
      const changed = !sameTrack || sameTrack.rate !== rate || sameTrack.exact !== exact ||
         Boolean(sameTrack.pausedAt) !== paused || resync || fallbackJump;
      const position = exact || !sameTrack || fallbackJump ? reportedPosition : priorPosition;
      const start = changed ? now - position / rate : sameTrack.start;
      const pausedAt = paused ? sameTrack?.pausedAt ?? now : undefined;
      clock = { id: track.id, start, pausedAt, rate, minutesAgo, exact, starting, lastPosition: position,
         driftDirection: changed ? 0 : driftDirection };
      if (pausedAt !== undefined) {
         return settings.nd_hideOnPause ? null : { start: Math.floor(pausedAt / 1000) };
      }
      // Servers without playbackReport may keep returning a completed track.
      const elapsed = Math.max(0, (now - start) * rate);
      if (duration !== undefined && elapsed >= duration) return null;
      if (!finite(start)) return;
      const startSeconds = Math.round(start / 1000);
      const endSeconds = duration === undefined ? undefined : startSeconds + Math.max(1, Math.round(duration / rate / 1000));
      return { start: startSeconds, end: endSeconds };
   }

   return async (): Promise<Update | null> => {
      const base = server(settings.nd_serverUrl);
      const username = settings.nd_username.trim();
      if (!base || !username || !(settings.nd_apiKey || settings.nd_password)) {
         clock = undefined;
         currentCoverKey = undefined;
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
         currentCoverKey = undefined;
         return null;
      }

      const paused = track.state?.toLowerCase() === "paused";
      const time = timestamps(track, paused, Date.now());
      if (time === null) {
         currentCoverKey = undefined;
         return null;
      }
      const fields = {
         song: track.title, artist: track.artist, album: settings.nd_showAlbum ? track.album : undefined, year: track.year,
         quality: [track.suffix?.toUpperCase(), track.bitRate ? `${track.bitRate} kbps` : undefined].filter(Boolean).join(" "),
      };
      const app = settings.nd_clientId.trim() || "1470554657506984069";
      const statusLine = settings.nd_statusDisplayType;
      const song = template(settings.nd_detailsString, fields) ?? (statusLine === "track" ? text(track.title) : undefined);
      const artist = template(settings.nd_stateString, fields) ?? (statusLine === "artist" ? text(track.artist) : undefined);
      const details = song ?? template(settings.nd_nameString, fields);
      const status = paused || (statusLine === "track" && song) ? 2 : statusLine === "artist" && artist ? 1 : 0;
      const cover = await artwork(track, base, username, params);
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
