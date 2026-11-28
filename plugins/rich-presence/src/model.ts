export type Activity = Phoenix.RichActivity;
export type ActivityType = Activity["type"];
export type Caller = (url: string, init?: Phoenix.FetchInit) => Promise<Phoenix.FetchResponse>;
export interface Update {
   app: string;
   activity: Activity;
}

export function text(value: string | undefined): string | undefined {
   const cleaned = value?.trim();
   if (!cleaned) return;
   return Array.from(cleaned).slice(0, 128).join("");
}

export function server(input: string, allowHttp = false): string | undefined {
   const value = input.trim();
   if (!value) return;
   const origin = value.includes("://") ? value : `https://${value}`;
   const match = /^(https?):\/\/(\[[a-f\d:]+\]|[a-z\d.-]+)(?::\d{1,5})?(?:\/[a-z\d_./%~!$&'()+,;=:-]*)?$/i.exec(origin);
   if (!match || (!allowHttp && match[1].toLowerCase() !== "https")) {
      throw new Error("Enter a server URL without credentials, query, or fragment. Use HTTPS for authenticated providers.");
   }
   return origin.replace(/\/+$/, "");
}

export function query(params: Record<string, string>): string {
   return Object.entries(params).map(([key, value]) =>
      `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

export async function json<T>(fetch: Caller, url: string, init?: Phoenix.FetchInit): Promise<T> {
   const response = await fetch(url, { ...init, redirect: "manual" });
   if (!response.ok) throw new Error(`HTTP ${response.status}`);
   return response.json<T>();
}

export function finite(value: number | undefined): value is number {
   return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function timeline(positionMs: number | undefined, durationMs?: number, rate = 1, now = Date.now()): Activity["timestamps"] {
   if (!finite(positionMs) || !finite(rate) || rate === 0 || now < positionMs / rate) return;
   const start = now - positionMs / rate;
   return {
      start: Math.floor(start / 1000),
      ...(finite(durationMs) && durationMs > positionMs
         ? { end: Math.ceil((start + durationMs / rate) / 1000) } : {}),
   };
}

export function elapsed(position: number | undefined, duration: number | undefined): string | undefined {
   if (!finite(position) || !finite(duration)) return;
   const format = (ms: number) => {
      const seconds = Math.floor(ms / 1000);
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
   };
   return `${format(position)} / ${format(duration)}`;
}

export function publicImage(url: string | undefined): string | undefined {
   if (!url || url.length > 512 || !/^https:\/\/[a-z\d.-]+(?::\d{1,5})?\/[\w./~:%!$&'()+,;=-]+$/i.test(url)) return;
   return url;
}

export function type(value: string, fallback: ActivityType): ActivityType {
   if (value === "0") return 0;
   if (value === "2") return 2;
   if (value === "3") return 3;
   if (value === "5") return 5;
   return fallback;
}

export function template(format: string, fields: Record<string, string | number | undefined>): string | undefined {
   return text(format.replace(/\{([a-z]+)\}/gi, (placeholder, key: string) =>
      Object.hasOwn(fields, key) ? String(fields[key] ?? "") : placeholder));
}
