import { useCallback, useEffect, useState } from "react";
import { serializeCommand } from "../contracts/command-input.js";
import type {
  CommandInput,
  CommandName,
  CommandResultMap,
} from "../contracts.js";

export async function command<K extends CommandName>(
  operation: K,
  input: CommandInput<K>,
  signal?: AbortSignal,
): Promise<CommandResultMap[K]> {
  const response = await fetch(`/api/commands/${operation}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: serializeCommand(input),
    signal,
  });
  const body = await response.json();
  if (!response.ok)
    throw Object.assign(
      new Error(body.error?.message ?? `Request failed (${response.status}).`),
      { code: body.error?.code },
    );
  return body as CommandResultMap[K];
}

export function useResource<K extends CommandName>(
  operation: K,
  input: CommandInput<K>,
  interval?: number,
  enabled = true,
  revision?: string | { refreshOn: string | undefined; resetOn?: number },
) {
  const key = serializeCommand(input);
  const reset = typeof revision === "object" ? revision.resetOn : undefined;
  const inputKey = `${operation}:${key}${reset === undefined ? "" : `:${reset}`}`;
  const versionKey =
    typeof revision === "object" ? revision.refreshOn : revision;
  const resourceKey =
    versionKey === undefined ? inputKey : `${inputKey}:${versionKey}`;
  // A refresh keeps the same input's data mounted. A revision replaces it.
  const dataKey = typeof revision === "object" ? inputKey : resourceKey;
  const [loaded, setLoaded] = useState<{
    data: CommandResultMap[K];
    dataKey: string;
    resourceKey: string;
    version: number;
  } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [failedKey, setFailedKey] = useState("");
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const result = await command(
          operation,
          JSON.parse(key),
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setLoaded({ data: result, dataKey, resourceKey, version });
          setError(null);
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause : new Error(String(cause)));
          setFailedKey(resourceKey);
        }
      }
      if (!controller.signal.aborted && interval)
        timer = setTimeout(() => {
          void load();
        }, interval);
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [operation, key, resourceKey, dataKey, version, interval, enabled]);
  const visible = enabled && loaded?.dataKey === dataKey;
  return {
    data: visible ? loaded.data : null,
    stale:
      visible &&
      (loaded.resourceKey !== resourceKey || loaded.version !== version),
    error: enabled && failedKey === resourceKey ? error : null,
    refresh,
  };
}

export function navigate(path: string) {
  window.location.hash = path;
}
const currentRoute = () => window.location.hash.slice(1) || "/run";

export function useRoute() {
  const [location, setLocation] = useState(() => ({
    route: currentRoute(),
    navigation: 0,
  }));
  useEffect(() => {
    const update = () => {
      // Observe replaces local selections silently, so a new link can repeat the last route.
      const route = currentRoute();
      setLocation(({ navigation }) => ({ route, navigation: navigation + 1 }));
    };
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return location;
}
