import {
  createContext,
  useContext,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import type { ExternalTargetConfig } from "../contracts.js";
import { sameTarget } from "../contracts/targets.js";
import { useResource } from "./api.js";

interface PendingEdit {
  id?: string;
  target: ExternalTargetConfig;
}

interface CatalogState {
  revision: number;
  pending: PendingEdit[];
}
const initial: CatalogState = { revision: 0, pending: [] };

export const ExternalCatalog = createContext<{
  state: CatalogState;
  update: Dispatch<SetStateAction<CatalogState>>;
}>({
  state: initial,
  update() {
    throw new Error("External catalog updates require an open workspace.");
  },
});

export function ExternalCatalogProvider({ children }: { children: ReactNode }) {
  const [state, update] = useState(initial);
  return (
    <ExternalCatalog.Provider value={{ state, update }}>
      {children}
    </ExternalCatalog.Provider>
  );
}

// The editor can close while the command is running. Keep the old record
// unavailable until the save settles and the list reflects the new revision.
export function useCatalogMutation() {
  const { update } = useContext(ExternalCatalog);
  return async function mutate<T>(
    operation: () => Promise<T>,
    previous?: PendingEdit,
  ) {
    const edit = previous && { id: previous.id, target: previous.target };
    if (edit)
      update((state) => ({ ...state, pending: [...state.pending, edit] }));
    try {
      return await operation();
    } finally {
      update((state) => ({
        revision: state.revision + 1,
        pending: state.pending.filter((record) => record !== edit),
      }));
    }
  };
}

export function useExternalAgents() {
  const { state } = useContext(ExternalCatalog);
  const resource = useResource("targets.list", {}, undefined, true, {
    refreshOn: String(state.revision),
  });
  return {
    ...resource,
    saving: (id: string) => state.pending.some((record) => record.id === id),
  };
}

export function useTargetSaving(
  target?: ExternalTargetConfig,
  recordId?: string,
) {
  const { state } = useContext(ExternalCatalog);
  return state.pending.some(
    (record) =>
      (!recordId || !record.id || record.id === recordId) &&
      sameTarget(record.target, target),
  );
}
