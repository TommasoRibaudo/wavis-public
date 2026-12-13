import { useEffect, useState } from 'react';
import { emitShareHdRequest, onShareHdState } from './share-window-bridge';
import { shareHdNoticeView } from '@features/voice/share-hd-budget';

/** How long to show "requesting…" before trusting the next announcement again. */
const REQUEST_PENDING_MS = 10_000;

/**
 * Per-share "HD for 30 more minutes" control for viewer windows (single-share
 * pop-out and each Watch All tile). Shows only when the share has been
 * reduced to save bandwidth, or is about to be. Pressing it asks the sharer
 * for another 30 minutes of full quality — for everyone watching.
 */
export default function ShareHdNotice({
  participantId,
  compact = false,
}: {
  participantId: string;
  compact?: boolean;
}) {
  const [hdUntilMs, setHdUntilMs] = useState<number | null | undefined>(undefined);
  const [pendingSince, setPendingSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(
    () =>
      onShareHdState((payload) => {
        if (payload.participantId !== participantId) return;
        setHdUntilMs(payload.hdUntilMs);
        if (payload.hdUntilMs !== null) setPendingSince(null);
      }),
    [participantId],
  );

  // Re-evaluate the countdown and clear a request that got no answer.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const pending = pendingSince !== null && now - pendingSince < REQUEST_PENDING_MS;
  const view = shareHdNoticeView(hdUntilMs, now);
  if (view.kind === 'hidden') return null;

  const label =
    view.kind === 'reduced'
      ? 'Reduced quality to save bandwidth'
      : `HD ends in ${view.minutesLeft} min`;

  return (
    <div
      data-no-drag
      className={`absolute top-1 left-1 z-10 flex items-center gap-2 rounded bg-wavis-overlay-base/70 text-wavis-text ${
        compact ? 'px-1.5 py-0.5' : 'px-2 py-1'
      }`}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {!compact && <span className="text-xs text-wavis-text-secondary">{label}</span>}
      <button
        className={`${compact ? 'text-[0.65rem]' : 'text-xs'} font-semibold hover:text-wavis-accent disabled:opacity-60`}
        disabled={pending}
        title={`${label}. Ask for full quality for another 30 minutes (for everyone watching).`}
        onClick={() => {
          setPendingSince(Date.now());
          setNow(Date.now());
          emitShareHdRequest(participantId);
        }}
      >
        {pending
          ? 'Requesting HD…'
          : view.kind === 'reduced'
            ? 'Watch in HD · 30 min'
            : 'Keep HD · 30 min'}
      </button>
    </div>
  );
}
