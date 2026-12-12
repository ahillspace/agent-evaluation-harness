import { useLayoutEffect } from "react";
import { useResource } from "./api.js";

// A profile change can finish after its original bank view has closed.
const profileChanges = new EventTarget();

export function notifyJevProfileChange(bankId: string) {
  profileChanges.dispatchEvent(new Event(bankId));
}

export function useBankDetail(
  bankId?: string,
  refreshOn?: string,
  resetOn?: number,
) {
  const resource = useResource(
    "banks.get",
    { bankId: bankId ?? "" },
    undefined,
    !!bankId,
    { refreshOn, resetOn },
  );
  const { refresh } = resource;
  useLayoutEffect(() => {
    if (!bankId) return;
    profileChanges.addEventListener(bankId, refresh);
    return () => profileChanges.removeEventListener(bankId, refresh);
  }, [bankId, refresh]);
  return resource;
}
