/**
 * Wavis Bug Report Window Bridge
 *
 * Pop-out windows (screen share, watch-all, camera pop-out) run under a
 * restricted Tauri capability with only events and window control: no store,
 * no HTTP. They cannot read the session or submit a report themselves, so
 * their bug-report button asks the main window to open the flow instead.
 *
 * UI components must use this module instead of importing @tauri-apps/*
 * directly (see eslint no-restricted-imports fence).
 */

import { emitTo, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

const LOG = '[wavis:bug-report-bridge]';
const MAIN_WINDOW_LABEL = 'main';
const OPEN_IN_MAIN_EVENT = 'bug-report:open-in-main';

/** Windows that hold the full capability set and can run the flow locally. */
const FULL_ACCESS_WINDOW_LABELS = new Set([MAIN_WINDOW_LABEL, 'diagnostics']);

export function canRunBugReportFlowHere(): boolean {
  return FULL_ACCESS_WINDOW_LABELS.has(getCurrentWindow().label);
}

/** From a pop-out: ask the main window to open the bug report flow. */
export async function requestBugReportInMainWindow(): Promise<void> {
  await emitTo(MAIN_WINDOW_LABEL, OPEN_IN_MAIN_EVENT, {
    sourceWindow: getCurrentWindow().label,
  });
}

/**
 * In the main window: run `handler` when a pop-out asks for a bug report.
 * Returns an unsubscribe function (a no-op outside the main window).
 */
export function onBugReportRequestedFromPopout(handler: () => void): () => void {
  if (getCurrentWindow().label !== MAIN_WINDOW_LABEL) return () => {};

  let unlisten: (() => void) | null = null;
  let disposed = false;
  listen(OPEN_IN_MAIN_EVENT, () => handler())
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch((err: unknown) => console.error(LOG, 'failed to listen for pop-out requests:', err));

  return () => {
    disposed = true;
    unlisten?.();
  };
}
