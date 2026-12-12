import { useCallback, useEffect, useState } from "react";
import type {
  ObservationEvent,
  CommandInput,
  CommandResultMap,
  RunRecord,
  RunObservation,
  RunView,
} from "../contracts.js";
import { command } from "./api.js";
export function mergeRunObservation(
  original: RunRecord,
  update: RunObservation,
): RunView {
  return { ...update, run: { ...update.run, manifest: original.manifest } };
}

export function mergeEvents(
  previous: ObservationEvent[],
  incoming: ObservationEvent[],
): ObservationEvent[] {
  return [
    ...new Map(
      [...previous, ...incoming].map((event) => [event.sequence, event]),
    ).values(),
  ].sort((a, b) => a.sequence - b.sequence);
}

export function useObservation<
  K extends "runs.get" | "research.get" | "runs.attempt-events",
>(operation: K, input: CommandInput<K>, enabled = true) {
  const key = JSON.stringify(input);
  const requestKey = `${operation}:${key}`;
  const [loaded, setLoaded] = useState<{
    key: string;
    data: CommandResultMap[K];
  } | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: Error } | null>(
    null,
  );
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => {
    if (!enabled) return;
    let cursor = 0;
    let events: ObservationEvent[] = [];
    let originalRun: RunRecord | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const load = async () => {
      let delay = 1500;
      try {
        const request = { ...JSON.parse(key), cursor };
        let next: CommandResultMap[K];
        if (operation === "runs.get" && originalRun)
          next = mergeRunObservation(
            originalRun,
            await command("runs.observe", request, controller.signal),
          ) as CommandResultMap[K];
        else {
          next = await command(operation, request, controller.signal);
          if (operation === "runs.get") originalRun = (next as RunView).run;
        }
        if (controller.signal.aborted) return;
        cursor = next.cursor;
        if (next.events.length) events = mergeEvents(events, next.events);
        setLoaded({ key: requestKey, data: { ...next, events } });
        setFailure(null);
        if (next.events.length >= 200) delay = 0;
      } catch (cause) {
        if (!controller.signal.aborted)
          setFailure({
            key: requestKey,
            error: cause instanceof Error ? cause : new Error(String(cause)),
          });
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => {
          void load();
        }, delay);
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [operation, key, requestKey, version, enabled]);
  return {
    data: enabled && loaded?.key === requestKey ? loaded.data : null,
    error: enabled && failure?.key === requestKey ? failure.error : null,
    refresh,
  };
}
