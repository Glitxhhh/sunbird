import { audiobookshelf, jellyfin, plex } from "./media";
import { navidrome } from "./navidrome";
import { gensokyoRadio, osu, statsfm } from "./public-providers";
import { schema } from "./settings";
import type { Caller, Update } from "./model";

const presence = phoenix.presence;

if (presence) {
   start(presence);
} else {
   phoenix.log.warn("Rich Presence needs a Desktop Phoenix loader with local RPC support.");
}

function start(rpc: Phoenix.RichPresence) {
   type Slot = "abs" | "tosu" | "sfm" | "jf" | "gr" | "nd" | "px";

   interface Provider {
      key: Slot;
      title: string;
      poll(): Promise<Update | null>;
      interval(): number;
      configured(): boolean;
   }

   interface Status {
      revision: number;
      next: number;
      running: boolean;
      errors: number;
      changed: boolean;
      sent?: string;
      refreshed: number;
   }

   function status(): Status {
      return { revision: 0, next: 0, running: false, errors: 0, changed: false, refreshed: 0 };
   }

   const statuses = { abs: status(), tosu: status(), sfm: status(), jf: status(), gr: status(), nd: status(), px: status() };
   let stopped = false;
   let scheduler = false;
   let navidromeArtworkReady = false;

   for (const [key, spec] of Object.entries(schema)) {
      Object.assign(spec, { onChange: () => changed(key) });
   }
   const settings = phoenix.settings.define(schema);

   function changed(key: string) {
      for (const [slot, state] of Object.entries(statuses)) {
         if (key === "enabled" || key.startsWith(`${slot}_`)) {
            state.revision++;
            state.next = 0;
            state.errors = 0;
            state.changed = true;
         }
      }
      void run();
   }

   // Use a single scheduler to avoid overlapping requests to any provider.
   const fetch: Caller = (url, init) => phoenix.fetch(url, init);
   const navidromeProvider: Provider = {
      key: "nd",
      title: "Navidrome",
      poll: navidrome(settings, fetch, rpc, refreshNavidromeArtwork),
      interval: () => Number(settings.nd_refreshInterval),
      configured: () => !!(settings.nd_serverUrl && settings.nd_username && (settings.nd_apiKey || settings.nd_password)),
   };
   const suppliers: Provider[] = [
      { key: "abs", title: "Audiobookshelf", poll: audiobookshelf(settings, fetch), interval: () => 10,
         configured: () => !!(settings.abs_serverUrl && (settings.abs_apiToken || (settings.abs_username && settings.abs_password))) },
      { key: "tosu", title: "osu!", poll: () => osu(settings, fetch), interval: () => 3,
         configured: () => !!settings.tosu_serverUrl.trim() },
      { key: "jf", title: "Jellyfin", poll: () => jellyfin(settings, fetch), interval: () => 10,
         configured: () => !!(settings.jf_serverUrl && settings.jf_apiKey && settings.jf_userId) },
      { key: "gr", title: "Gensokyo Radio", poll: () => gensokyoRadio(fetch), interval: () => settings.gr_refreshInterval,
         configured: () => true },
      navidromeProvider,
      { key: "px", title: "Plex", poll: () => plex(settings, fetch), interval: () => 10,
         configured: () => !!(settings.px_serverUrl && settings.px_token && settings.px_username) },
      { key: "sfm", title: "Stats.fm", poll: () => statsfm(settings, fetch), interval: () => 10,
         configured: () => !!settings.sfm_username.trim() },
   ];

   function seconds(value: number, minimum: number): number {
      return Number.isFinite(value) ? Math.max(minimum, Math.min(300, value)) : 10;
   }

   function enabled(provider: Provider): boolean {
      return settings.enabled && settings[`${provider.key}_enabled`] && provider.configured();
   }

   function suppressed(provider: Provider): boolean {
      return provider.key === "sfm" && settings.sfm_yieldToOtherProviders &&
         suppliers.some(other => other.key !== "sfm" && enabled(other) && statuses[other.key].sent !== undefined);
   }

   function refreshNavidromeArtwork() {
      if (stopped || !enabled(navidromeProvider) || statuses.nd.errors) return;
      navidromeArtworkReady = statuses.nd.running;
      if (!navidromeArtworkReady) void poll(navidromeProvider);
   }

   async function clear(key: Slot, state: Status) {
      if (!state.sent) return;
      state.sent = undefined;
      await rpc.clear(key);
   }

   async function poll(provider: Provider) {
      const { key } = provider;
      const state = statuses[key];
      const startedAt = Date.now();
      state.running = true;
      const revision = state.revision;
      try {
         if (state.changed) {
            state.changed = false;
            await clear(key, state);
            if (stopped || state.revision !== revision) return;
         }
         if (!enabled(provider) || suppressed(provider)) {
            await clear(key, state);
            return;
         }
         const update = await provider.poll();
         if (stopped || revision !== state.revision || !enabled(provider) || suppressed(provider)) return;

         if (!update) {
            await clear(key, state);
         } else {
            const signature = JSON.stringify(update);
            const now = Date.now();
            if (signature !== state.sent || now - state.refreshed >= 60000) {
               await rpc.set(key, update.app, update.activity);
               state.sent = signature;
               state.refreshed = now;
            }
         }
         state.errors = 0;
      } catch {
         // HTTP errors and JSON payloads can include credential-derived tokens.
         if (!stopped && state.revision === revision && enabled(provider)) {
            if (state.errors === 0) phoenix.log.warn(`${provider.title} could not update Rich Presence. Check its settings and the Discord connection.`);
            state.errors = Math.min(state.errors + 1, 4);
            try { await clear(key, state); } catch { /* Closing the RPC socket also removes this activity. */ }
         }
      } finally {
         if (!stopped && state.revision !== revision) {
            try { await clear(key, state); } catch { /* The native session has already been dropped. */ }
         }
         state.running = false;
         const backoff = state.errors ? Math.min(60, 5 * 2 ** state.errors) : 0;
         const minimum = key === "nd" ? 0.5 : 3;
         state.next = state.revision === revision
            ? Math.max(startedAt + seconds(provider.interval(), minimum) * 1000, Date.now() + backoff * 1000)
            : 0;
         if (key === "nd" && navidromeArtworkReady) {
            navidromeArtworkReady = false;
            if (state.revision === revision) refreshNavidromeArtwork();
         }
      }
   }

   async function run() {
      if (scheduler || stopped) return;
      scheduler = true;
      try {
         while (!stopped) {
            const now = Date.now();
            let scheduled = false;
            for (const provider of suppliers) {
               const state = statuses[provider.key];
               const active = enabled(provider) && !suppressed(provider);
               scheduled ||= active || state.running || state.sent !== undefined;
               if (!state.running && (active ? now >= state.next : state.sent !== undefined)) {
                  void poll(provider);
               }
            }
            if (!scheduled) break;
            const fastNavidrome = enabled(navidromeProvider) && settings.nd_refreshInterval === "0.5";
            await phoenix.sleep(fastNavidrome ? 500 : 1000);
         }
      } finally {
         scheduler = false;
      }
   }

   phoenix.onUnload(() => { stopped = true; });
   void run();
}
