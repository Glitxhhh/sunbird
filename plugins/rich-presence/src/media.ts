import { elapsed, finite, json, publicImage, server, template, text, timeline, type } from "./model";
import type { Caller, Update } from "./model";
import type { Settings } from "./settings";

interface AudiobookSession {
   updatedAt?: number;
   isFinished?: boolean;
   libraryItemId?: string;
   duration?: number;
   currentTime?: number;
   mediaMetadata?: {
      title?: string;
      author?: string;
      publisher?: string;
      series?: { name?: string }[];
   };
}

export function audiobookshelf(settings: Settings, fetch: Caller) {
   let login: { base: string; user: string; password: string; token: string } | undefined;
   return async (): Promise<Update | null> => {
      const base = server(settings.abs_serverUrl);
      const user = settings.abs_username.trim();
      const password = settings.abs_password;
      const configuredToken = settings.abs_apiToken;
      if (!base || (!configuredToken && !(user && password))) {
         login = undefined;
         return null;
      }
      const authenticate = async () => {
         const response = await json<{ user?: { token?: string } }>(fetch, `${base}/login`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: { username: user, password },
         });
         const token = response.user?.token;
         if (!token) throw new Error("Audiobookshelf login did not return a token");
         login = { base, user, password, token };
         return token;
      };
      const fetchSessions = (token: string) => fetch(`${base}/api/me/listening-sessions`, {
         headers: { Authorization: `Bearer ${token}` }, redirect: "manual",
      });
      const saved = login?.base === base && login.user === user && login.password === password ? login.token : undefined;
      let response = await fetchSessions(configuredToken || saved || await authenticate());
      if ((response.status === 401 || response.status === 403) && !configuredToken && saved) {
         login = undefined;
         response = await fetchSessions(await authenticate());
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const now = Date.now();
      const { sessions = [] } = response.json<{ sessions?: AudiobookSession[] }>();
      const session = sessions.filter(item => !item.isFinished && item.mediaMetadata &&
         finite(item.updatedAt) && Math.abs(now - item.updatedAt) <= 30_000)
         .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
      if (!session) return null;
      const media = session.mediaMetadata!;
      const author = media.author || media.publisher;
      const series = media.series?.[0]?.name;
      const position = finite(session.currentTime) ? session.currentTime * 1000 + Math.max(0, now - (session.updatedAt ?? now)) : undefined;
      const duration = finite(session.duration) ? session.duration * 1000 : undefined;
      if (position !== undefined && duration !== undefined && duration > 0 && position >= duration) return null;
      return {
         app: "1381423044907503636",
         activity: {
            type: 2,
            details: text(media.title) ?? "Audiobook",
            state: text([series, author].filter(Boolean).join(" • ")),
            timestamps: timeline(position, duration, 1, now),
            assets: {
               large_image: (settings.abs_showCover && session.libraryItemId
                  ? publicImage(`${base}/api/items/${encodeURIComponent(session.libraryItemId)}/cover`) : undefined) ?? "audiobookshelf",
               large_text: text(series || author),
            },
         },
      };
   };
}

interface JellyfinSession {
   UserId?: string;
   LastActivityDate?: string;
   PlayState?: { IsPaused?: boolean; PositionTicks?: number };
   NowPlayingItem?: {
      Id?: string;
      SeriesId?: string;
      Type?: string;
      Name?: string;
      SeriesName?: string;
      Artists?: string[];
      AlbumArtist?: string;
      Album?: string;
      ProductionYear?: number;
      ParentIndexNumber?: number;
      IndexNumber?: number;
      RunTimeTicks?: number;
   };
}

function episodeNumber(season: number | undefined, episode: number | undefined, format: string): string | undefined {
   if (format === "off") return;
   const s = finite(season) ? String(season) : undefined;
   const e = finite(episode) ? String(episode) : undefined;
   if (format === "fulltext") {
      return [s ? `Season ${s}` : undefined, e ? `Episode ${e}` : undefined].filter(Boolean).join(" ");
   }
   if (format === "short" && s && e) return `${s}x${e.padStart(2, "0")}`;
   return (s ? `S${s.padStart(2, "0")}` : "") + (e ? `E${e.padStart(2, "0")}` : "");
}

export async function jellyfin(settings: Settings, fetch: Caller): Promise<Update | null> {
   const base = server(settings.jf_serverUrl);
   const userId = settings.jf_userId.trim().toLowerCase();
   if (!base || !settings.jf_apiKey || !userId) return null;
   const sessions = await json<JellyfinSession[]>(fetch, `${base}/Sessions`, {
      headers: { Accept: "application/json", "X-Emby-Token": settings.jf_apiKey },
   });
   const mine = sessions.filter(session => session.UserId?.toLowerCase() === userId && session.NowPlayingItem)
      .sort((a, b) => (Date.parse(b.LastActivityDate ?? "") || 0) - (Date.parse(a.LastActivityDate ?? "") || 0));
   const session = mine.find(entry => !entry.PlayState?.IsPaused) ?? mine[0];
   const item = session?.NowPlayingItem;
   if (!item) return null;
   const paused = Boolean(session.PlayState?.IsPaused);
   if (paused && !settings.jf_showPausedState) return null;
   const audio = item.Type === "Audio";
   const episode = item.Type === "Episode";
   const privateMode = settings.jf_privacyMode;
   const artist = item.Artists?.[0] || item.AlbumArtist;
   const name = item.Name ?? "Jellyfin";
   const generic = audio ? "Listening to music" : episode ? "Watching a TV show" : "Watching a movie";
   const episodeLine = episodeNumber(item.ParentIndexNumber, item.IndexNumber, settings.jf_episodeFormat);
   const defaultTitle = episode ? item.SeriesName ?? name : name;
   let details = defaultTitle;
   if (settings.jf_nameDisplay === "custom") {
      details = template(settings.jf_customName, {
         name, series: item.SeriesName, season: item.ParentIndexNumber, episode: item.IndexNumber,
         artist, album: item.Album, year: item.ProductionYear,
      }) ?? defaultTitle;
   } else if (settings.jf_nameDisplay === "full" && audio && artist) {
      details = `${artist} – ${name}`;
   } else if (settings.jf_nameDisplay === "full" && episode && item.SeriesName && settings.jf_showEpisodeName) {
      details = `${item.SeriesName} – ${name}`;
   }
   const state = episode ? [episodeLine, settings.jf_showEpisodeName ? name : undefined].filter(Boolean).join(" – ")
      : artist || (item.ProductionYear ? String(item.ProductionYear) : undefined);
   const coverId = episode && settings.jf_coverType === "series" ? item.SeriesId ?? item.Id : item.Id;
   const position = finite(session.PlayState?.PositionTicks) ? session.PlayState.PositionTicks / 10_000 : undefined;
   const duration = finite(item.RunTimeTicks) ? item.RunTimeTicks / 10_000 : undefined;
   return {
      app: "1381368130164625469",
      activity: {
         type: type(settings.jf_overrideType, audio ? 2 : 3),
         details: text(`${privateMode ? generic : details}${paused ? " (Paused)" : ""}`),
         state: privateMode ? undefined : text([state, paused ? elapsed(position, duration) : undefined].filter(Boolean).join(" – ")),
         timestamps: paused || privateMode ? undefined : timeline(position, duration),
         ...(privateMode ? {} : {
            assets: {
               large_image: coverId && settings.jf_coverType !== "off"
                  ? publicImage(`${base}/Items/${encodeURIComponent(coverId)}/Images/Primary`) : undefined,
               large_text: text(item.Album || item.SeriesName),
            },
         }),
      },
   };
}

interface PlexSession {
   type?: string;
   title?: string;
   grandparentTitle?: string;
   parentTitle?: string;
   originalTitle?: string;
   parentIndex?: number;
   index?: number;
   year?: number;
   duration?: number;
   viewOffset?: number;
   thumb?: string;
   parentThumb?: string;
   grandparentThumb?: string;
   User?: { title?: string };
   Player?: { state?: string };
}

export async function plex(settings: Settings, fetch: Caller): Promise<Update | null> {
   const base = server(settings.px_serverUrl);
   const username = settings.px_username.trim().toLowerCase();
   if (!base || !settings.px_token || !username) return null;
   const response = await json<{ MediaContainer?: { Metadata?: PlexSession[] } }>(fetch, `${base}/status/sessions`, {
      headers: { Accept: "application/json", "X-Plex-Token": settings.px_token },
   });
   const mine = (response.MediaContainer?.Metadata ?? []).filter(session =>
      session.User?.title?.toLowerCase() === username && session.Player?.state !== "stopped");
   const session = mine.find(entry => entry.Player?.state === "playing") ?? mine[0];
   if (!session) return null;
   const paused = session.Player?.state === "paused";
   if (paused && !settings.px_showPausedState) return null;
   const audio = session.type === "track";
   const episode = session.type === "episode";
   const title = session.title ?? "Plex";
   const generic = audio ? "Listening to music" : episode ? "Watching a TV show" : "Watching a movie";
   const details = settings.px_privacyMode ? generic : episode ? session.grandparentTitle ?? title : title;
   const episodeLine = episodeNumber(session.parentIndex, session.index, "long");
   const state = episode ? [episodeLine, settings.px_showEpisodeName ? title : undefined].filter(Boolean).join(" – ")
      : audio ? session.originalTitle || session.grandparentTitle : session.year ? String(session.year) : undefined;
   const thumb = episode ? session.grandparentThumb : audio ? session.parentThumb : session.thumb;
   const cover = thumb ? publicImage(settings.px_coverUrl.replaceAll("{thumb}", encodeURIComponent(thumb))) : undefined;
   return {
      app: "1571314810077843628",
      activity: {
         type: audio ? 2 : 3,
         details: text(`${details}${paused ? " (Paused)" : ""}`),
         state: settings.px_privacyMode ? undefined : text([state, paused ? elapsed(session.viewOffset, session.duration) : undefined].filter(Boolean).join(" – ")),
         timestamps: paused || settings.px_privacyMode ? undefined : timeline(session.viewOffset, session.duration),
         assets: settings.px_privacyMode ? { large_image: "plex" } : { large_image: cover ?? "plex", large_text: text(session.parentTitle) },
      },
   };
}
