import { useEffect, useState } from "react";
import { call, on } from "./bus";
import { inTauri } from "./native";

export type UpdatePhase = "idle" | "checking" | "available" | "downloading" | "ready" | "up-to-date" | "installing" | "error";

export interface UpdateStatus {
  phase: UpdatePhase;
  version: string | null;
  currentVersion: string;
  body: string | null;
  date: string | null;
  downloaded: number;
  total: number | null;
  error: string | null;
}

/** Subscribes to native update status broadcasts (`update-state`). */
export function useUpdateState(): UpdateStatus | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    call<UpdateStatus>("app_update_state")
      .then((s) => alive && setStatus(s))
      .catch(() => {});
    let off: (() => void) | undefined;
    on<UpdateStatus>("update-state", (s) => alive && setStatus(s)).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, []);
  return status;
}

export function checkForUpdates(): Promise<UpdateStatus> {
  return call<UpdateStatus>("app_update_check", { manual: true, download: true });
}

export function installUpdate(): Promise<void> {
  return call<void>("app_update_install");
}

/** Sizes the update popup's window to the height its card needs (CSS px). */
export function fitUpdatePopup(height: number): Promise<void> {
  return call<void>("app_update_popup_fit", { height });
}

/** Closes the update popup; with `later`, background checks leave that version alone until restart. */
export function closeUpdatePopup(later: boolean): Promise<void> {
  return call<void>("app_update_popup_close", { later });
}
