# Rich Presence

Enable the plugin in Desktop Phoenix, then enable and configure each provider you want to share. Discord's Activity Privacy settings control who can see what you publish.

| Provider | What to enter |
|---|---|
| Audiobookshelf | HTTPS server URL and an API token, or a server username and password |
| osu! (tosu) | tosu URL, usually `http://127.0.0.1:24050` |
| Stats.fm | Public Stats.fm username |
| Jellyfin | HTTPS server URL, API key, and the user ID to match |
| Gensokyo Radio | Enable the provider while listening to the station |
| Navidrome | HTTPS server URL, username, and an OpenSubsonic API key or password |
| Plex | HTTPS server URL, Plex token, and the username to match |

Navidrome supports `{song}`, `{artist}`, `{album}`, `{year}`, and `{quality}` in its text settings. **Navidrome member list status** selects the app name, artist line, or song line that Discord uses for its short activity text. Its status fetch interval can be set to 0.5, 1, 2, 5, or 10 seconds. The default artwork mode uses the signed cover URL returned by the Navidrome server. The server's `/share/img` endpoint must be reachable by Discord. The Navidrome and Plex public cover templates accept URL path placeholders and require artwork reachable by Discord without authentication. Navidrome can also look up album art using a Last.fm key. Jellyfin and Plex have privacy settings that suppress private titles and associated artwork. Stats.fm can yield to the other providers in this plugin.

This port uses Discord's desktop RPC with the app running. The artwork keys and application IDs originate in [Equicord RichPresence](https://github.com/Equicord/Equicord/tree/main/src/equicordplugins/richPresence). The Navidrome service follows the playback state and timestamp behavior in [Equicord #1223](https://github.com/Equicord/Equicord/pull/1223) and [#1241](https://github.com/Equicord/Equicord/pull/1241).
