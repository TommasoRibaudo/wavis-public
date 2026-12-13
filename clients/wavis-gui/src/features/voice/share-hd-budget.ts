/**
 * Long-share bandwidth saver ("HD budget"), sharer side.
 *
 * A screen share runs at its full preset quality for SHARE_HD_WINDOW_MS. When
 * the window runs out, the sharer's encoder is capped to
 * SHARE_REDUCED_ENCODING for every viewer. Any viewer can ask for HD again
 * (a LiveKit data message, see livekit-media.ts), which restores full quality
 * for another SHARE_HD_WINDOW_MS. SFU egress scales with bitrate × viewers,
 * so a forgotten multi-hour share no longer costs full bitrate the whole time.
 *
 * The share's publication can be replaced mid-share (audio toggle, native
 * capture restart). The budget survives that: an unpublish only ends the
 * budget if no new screen-share publication arrives within
 * SHARE_HD_END_GRACE_MS, and a re-publish while reduced re-applies the cap to
 * the new sender.
 */

/**
 * Full-quality window. `VITE_SHARE_HD_WINDOW_MS` shortens it for manual/e2e
 * testing builds only (e.g. 60000); unset in real builds.
 */
export const SHARE_HD_WINDOW_MS =
  Number(import.meta.env.VITE_SHARE_HD_WINDOW_MS) > 0
    ? Number(import.meta.env.VITE_SHARE_HD_WINDOW_MS)
    : 30 * 60_000;
/** How often the sharer re-announces its state, so late joiners learn it. */
export const SHARE_HD_ANNOUNCE_MS = 15_000;
export const SHARE_HD_END_GRACE_MS = 10_000;
/** Reduced quality: same resolution (text stays sharp), lower bitrate/fps. */
export const SHARE_REDUCED_ENCODING = { maxBitrate: 2_500_000, maxFramerate: 30 } as const;

/** LiveKit data topic for HD-budget messages. */
export const SHARE_HD_TOPIC = 'wavis.share-hd';

/**
 * Wire messages on SHARE_HD_TOPIC.
 * - `state`: sharer → everyone. `remainingMs` is the HD time left, `null`
 *   when the share is currently reduced. Relative, so viewer clocks need not
 *   agree with the sharer's.
 * - `request`: viewer → sharer. Asks for another HD window.
 */
export type ShareHdMessage = { t: 'state'; remainingMs: number | null } | { t: 'request' };

export function parseShareHdMessage(payload: Uint8Array): ShareHdMessage | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(payload));
    if (typeof value !== 'object' || value === null) return null;
    const msg = value as { t?: unknown; remainingMs?: unknown };
    if (msg.t === 'request') return { t: 'request' };
    if (msg.t === 'state') {
      if (msg.remainingMs === null) return { t: 'state', remainingMs: null };
      if (typeof msg.remainingMs === 'number' && Number.isFinite(msg.remainingMs)) {
        return { t: 'state', remainingMs: Math.max(0, msg.remainingMs) };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function encodeShareHdMessage(msg: ShareHdMessage): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(msg));
}

export interface ShareHdBudgetDeps {
  /** Cap the current screen-share sender to SHARE_REDUCED_ENCODING. */
  applyReduced: () => void;
  /** Undo applyReduced on the current sender. */
  restoreFull: () => void;
  /** Broadcast the current state (see ShareHdMessage `state`). */
  announce: (remainingMs: number | null) => void;
}

export class ShareHdBudget {
  private active = false;
  /** Epoch ms when the HD window ends; null while reduced. */
  private hdUntilMs: number | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private endTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: ShareHdBudgetDeps) {}

  get isReduced(): boolean {
    return this.active && this.hdUntilMs === null;
  }

  /** A local screen-share video publication went live (first or replacement). */
  onSharePublished(): void {
    this.clearEndTimer();
    if (!this.active) {
      this.active = true;
      this.startHdWindow();
      this.announceTimer = setInterval(() => this.announceNow(), SHARE_HD_ANNOUNCE_MS);
    } else if (this.hdUntilMs === null) {
      // Replacement publication starts at the full publish-time encoding.
      this.deps.applyReduced();
    }
    this.announceNow();
  }

  /** The local screen-share video publication went away (maybe being replaced). */
  onShareUnpublished(): void {
    if (!this.active || this.endTimer !== null) return;
    this.endTimer = setTimeout(() => {
      this.endTimer = null;
      this.reset();
    }, SHARE_HD_END_GRACE_MS);
  }

  /** A viewer asked for HD. Restores full quality for another window. */
  requestHd(): void {
    if (!this.active) return;
    const wasReduced = this.hdUntilMs === null;
    this.startHdWindow();
    if (wasReduced) this.deps.restoreFull();
    this.announceNow();
  }

  dispose(): void {
    this.reset();
  }

  private startHdWindow(): void {
    this.hdUntilMs = Date.now() + SHARE_HD_WINDOW_MS;
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.hdUntilMs = null;
      this.deps.applyReduced();
      this.announceNow();
    }, SHARE_HD_WINDOW_MS);
  }

  private announceNow(): void {
    this.deps.announce(this.hdUntilMs === null ? null : Math.max(0, this.hdUntilMs - Date.now()));
  }

  private clearEndTimer(): void {
    if (this.endTimer === null) return;
    clearTimeout(this.endTimer);
    this.endTimer = null;
  }

  private reset(): void {
    this.active = false;
    this.hdUntilMs = null;
    this.clearEndTimer();
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
    if (this.announceTimer !== null) clearInterval(this.announceTimer);
    this.expiryTimer = null;
    this.announceTimer = null;
  }
}

/** Show the "keep HD" prompt this long before full quality ends. */
export const SHARE_HD_WARN_BEFORE_MS = 2 * 60_000;

export type ShareHdNoticeView =
  { kind: 'hidden' } | { kind: 'ending'; minutesLeft: number } | { kind: 'reduced' };

/**
 * What a viewer should show for one share. `hdUntilMs` is undefined before
 * the sharer's first announcement (old client or not yet heard) — show nothing.
 */
export function shareHdNoticeView(
  hdUntilMs: number | null | undefined,
  nowMs: number,
): ShareHdNoticeView {
  if (hdUntilMs === undefined) return { kind: 'hidden' };
  if (hdUntilMs === null) return { kind: 'reduced' };
  const remaining = hdUntilMs - nowMs;
  if (remaining > SHARE_HD_WARN_BEFORE_MS) return { kind: 'hidden' };
  return { kind: 'ending', minutesLeft: Math.max(1, Math.ceil(remaining / 60_000)) };
}
