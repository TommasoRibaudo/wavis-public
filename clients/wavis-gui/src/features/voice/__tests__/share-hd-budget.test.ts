import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ShareHdBudget,
  SHARE_HD_ANNOUNCE_MS,
  SHARE_HD_END_GRACE_MS,
  SHARE_HD_WINDOW_MS,
  encodeShareHdMessage,
  parseShareHdMessage,
  shareHdNoticeView,
} from '../share-hd-budget';

function makeBudget() {
  const deps = { applyReduced: vi.fn(), restoreFull: vi.fn(), announce: vi.fn() };
  return { budget: new ShareHdBudget(deps), deps };
}

describe('ShareHdBudget', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs at full quality for the HD window, then reduces and announces it', () => {
    const { budget, deps } = makeBudget();
    budget.onSharePublished();
    expect(deps.announce).toHaveBeenLastCalledWith(SHARE_HD_WINDOW_MS);

    vi.advanceTimersByTime(SHARE_HD_WINDOW_MS - 1);
    expect(deps.applyReduced).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(deps.applyReduced).toHaveBeenCalledTimes(1);
    expect(deps.announce).toHaveBeenLastCalledWith(null);
    expect(budget.isReduced).toBe(true);
    budget.dispose();
  });

  it('a viewer request restores full quality for another full window', () => {
    const { budget, deps } = makeBudget();
    budget.onSharePublished();
    vi.advanceTimersByTime(SHARE_HD_WINDOW_MS);

    budget.requestHd();
    expect(deps.restoreFull).toHaveBeenCalledTimes(1);
    expect(deps.announce).toHaveBeenLastCalledWith(SHARE_HD_WINDOW_MS);
    expect(budget.isReduced).toBe(false);

    vi.advanceTimersByTime(SHARE_HD_WINDOW_MS - 1);
    expect(deps.applyReduced).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(deps.applyReduced).toHaveBeenCalledTimes(2);
    budget.dispose();
  });

  it('a request during the HD window extends it without touching the encoder', () => {
    const { budget, deps } = makeBudget();
    budget.onSharePublished();
    vi.advanceTimersByTime(SHARE_HD_WINDOW_MS - 60_000);

    budget.requestHd();
    expect(deps.restoreFull).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SHARE_HD_WINDOW_MS - 1);
    expect(deps.applyReduced).not.toHaveBeenCalled();
    budget.dispose();
  });

  it('re-announces periodically so late joiners learn the state', () => {
    const { budget, deps } = makeBudget();
    budget.onSharePublished();
    deps.announce.mockClear();
    vi.advanceTimersByTime(SHARE_HD_ANNOUNCE_MS * 2);
    expect(deps.announce).toHaveBeenCalledTimes(2);
    expect(deps.announce).toHaveBeenLastCalledWith(SHARE_HD_WINDOW_MS - SHARE_HD_ANNOUNCE_MS * 2);
    budget.dispose();
  });

  it('a replacement publication keeps the budget and re-applies the cap when reduced', () => {
    const { budget, deps } = makeBudget();
    budget.onSharePublished();
    vi.advanceTimersByTime(SHARE_HD_WINDOW_MS);
    expect(deps.applyReduced).toHaveBeenCalledTimes(1);

    // e.g. audio toggle: unpublish then publish within the grace period
    budget.onShareUnpublished();
    vi.advanceTimersByTime(1_000);
    budget.onSharePublished();
    expect(deps.applyReduced).toHaveBeenCalledTimes(2);
    expect(budget.isReduced).toBe(true);

    vi.advanceTimersByTime(SHARE_HD_END_GRACE_MS * 2);
    expect(budget.isReduced).toBe(true);
    budget.dispose();
  });

  it('ends after the grace period, so the next share starts a fresh HD window', () => {
    const { budget, deps } = makeBudget();
    budget.onSharePublished();
    vi.advanceTimersByTime(SHARE_HD_WINDOW_MS);
    budget.onShareUnpublished();
    vi.advanceTimersByTime(SHARE_HD_END_GRACE_MS);
    expect(budget.isReduced).toBe(false);

    deps.announce.mockClear();
    vi.advanceTimersByTime(SHARE_HD_ANNOUNCE_MS);
    expect(deps.announce).not.toHaveBeenCalled(); // no announcements without a share

    budget.requestHd(); // ignored while not sharing
    expect(deps.restoreFull).not.toHaveBeenCalled();

    budget.onSharePublished();
    expect(deps.announce).toHaveBeenLastCalledWith(SHARE_HD_WINDOW_MS);
    expect(deps.applyReduced).toHaveBeenCalledTimes(1);
    budget.dispose();
  });
});

describe('share-hd wire messages', () => {
  it('round-trips state and request messages', () => {
    expect(parseShareHdMessage(encodeShareHdMessage({ t: 'request' }))).toEqual({ t: 'request' });
    expect(parseShareHdMessage(encodeShareHdMessage({ t: 'state', remainingMs: 5 }))).toEqual({
      t: 'state',
      remainingMs: 5,
    });
    expect(parseShareHdMessage(encodeShareHdMessage({ t: 'state', remainingMs: null }))).toEqual({
      t: 'state',
      remainingMs: null,
    });
  });

  it('rejects malformed payloads', () => {
    const enc = (v: string) => new TextEncoder().encode(v);
    expect(parseShareHdMessage(enc('not json'))).toBeNull();
    expect(parseShareHdMessage(enc('{"t":"state","remainingMs":"5"}'))).toBeNull();
    expect(parseShareHdMessage(enc('{"t":"other"}'))).toBeNull();
    expect(parseShareHdMessage(enc('null'))).toBeNull();
  });
});

describe('shareHdNoticeView', () => {
  const now = 1_000_000;
  it('hides before the first announcement and while plenty of HD remains', () => {
    expect(shareHdNoticeView(undefined, now)).toEqual({ kind: 'hidden' });
    expect(shareHdNoticeView(now + 10 * 60_000, now)).toEqual({ kind: 'hidden' });
  });
  it('warns in the last two minutes', () => {
    expect(shareHdNoticeView(now + 90_000, now)).toEqual({ kind: 'ending', minutesLeft: 2 });
    expect(shareHdNoticeView(now - 5_000, now)).toEqual({ kind: 'ending', minutesLeft: 1 });
  });
  it('offers HD when reduced', () => {
    expect(shareHdNoticeView(null, now)).toEqual({ kind: 'reduced' });
  });
});
