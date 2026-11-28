function toggle(title: string, defaultValue = false, description?: string) {
   return { type: "switch", title, default: defaultValue, description } as const;
}

function field(title: string, defaultValue = "", description?: string) {
   return { type: "text", title, default: defaultValue, description } as const;
}

function secret(title: string) {
   return { type: "secret", title } as const;
}

function select(title: string, options: Record<string, string>, defaultValue: string) {
   return { type: "select", title, options: Object.entries(options).map(([value, label]) => ({ value, label })), default: defaultValue } as const;
}

function interval(title: string, defaultValue: number) {
   return { type: "number", title, default: defaultValue, description: "Seconds between updates (3–300)" } as const;
}

const activityTypes = { "0": "Playing", "2": "Listening", "3": "Watching", "5": "Competing" };

export const schema = {
   enabled: toggle("Share activity on Discord", true),
   abs_enabled: toggle("Audiobookshelf"),
   abs_serverUrl: field("Audiobookshelf server URL"),
   abs_apiToken: secret("Audiobookshelf API token"),
   abs_username: field("Audiobookshelf username (password login)"),
   abs_password: secret("Audiobookshelf password"),
   abs_showCover: toggle("Audiobookshelf public cover art"),
   tosu_enabled: toggle("osu! (tosu)"),
   tosu_serverUrl: field("tosu server URL", "http://127.0.0.1:24050"),
   tosu_privacyMode: toggle("osu! hide player names", false),
   sfm_enabled: toggle("Stats.fm"),
   sfm_username: field("Stats.fm username"),
   sfm_shareUsername: toggle("Stats.fm profile button"),
   sfm_shareSong: toggle("Stats.fm track button", true),
   sfm_yieldToOtherProviders: toggle("Stats.fm yield to other Rich Presence providers"),
   sfm_statusName: field("Stats.fm custom status name", "Stats.fm"),
   sfm_nameFormat: select("Stats.fm status format", { app: "Custom status", artistFirst: "Artist – Track", songFirst: "Track – Artist", artist: "Artist", song: "Track", album: "Album" }, "app"),
   sfm_useListeningStatus: toggle("Stats.fm show as Listening", true),
   sfm_missingArt: select("Stats.fm artwork fallback", { logo: "Logo", placeholder: "Placeholder", none: "None" }, "logo"),
   sfm_showLogo: toggle("Stats.fm small logo", true),
   sfm_alwaysHideArt: toggle("Stats.fm hide album art"),
   jf_enabled: toggle("Jellyfin"),
   jf_serverUrl: field("Jellyfin server URL"),
   jf_apiKey: secret("Jellyfin API key"),
   jf_userId: field("Jellyfin user ID"),
   jf_nameDisplay: select("Jellyfin name format", { default: "Server application", full: "Full media name", custom: "Custom" }, "default"),
   jf_customName: field("Jellyfin name template", "{name} on Jellyfin", "Fields: {name}, {series}, {season}, {episode}, {artist}, {album}, {year}"),
   jf_coverType: select("Jellyfin artwork", { off: "None", series: "Public series cover", item: "Public item cover" }, "off"),
   jf_episodeFormat: select("Jellyfin episode numbering", { long: "S01E02", short: "1x02", fulltext: "Season 1 Episode 2", off: "None" }, "long"),
   jf_showEpisodeName: toggle("Jellyfin show episode title"),
   jf_overrideType: select("Jellyfin activity type", { auto: "Auto", ...activityTypes }, "auto"),
   jf_showPausedState: toggle("Jellyfin show paused media", true),
   jf_privacyMode: toggle("Jellyfin hide media details"),
   px_enabled: toggle("Plex"),
   px_serverUrl: field("Plex server URL"),
   px_token: secret("Plex token"),
   px_username: field("Plex username"),
   px_showEpisodeName: toggle("Plex show episode title"),
   px_coverUrl: field("Plex public artwork URL template", "", "Optional. Use {thumb} for the encoded artwork path. Do not include a token."),
   px_showPausedState: toggle("Plex show paused media", true),
   px_privacyMode: toggle("Plex hide media details"),
   gr_enabled: toggle("Gensokyo Radio"),
   gr_refreshInterval: interval("Gensokyo Radio poll interval", 15),
   nd_enabled: toggle("Navidrome"),
   nd_serverUrl: field("Navidrome server URL"),
   nd_username: field("Navidrome username"),
   nd_password: secret("Navidrome password"),
   nd_apiKey: secret("Navidrome OpenSubsonic API key"),
   nd_clientId: field("Navidrome Discord application ID"),
   nd_showSmallImage: toggle("Navidrome small logo"),
   nd_showAlbum: toggle("Navidrome show album", true),
   nd_albumArtMode: select("Navidrome artwork", { instance: "Navidrome server", none: "Logo", lastfm: "Last.fm", public: "Public cover URL" }, "instance"),
   nd_publicCoverUrl: field("Navidrome public artwork URL template", "", "Use {coverArt} or {id}. Do not include credentials."),
   nd_lastfmApiKey: secret("Last.fm API key"),
   nd_refreshInterval: {
      type: "select",
      title: "Navidrome status fetch interval",
      options: [
         { value: "0.5", label: "0.5 seconds" },
         { value: "1", label: "1 second" },
         { value: "2", label: "2 seconds" },
         { value: "5", label: "5 seconds" },
         { value: "10", label: "10 seconds" },
      ],
      default: "10",
   } as const,
   nd_activityType: select("Navidrome activity type", activityTypes, "2"),
   nd_nameString: field("Navidrome status name", "Navidrome"),
   nd_detailsString: field("Navidrome track line", "{song}"),
   nd_stateString: field("Navidrome artist line", "{artist}"),
   nd_largeTextString: field("Navidrome album line", "{album}"),
   nd_statusDisplayType: select("Navidrome profile status line", { off: "App name", track: "Track line", artist: "Artist line" }, "off"),
   nd_hideOnPause: toggle("Navidrome hide on pause", true),
};

export type Settings = Phoenix.SettingValues<typeof schema>;
