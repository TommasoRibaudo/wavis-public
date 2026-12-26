/**
 * Wavis LiveKit Media Transport
 *
 * Wraps the livekit-client JS SDK Room lifecycle, audio track
 * publishing/subscribing, Web Audio volume control, speaking
 * indicators, screen share, and cleanup. One instance per
 * VoiceRoom session — never reused across sessions.
 */

import { Room, RoomEvent, Track, VideoPreset } from 'livekit-client';
import type {
  AudioProcessorOptions,
  RoomConnectOptions,
  TrackProcessor,
  LocalVideoTrack,
  TrackPublishOptions,
  RemoteTrack,
  RemoteTrackPublication,
  RemoteParticipant,
  LocalParticipant,
  LocalTrackPublication,
  LocalAudioTrack,
  Participant,
  TrackPublication,
} from 'livekit-client';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { NativeMicBridge } from './native-mic-bridge';
import {
  toStatsEntries,
  isCandidatePairEntry,
  isLocalCandidateEntry,
  isInboundRtpAudioEntry,
  isInboundRtpVideoEntry,
  type RtcStatsEntry,
} from './rtc-stats';
import type { CameraMediaCallbacks, CameraQuality, CameraStartError } from './camera-types';
import {
  getAudioOutputDevice,
  getAudioInputDevice,
  getInputVolume,
  setInputVolume,
  inputVolumeToGain,
  setStoreValue,
  STORE_KEYS,
  getDenoiseEnabled,
  getScreenShareCodec,
  type ScreenShareCodecOverride,
} from '@features/settings/settings-store';
import type { AudioShareStartResult, ShareMode } from '@features/screen-share/share-types';
import type {
  NativeShareLeakStage,
  ShareLeakBrowserWebRtcSnapshot,
  ShareLeakCaptureBackend,
  ShareLeakDegradationPreferenceResult,
  ShareLeakMemorySample,
  ShareLeakSenderReuseDiagnostics,
  ShareSessionLeakSummary,
  WindowsNativeCaptureDiagnostics,
} from './share-leak-diagnostics';
import { getDefaultCodecPolicy } from './codec-policy';
import { emitTelemetryEvent } from './telemetry';
import {
  getShootoutCodecOverride,
  getShootoutEnv,
  startShootoutSampling,
  stopShootoutSampling,
} from './shootout-bridge';

const LOG = '[wavis:livekit-media]';
const NS_LOG = '[wavis:ns]';
const DEBUG_CAPTURE = import.meta.env.VITE_DEBUG_SCREEN_CAPTURE === 'true';
const DEBUG_AUDIO_OUTPUT = import.meta.env.VITE_DEBUG_AUDIO_OUTPUT === 'true';
const DEBUG_WASAPI = import.meta.env.VITE_DEBUG_WASAPI === 'true';
const DEBUG_SHARE_AUDIO = import.meta.env.VITE_DEBUG_SHARE_AUDIO === 'true';
const DEBUG_SHARE_TRACK_SUB = import.meta.env.VITE_DEBUG_SHARE_TRACK_SUBSCRIPTION === 'true';
const DEBUG_MAC_SHARE_AUDIO = import.meta.env.VITE_DEBUG_MAC_SHARE_AUDIO === 'true';
const DEBUG_VIDEO_FEED = import.meta.env.VITE_DEBUG_VIDEO_FEED === 'true';
// Read inside the function rather than capturing at module-load. Tests
// (and any future reload-based flow) can change the env between imports;
// a top-level `const` here would freeze the value at the first import in
// the worker and silently desync from `vi.stubEnv()` in subsequent tests.
export function isForceRelayEnabled(): boolean {
  return import.meta.env.VITE_WAVIS_FORCE_RELAY === 'true';
}

function emitAudioCaptureSelectionTelemetry(result: AudioShareStartResult): void {
  if (!result.capture_path) {
    return;
  }

  const os =
    result.capture_path === 'wasapi'
      ? 'windows'
      : result.capture_path === 'pulse_audio'
        ? 'linux'
        : 'macos';
  emitTelemetryEvent({
    name: 'capture.path.selected',
    os,
    path: result.capture_path,
    ts: Date.now(),
  });

  if (result.capture_path === 'screen_capture_kit') {
    emitTelemetryEvent({
      name: 'capture.fallback.activated',
      os: 'macos',
      from: 'process_tap',
      to: 'sck',
      reason: result.fallback_reason ?? 'process tap isolation was unavailable',
      ts: Date.now(),
    });
  }
}
const DEBUG_NOISE_SUPPRESSION = import.meta.env.VITE_DEBUG_NOISE_SUPPRESSION === 'true';

// 30s (not 10s) so a slow-but-eventual "Allow" click on the first-run OS
// camera permission dialog doesn't spuriously fail with a `timeout` error —
// getUserMedia only resolves after the user decides, and human reaction time
// to an unexpected permission prompt can exceed a few seconds (issue #233).
const CAMERA_CAPTURE_TIMEOUT_MS = 30_000;
const CAMERA_PUBLISH_TIMEOUT_MS = 5_000;
const REMOTE_CAMERA_READY_TIMEOUT_MS = 10_000;
export type RemoteShareType = ShareMode | 'browser';

/**
 * Open a camera device via getUserMedia with a hard timeout. Standard
 * `getUserMedia` does not accept an AbortSignal, so we cannot truly cancel an
 * in-flight request — the load-bearing protection here is the post-resolve
 * cleanup: if the browser resolves the stream after the timeout sentinel
 * already rejected, every track is stopped immediately and a `timeout` error
 * is thrown. This guarantees no orphaned camera (LED on, device locked from
 * other apps) on slow USB enumeration.
 *
 * @param deviceId — concrete deviceId or null for the browser/Tauri default.
 * @returns the resolved video MediaStreamTrack on success.
 * @throws CameraStartError — `timeout` when the deadline expires,
 *   `device_unavailable` when the stream has no video track, or any error
 *   from getUserMedia (caller classifies via classifyCameraCaptureError).
 */
async function openCameraDevice(deviceId: string | null): Promise<MediaStreamTrack> {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
  }, CAMERA_CAPTURE_TIMEOUT_MS);

  // The browser request runs to completion regardless — we just observe the
  // result and stop everything if we already gave up waiting.
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: deviceId === null ? true : { deviceId },
    });
  } catch (error) {
    clearTimeout(timer);
    // timedOut is set from the setTimeout callback above, a separate closure
    // that can fire while getUserMedia's await is in flight — TS's local
    // control-flow analysis can't see that mutation, so it treats this as
    // always false. It genuinely isn't: this is the race the timeout exists
    // to detect.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (timedOut) {
      throw { kind: 'timeout' } satisfies CameraStartError;
    }
    throw error;
  }
  clearTimeout(timer);

  // Same cross-closure race as above: timedOut can flip true during the
  // getUserMedia await, invisible to TS's control-flow analysis here.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (timedOut) {
    // Late-resolve race: the browser handed us a live stream after we already
    // rejected. Stop every track so the camera LED goes off and the device is
    // released, then throw the timeout we promised.
    stream.getTracks().forEach((t) => t.stop());
    throw { kind: 'timeout' } satisfies CameraStartError;
  }

  const track = stream.getVideoTracks()[0] ?? null;
  // Without noUncheckedIndexedAccess, TS types getVideoTracks()[0] as always
  // defined even though an empty track array makes it genuinely undefined
  // at runtime (e.g. the device produced no video track).
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!track) {
    throw { kind: 'device_unavailable' } satisfies CameraStartError;
  }
  return track;
}

/** How long to wait after Reconnected for the SDK to republish the screen share. */
const SCREEN_SHARE_REPUBLISH_GRACE_MS = 3_000;
const SCREEN_SHARE_REPUBLISH_POLL_MS = 100;

export const LIVEKIT_ROOM_OPTIONS = {
  adaptiveStream: true,
  // Dynacast pauses simulcast layers no subscriber is currently consuming.
  // For our 2–6 person rooms this saves uplink bandwidth on screen share
  // (3-layer VP8 simulcast) when not everyone is viewing the high layer.
  // Camera tracks publish with simulcast:false so dynacast has near-zero
  // effect on them — only the screen-share path is impacted.
  //
  // Trade-off: an earlier observation noted that small-room dynacast can
  // aggressively downgrade screen share on transient congestion and not
  // recover quickly. If screen-share quality regressions reappear after
  // this change, this is the first knob to flip back to false.
  dynacast: false,
  // The livekit-client SDK defaults to singlePeerConnection:true, which
  // makes every connect (and every reconnect) attempt the /rtc/v1 join path
  // first. Our self-hosted LiveKit server (pinned to v1.9.3) doesn't serve
  // that route, so it 404s, the SDK logs "v1 RTC path not found — Retrying",
  // and it falls back to the legacy dual-peer-connection path it ends up
  // using anyway — paying a guaranteed extra round trip (~seconds under
  // real-world network conditions) on top of every reconnect (issue #117).
  // Disabling it up front skips the doomed-to-fail attempt entirely with no
  // behavior change, since the fallback path is the only one our server
  // has ever actually served.
  singlePeerConnection: false,
} as const;

export function buildCameraPublishOptions(quality: CameraQuality): TrackPublishOptions {
  return {
    source: Track.Source.Camera,
    simulcast: false,
    videoCodec: 'vp8',
    videoEncoding: {
      maxBitrate: quality.maxBitrate,
      maxFramerate: quality.maxFps,
    },
  };
}

export function buildCameraTrackConstraints(quality: CameraQuality): MediaTrackConstraints {
  return {
    width: quality.width,
    height: quality.height,
    frameRate: quality.maxFps,
  };
}

export function buildCameraSenderParameters(quality: CameraQuality): RTCRtpSendParameters {
  return {
    encodings: [
      {
        maxBitrate: quality.maxBitrate,
        maxFramerate: quality.maxFps,
      },
    ],
  } as RTCRtpSendParameters;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutValue: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(timeoutValue), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isCameraStartError(value: unknown): value is CameraStartError {
  if (!value || typeof value !== 'object' || !('kind' in value)) {
    return false;
  }
  const kind = (value as { kind?: unknown }).kind;
  return (
    kind === 'permission_denied' ||
    kind === 'device_unavailable' ||
    kind === 'device_in_use' ||
    kind === 'timeout' ||
    kind === 'no_camera_configured' ||
    kind === 'publish_failed'
  );
}

function classifyCameraCaptureError(error: unknown): CameraStartError {
  if (isCameraStartError(error)) {
    return error;
  }
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return { kind: 'permission_denied' };
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return { kind: 'device_unavailable' };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return { kind: 'device_in_use' };
  }
  return { kind: 'device_unavailable' };
}

export const MIC_OPUS_BITRATE_BPS = 48_000;
export const SYS_AUDIO_OPUS_BITRATE_BPS = 128_000;
const PASSTHROUGH_FILTER_RAMP_SECONDS = 0.08;

export interface TurnIceConfigPayload {
  stunUrls: string[];
  turnUrls: string[];
  turnUsername?: string;
  turnCredential?: string;
}

export function buildRtcConfiguration(payload?: TurnIceConfigPayload): RTCConfiguration {
  console.log(LOG, 'Building ICE configuration:', payload);
  const forceRelay = isForceRelayEnabled();
  const rtcConfig: RTCConfiguration = {
    iceTransportPolicy: forceRelay ? 'relay' : 'all',
  };

  if (payload) {
    const iceServers: RTCIceServer[] = [];

    // stunUrls/turnUrls are typed as required string[] on TurnIceConfigPayload,
    // but that type describes a signaling payload from the wire, not something
    // validated at runtime here — a malformed or older server response could
    // genuinely omit them.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (payload.stunUrls && payload.stunUrls.length > 0) {
      iceServers.push({ urls: payload.stunUrls });
      console.log(LOG, 'ICE config: added STUN servers:', payload.stunUrls);
    }

    if (
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      payload.turnUrls &&
      payload.turnUrls.length > 0 &&
      payload.turnUsername &&
      payload.turnCredential
    ) {
      iceServers.push({
        urls: payload.turnUrls,
        username: payload.turnUsername,
        credential: payload.turnCredential,
      });
      console.log(LOG, 'ICE config: added TURN servers:', payload.turnUrls, 'with credentials');
    }

    if (iceServers.length > 0) {
      rtcConfig.iceServers = iceServers;
    }
  }

  // Leave iceServers undefined in ALL no-payload cases (force-relay on or off).
  // livekit-client v2.17.2 Engine.makeRTCConfiguration's predicate
  // `if (serverResponse.iceServers && !rtcConfig.iceServers)` only fires when
  // rtcConfig.iceServers is falsy — supplying any array blocks SDK injection.
  // With iceTransportPolicy:'relay', a STUN-only array causes immediate ICE
  // failure, which is worse than any silent regression in the injection path.

  if (forceRelay) {
    console.info(
      '[wavis:livekit-media] iceTransportPolicy=relay',
      'iceServersCount=',
      rtcConfig.iceServers?.length ?? 0,
      'turnUrls.length=',
      payload?.turnUrls.length ?? 0,
    );
  }

  return rtcConfig;
}

type TrackPublishOptionsWithAudioBitrate = TrackPublishOptions & {
  audioBitrate?: number;
};

// Capture the real browser enumerateDevices from the prototype BEFORE Tauri's
// native media module patches the instance. The patched instance method returns
// WASAPI IDs (e.g. "output:Altavoces (Razer Barracuda X 2.4)") that setSinkId
// rejects. The prototype method returns real Chromium hex deviceIds that setSinkId
// actually accepts. We bind it to navigator.mediaDevices so `this` is correct.
const _realEnumerateDevices: (() => Promise<MediaDeviceInfo[]>) | null = (() => {
  try {
    const desc = Object.getOwnPropertyDescriptor(MediaDevices.prototype, 'enumerateDevices');
    if (desc?.value) {
      return (desc.value as () => Promise<MediaDeviceInfo[]>).bind(navigator.mediaDevices);
    }
  } catch {
    /* ignore — unavailable in test environments */
  }
  return null;
})();

function getBrowserEnumerateDevices(): (() => Promise<MediaDeviceInfo[]>) | null {
  if (_realEnumerateDevices) return _realEnumerateDevices;
  try {
    const desc = Object.getOwnPropertyDescriptor(MediaDevices.prototype, 'enumerateDevices');
    if (desc?.value) {
      return (desc.value as () => Promise<MediaDeviceInfo[]>).bind(navigator.mediaDevices);
    }
  } catch {
    // ignore — unavailable in test environments
  }
  return null;
}

function audioOutputLabelsMatch(left: string, right: string): boolean {
  const a = left.trim();
  const b = right.trim();
  return a === b || a.startsWith(b) || b.startsWith(a);
}

/** Returns true when running inside a Windows Tauri webview. */
function isWindows(): boolean {
  return /Windows NT/i.test(navigator.userAgent);
}

/** Returns true when running inside a macOS Tauri webview. */
function isMac(): boolean {
  return /Macintosh/i.test(navigator.userAgent);
}

/** Returns true when running inside a Linux Tauri webview. */
function isLinux(): boolean {
  return /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);
}

/** Windows and macOS use the JS AudioWorklet bridge for native screen-share audio. */
function usesNativeScreenShareAudio(): boolean {
  return isWindows() || isMac();
}

/** Linux captures share audio via the Rust PulseAudio/LiveKit pipeline. */
function usesRustScreenShareAudio(): boolean {
  return isLinux();
}

function isInactiveVideoLeakCandidate(transceiver: RTCRtpTransceiver): boolean {
  const stopped = (transceiver as { stopped?: boolean }).stopped;
  return (
    stopped !== true &&
    transceiver.direction === 'inactive' &&
    transceiver.sender.track == null &&
    transceiver.receiver.track.kind === 'video'
  );
}

function isStrandedSenderTransceiver(
  transceiver: ShareLeakBrowserWebRtcSnapshot['transceivers'][number],
): transceiver is ShareLeakBrowserWebRtcSnapshot['transceivers'][number] & {
  direction: 'sendonly' | 'sendrecv';
} {
  return (
    transceiver.senderTrackId === null &&
    (transceiver.direction === 'sendonly' || transceiver.direction === 'sendrecv')
  );
}

function expectedActiveVideoSenderSlots(
  snapshot: ShareLeakBrowserWebRtcSnapshot | null,
): number | null {
  if (!snapshot) {
    return null;
  }
  return snapshot.transceivers.filter(
    (transceiver) =>
      (transceiver.direction === 'sendonly' || transceiver.direction === 'sendrecv') &&
      (transceiver.senderTrackKind === 'video' || transceiver.receiverTrackKind === 'video'),
  ).length;
}

/* ─── Types ─────────────────────────────────────────────────────── */

export type MediaState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'failed';

/** Quality tier for screen share — matches the export in voice-room.ts. */
export type ShareQuality = 'low' | 'high' | 'max';

/** Live sender stats from the 5s screen-share polling loop. Used by the diagnostics window. */
export interface ShareStats {
  bitrateKbps: number;
  fps: number;
  browserReportedFps?: number;
  framesSentFps?: number;
  framesEncodedFps?: number;
  qualityLimitationReason: string;
  packetLossPercent: number;
  frameWidth: number;
  frameHeight: number;
  /** Delta PLIs (picture-loss indications) since the last poll — not cumulative. */
  pliCount: number;
  /** Delta NACKs since the last poll — not cumulative. */
  nackCount: number;
  availableBandwidthKbps: number;
  nativeBridge?: NativeBridgeCadenceStats;
}

export interface NativeBridgeCadenceStats {
  rustTargetFps: number;
  jsBridgeFps: number;
  pollTicks: number;
  pollHits: number;
  pollSkippedForWork: number;
  streamReads: number;
  streamBytes: number;
  streamBytesPerSec: number;
  streamReadAvgMs: number;
  writerBackpressureSkips: number;
  staleFrameDrops: number;
  writerFps: number;
  duplicateSeqSkips: number;
  newSeqCount: number;
  jsDecodedFrames: number;
  generatorWrites: number;
  canvasPaints: number;
  keepaliveWrites: number;
  decodeFailures: number;
  avgDecodeMs: number;
  avgWriteMs: number;
  jsObservedRustSeqFps: number;
  duplicatePollRatio: number;
  keepaliveFps: number;
  latestSeqAgeMs: number | null;
  realDecodeAvgMs: number;
  realWriteAvgMs: number;
  keepaliveWriteAvgMs: number;
  base64FetchAvgMs: number;
  jpegDecodeAvgMs: number;
  videoFrameCreateAvgMs: number;
  writerAvgMs: number;
  rawI420Frames: number;
  jpegFallbackFrames: number;
  pollSkippedForWorkFps: number;
  trackReadyState: MediaStreamTrackState | 'unknown';
  trackMuted: boolean | null;
  windowsNativeCapture?: WindowsNativeCaptureDiagnostics | null;
}

type NativeJpegBridgeFrame = { frame: string; width: number; height: number };
type NativeJpegPollFrame = NativeJpegBridgeFrame & { seq: number };
type NativeI420PollFrame = {
  frame: number[] | Uint8Array<ArrayBufferLike> | ArrayBuffer;
  width: number;
  height: number;
  timestampUs: number;
  seq: number;
};
type NativeBridgeFrame = NativeI420PollFrame | NativeJpegPollFrame | NativeJpegBridgeFrame;

/**
 * Live receiver stats for an incoming screen share. Polled from the subscriber PC.
 * All delta fields are per-interval (not cumulative) — reset on disconnect.
 */
export interface VideoReceiveStats {
  /** Decoded frames per second. */
  fps: number;
  /** Decoded frame width in pixels. */
  frameWidth: number;
  /** Decoded frame height in pixels. */
  frameHeight: number;
  /** Delta frames dropped since last poll. */
  framesDropped: number;
  /** Inbound packet loss percentage (inbound-rtp packetsReceived + packetsLost). */
  packetLossPercent: number;
  /** Jitter buffer target delay in ms (instantaneous or lifetime-avg fallback). */
  jitterBufferDelayMs: number;
  /** Delta freeze count since last poll. */
  freezeCount: number;
  /** Delta total freeze duration in ms since last poll (float, rounded). */
  freezeDurationMs: number;
  /** Delta PLIs sent by the receiver since last poll. */
  pliCount: number;
  /** Delta NACKs sent by the receiver since last poll. */
  nackCount: number;
  /** Average decode time per frame in ms (totalDecodeTime / framesDecoded * 1000). */
  avgDecodeTimeMs: number;
}

interface RemoteCameraEntry {
  publication: RemoteTrackPublication | null;
  track: MediaStreamTrack | null;
  muted: boolean;
  readyCleanup: (() => void) | null;
}

/** Reported from LiveKitModule to VoiceRoom after track is published. */
export interface ShareQualityInfo {
  width: number;
  height: number;
  frameRate: number;
}

/* ─── Capture Profile ───────────────────────────────────────────── */

interface CaptureProfile {
  resolution: { width: number; height: number };
  frameRate: number;
  contentHint: 'detail' | 'motion';
  surfaceSwitching: 'include' | 'exclude';
  selfBrowserSurface: 'include' | 'exclude';
  audio: boolean;
  /** Prevent echo when capturing system audio (Chromium 2025+). */
  suppressLocalAudioPlayback: boolean;
}

export const DEFAULT_CAPTURE_PROFILE: CaptureProfile = {
  resolution: { width: 2560, height: 1440 },
  frameRate: 60,
  contentHint: 'detail',
  surfaceSwitching: 'include',
  selfBrowserSurface: 'exclude',
  audio: false,
  suppressLocalAudioPlayback: true,
};

/* ─── Publish Options ───────────────────────────────────────────── */

interface ScreenSharePublishOptions {
  /** Screen-share-specific encoding (not videoEncoding, which is the camera path). */
  screenShareEncoding: {
    maxBitrate: number;
    maxFramerate: number;
  };
  videoCodec: 'vp9' | 'vp8' | 'av1';
  /**
   * LiveKit SDK shape: boolean | { codec: 'vp9' | 'vp8' | 'h264'; encoding?: VideoEncoding }.
   * We keep the object form so W4 can exercise explicit backup paths.
   */
  backupCodec:
    | boolean
    | { codec: 'vp9' | 'vp8' | 'h264'; encoding?: { maxBitrate: number; maxFramerate: number } };
  simulcast: boolean;
  degradationPreference: 'maintain-resolution';
  /**
   * Screen-share simulcast layers (not videoSimulcastLayers, which is the camera path).
   * Used for VP8 simulcast and retained for backup-path coverage in W4.
   */
  screenShareSimulcastLayers: Array<{ width: number; height: number }>;
}

const DEFAULT_PUBLISH_OPTIONS: ScreenSharePublishOptions = {
  screenShareEncoding: { maxBitrate: 8_000_000, maxFramerate: 60 },
  videoCodec: 'vp8',
  backupCodec: false,
  simulcast: true,
  degradationPreference: 'maintain-resolution',
  screenShareSimulcastLayers: [
    { width: 640, height: 360 },
    { width: 1280, height: 720 },
  ],
};

function buildSdkScreenSharePublishOptions(
  pubOpts: ScreenSharePublishOptions,
): TrackPublishOptions {
  return {
    screenShareEncoding: pubOpts.screenShareEncoding,
    videoCodec: pubOpts.videoCodec,
    backupCodec: pubOpts.backupCodec,
    simulcast: pubOpts.simulcast,
    degradationPreference: pubOpts.degradationPreference,
    screenShareSimulcastLayers: pubOpts.screenShareSimulcastLayers.map(
      (layer) => new VideoPreset({ width: layer.width, height: layer.height, maxBitrate: 0 }),
    ),
  } as unknown as TrackPublishOptions;
}

function buildNativeScreenSharePublishOptions(
  pubOpts: ScreenSharePublishOptions,
): TrackPublishOptions {
  return {
    ...buildSdkScreenSharePublishOptions(pubOpts),
    simulcast: false,
    videoEncoding: {
      maxBitrate: pubOpts.screenShareEncoding.maxBitrate,
      maxFramerate: pubOpts.screenShareEncoding.maxFramerate,
    },
    screenShareSimulcastLayers: [],
  };
}

/* ─── Adaptive Quality ──────────────────────────────────────────── */

export type AdaptiveTier = 'full' | 'reduced-fps' | 'reduced-resolution';

export interface AdaptiveQualityState {
  currentTier: AdaptiveTier;
  /** Number of consecutive polls where loss exceeded the step-down threshold. */
  consecutiveLossPolls: number;
  /** Number of consecutive polls where loss was below the recovery threshold. */
  consecutiveRecoveryPolls: number;
  /** Number of consecutive polls where qualityLimitationReason was 'bandwidth'. */
  consecutiveBandwidthPolls: number;
  /** The original preset before adaptive reductions. */
  basePreset: ShareQuality;
}

/** Packet loss thresholds for adaptive quality transitions. */
const ADAPTIVE_LOSS_THRESHOLD_MODERATE = 5; // >5% → reduce FPS
const ADAPTIVE_LOSS_THRESHOLD_SEVERE = 15; // >15% → reduce resolution (when already in reduced-fps)
const ADAPTIVE_RECOVERY_THRESHOLD = 3; // <3% → recover
const ADAPTIVE_STEPDOWN_POLLS = 2; // 2 consecutive polls above threshold (10s at 5s cadence)
const ADAPTIVE_RECOVERY_POLLS = 3; // 3 consecutive polls below threshold (15s at 5s cadence)
const ADAPTIVE_BANDWIDTH_STEPDOWN_POLLS = 3; // 3 consecutive polls with bandwidth limitation (15s)

/** Resolution tiers for adaptive step-down (width × height). */
const RESOLUTION_TIERS: Array<{ width: number; height: number }> = [
  { width: 2560, height: 1440 },
  { width: 1920, height: 1080 },
  { width: 1280, height: 720 },
];

/** FPS tiers for adaptive step-down. */
const FPS_TIERS = [60, 30, 15];

/* ─── Share Profiles (W5 — R1, R5, R6, R12, R16) ───────────────── */

export type ShareProfileId = 'detail' | 'motion';

/** Minimum encoding layer at which Detail_Profile still claims G1 compliance. See design.md §2.1. */
export interface LayerFloor {
  minWidth: number;
  minHeight: number;
  /** bps */
  minBitrate: number;
  /** fps */
  minFramerate: number;
}

/** A named bundle of capture intent, bitrate, framerate, resolution cap, and degradation preference. */
export interface ShareProfile {
  id: ShareProfileId;
  resolution: { width: number; height: number };
  maxFramerate: number;
  /** bps */
  maxBitrate: number;
  degradationPreference: 'maintain-resolution' | 'maintain-framerate';
  contentHint: 'detail' | 'motion';
  /** Non-null only for 'detail' profile; null means motion profile accepts resolution drops. */
  minReadableLayer: LayerFloor | null;
}

/** Detail profile: 1440p30, maintain-resolution, 8 Mbps, text-heavy. R1.2, R5.1, R12.4, R16.1. */
export const DETAIL_PROFILE: ShareProfile = {
  id: 'detail',
  resolution: { width: 2560, height: 1440 },
  maxFramerate: 30,
  maxBitrate: 8_000_000,
  degradationPreference: 'maintain-resolution',
  contentHint: 'detail',
  // Floor from design.md §2.1: lowest layer still legible for code at ~0.04-0.08 bpp.
  minReadableLayer: {
    minWidth: 1920,
    minHeight: 1080,
    minBitrate: 2_500_000,
    minFramerate: 15,
  },
};

/** Motion profile: 1080p60, maintain-framerate, 6 Mbps, moving content. R6.1, R12.5. */
export const MOTION_PROFILE: ShareProfile = {
  id: 'motion',
  resolution: { width: 1920, height: 1080 },
  maxFramerate: 60,
  maxBitrate: 6_000_000,
  degradationPreference: 'maintain-framerate',
  contentHint: 'motion',
  minReadableLayer: null,
};

/* ─── Quality Presets (legacy shim) ────────────────────────────── */
// Callers using `ShareQuality` ('low' | 'high' | 'max') continue to work.
// high → DETAIL_PROFILE (1440p30); max → DETAIL_PROFILE at 60fps; low → MOTION_PROFILE.

interface QualityPreset {
  resolution: { width: number; height: number };
  maxFramerate: number;
  maxBitrate: number;
  degradationPreference: 'maintain-resolution' | 'maintain-framerate' | 'balanced';
  contentHint: 'detail' | 'motion';
}

const QUALITY_PRESETS: Record<ShareQuality, QualityPreset> = {
  low: MOTION_PROFILE,
  high: DETAIL_PROFILE,
  max: { ...DETAIL_PROFILE, maxFramerate: 60 },
};

function windowsNativeCapturePreset(quality: ShareQuality): QualityPreset {
  return QUALITY_PRESETS[quality];
}

export interface MediaCallbacks extends Partial<CameraMediaCallbacks> {
  /** Called when media transitions to connected (mic published or listen-only). */
  onMediaConnected: () => void;
  /** Called when LiveKit reports that media is reconnecting in place. */
  onMediaReconnecting?: () => void;
  /** Called when an in-place LiveKit media reconnect completes. */
  onMediaReconnected?: () => void;
  /** Called when media connection fails. */
  onMediaFailed: (reason: string) => void;
  /** Called when media disconnects (cleanup complete). */
  onMediaDisconnected: () => void;
  /** Called with batched audio level updates (coalesced via rAF). */
  onAudioLevels: (levels: Map<string, { isSpeaking: boolean; rmsLevel: number }>) => void;
  /** Called with the local mic RMS level. */
  onLocalAudioLevel: (level: number) => void;
  /** Called when active speakers change. */
  onActiveSpeakers: (speakerIdentities: string[]) => void;
  /** Called when connection quality metrics are available. */
  onConnectionQuality: (stats: {
    rttMs: number;
    packetLossPercent: number;
    jitterMs: number;
    /** Current jitter buffer target delay in ms (instantaneous or lifetime avg fallback). */
    jitterBufferDelayMs: number;
    /** Concealment events (PLC) since the previous stats poll. */
    concealmentEventsPerInterval: number;
    candidateType: 'host' | 'srflx' | 'relay' | 'unknown';
    /** Estimated available outgoing bandwidth in kbps (0 = unavailable). */
    availableBandwidthKbps: number;
  }) => void;
  /** Called when LiveKit reports a remote participant media connection. */
  onRemoteParticipantConnected?: (identity: string) => void;
  /** Called when LiveKit reports a remote participant media disconnection. */
  onRemoteParticipantDisconnected?: (identity: string) => void;
  /** Called when a remote screen share track is subscribed. Passes MediaStream, NOT a DOM element. */
  onScreenShareSubscribed: (identity: string, stream: MediaStream) => void;
  /** Called when a remote screen share track is unsubscribed. */
  onScreenShareUnsubscribed: (identity: string) => void;
  /** Called when the local screen share track ends (OS dialog stop or unpublish). */
  onLocalScreenShareEnded: () => void;
  /**
   * Called when a local screen share could not be carried across a LiveKit
   * reconnect. The publication is already gone; the owner must stop the
   * capture source and clear its share state.
   */
  onLocalScreenShareLost?: () => void;
  /** Called when a remote participant mutes or unmutes their audio track. */
  onParticipantMuteChanged: (identity: string, isMuted: boolean) => void;
  /** Called to append a system event to the event log. */
  onSystemEvent: (message: string) => void;
  /** Called when screen share quality info is available (actual captured settings). */
  onShareQualityInfo?: (info: ShareQualityInfo) => void;
  /** Called every ~5s with live screen-share sender stats. Used by the diagnostics window. */
  onShareStats?: (stats: ShareStats) => void;
  /** Called every ~10s with live screen-share receiver stats (subscriber PC). Used by the diagnostics window. */
  onVideoReceiveStats?: (stats: VideoReceiveStats) => void;
  /** Called when a native video share leak session closes with a structured summary. */
  onShareLeakSummary?: (summary: ShareSessionLeakSummary) => void;
  /** Called when the native mic bridge activates or deactivates (Windows only). */
  onNativeMicBridgeState?: (active: boolean) => void;
  /** Called when the active microphone path has JS noise suppression attached or removed. */
  onNoiseSuppressionState?: (active: boolean) => void;
  /** Called when a remote participant starts an audio-only share (no video track). */
  onAudioOnlySharerAdded?: (identity: string) => void;
  /** Called when a remote participant's audio-only share ends. */
  onAudioOnlySharerRemoved?: (identity: string) => void;
}

export interface PassthroughFilterSettings {
  enabled: boolean;
  strength: number;
}

export function mapPassthroughFilterParams(strength: number): {
  cutoffHz: number;
  highShelfDb: number;
} {
  const clamped = Math.max(0, Math.min(100, Math.round(strength)));
  if (clamped <= 50) {
    const t = clamped / 50;
    return {
      cutoffHz: 14_000 + (6_000 - 14_000) * t,
      highShelfDb: t === 0 ? 0 : -3 * t,
    };
  }
  const t = (clamped - 50) / 50;
  return {
    cutoffHz: 6_000 + (4_000 - 6_000) * t,
    highShelfDb: -3 + (-6 + 3) * t,
  };
}

/* ─── Helpers ───────────────────────────────────────────────────── */

/**
 * Perceptual volume curve matching the Rust cubic curve: (vol/100)³ × 3.0.
 * At default 70 → ~1.03× (unity). At 100 → 3.0× (boost). At 50 → 0.375×.
 */
function perceptualGain(volume: number): number {
  const v = Math.max(0, Math.min(100, volume)) / 100;
  return v * v * v * 3.0;
}

/**
 * Extract RTT, packet loss, jitter, jitter buffer delay, concealment events,
 * candidate type, and available bandwidth from one or more RTCStatsReports
 * (publisher + subscriber). RTT comes from the nominated candidate-pair
 * (typically on the publisher PC). Audio stats come from inbound-rtp streams
 * (subscriber PC).
 */
function extractStatsFromReports(reports: RTCStatsReport[]): {
  rttMs: number;
  packetLossPercent: number;
  jitterMs: number;
  jitterBufferDelayMs: number;
  concealmentEventsTotal: number;
  candidateType: 'host' | 'srflx' | 'relay' | 'unknown';
  availableBandwidthKbps: number;
} {
  let rttMs = 0;
  let jitterMs = 0;
  let totalPackets = 0;
  let lostPackets = 0;
  let jitterBufferDelayMs = 0;
  let concealmentEventsTotal = 0;
  let candidateType: 'host' | 'srflx' | 'relay' | 'unknown' = 'unknown';
  let availableBandwidthKbps = 0;

  for (const report of reports) {
    const entries = toStatsEntries(report);
    // Build a local id→entry map to resolve candidate-pair → local-candidate references
    const entryById = new Map<string, RtcStatsEntry>();
    for (const entry of entries) {
      entryById.set(entry.id, entry);
    }

    for (const entry of entries) {
      // Nominated ICE candidate pair: RTT, available outgoing bandwidth, local candidate type
      if (isCandidatePairEntry(entry) && entry.nominated) {
        if (rttMs === 0 && typeof entry.currentRoundTripTime === 'number') {
          rttMs = Math.round(entry.currentRoundTripTime * 1000);
        }
        if (availableBandwidthKbps === 0 && typeof entry.availableOutgoingBitrate === 'number') {
          availableBandwidthKbps = Math.round(entry.availableOutgoingBitrate / 1000);
        }
        const localCandidateId = entry.localCandidateId;
        if (candidateType === 'unknown' && localCandidateId) {
          const local = entryById.get(localCandidateId);
          if (local && isLocalCandidateEntry(local)) {
            const ct = local.candidateType;
            if (ct === 'host' || ct === 'srflx' || ct === 'relay') {
              candidateType = ct;
            } else if (ct === 'prflx') {
              candidateType = 'srflx'; // peer-reflexive ≈ srflx for display purposes
            }
          }
        }
      }
      // Inbound audio RTP: packet loss, jitter, jitter buffer delay, concealment events
      if (isInboundRtpAudioEntry(entry)) {
        if (typeof entry.jitter === 'number') {
          jitterMs = Math.round(entry.jitter * 1000);
        }
        if (typeof entry.packetsReceived === 'number' && typeof entry.packetsLost === 'number') {
          totalPackets += entry.packetsReceived + entry.packetsLost;
          lostPackets += entry.packetsLost;
        }
        // Both jitterBufferTargetDelay and jitterBufferDelay are cumulative totals (seconds)
        // across all emitted samples — divide by jitterBufferEmittedCount to get the average.
        // Prefer jitterBufferTargetDelay (target) over jitterBufferDelay (actual) when present.
        if (
          jitterBufferDelayMs === 0 &&
          typeof entry.jitterBufferTargetDelay === 'number' &&
          typeof entry.jitterBufferEmittedCount === 'number' &&
          entry.jitterBufferEmittedCount > 0
        ) {
          jitterBufferDelayMs = Math.round(
            (entry.jitterBufferTargetDelay / entry.jitterBufferEmittedCount) * 1000,
          );
        }
        if (
          jitterBufferDelayMs === 0 &&
          typeof entry.jitterBufferDelay === 'number' &&
          typeof entry.jitterBufferEmittedCount === 'number' &&
          entry.jitterBufferEmittedCount > 0
        ) {
          jitterBufferDelayMs = Math.round(
            (entry.jitterBufferDelay / entry.jitterBufferEmittedCount) * 1000,
          );
        }
        if (typeof entry.concealmentEvents === 'number') {
          concealmentEventsTotal += entry.concealmentEvents;
        }
      }
    }
  }

  const packetLossPercent =
    totalPackets > 0
      ? Math.round((lostPackets / totalPackets) * 1000) / 10 // one decimal
      : 0;

  return {
    rttMs,
    packetLossPercent,
    jitterMs,
    jitterBufferDelayMs,
    concealmentEventsTotal,
    candidateType,
    availableBandwidthKbps,
  };
}

function getTrackSettingsSafe(track: MediaStreamTrack | undefined): Partial<MediaTrackSettings> {
  if (!track || typeof track.getSettings !== 'function') return {};
  try {
    return track.getSettings();
  } catch {
    return {};
  }
}

/**
 * Fits a quality preset's resolution box to the source track's actual aspect
 * ratio instead of stamping the preset's own (16:9) box directly. Non-16:9
 * sources (e.g. ultrawide captures) would otherwise get re-adapted by the
 * browser's video adapter on every profile switch, causing visible
 * aspect-ratio churn for viewers. Returns null when source dimensions are
 * unknown — callers should skip width/height constraints in that case.
 */
export function fitPresetToSourceAspect(
  preset: { width: number; height: number },
  sourceSettings: Partial<MediaTrackSettings>,
): { width: number; height: number } | null {
  const srcWidth = sourceSettings.width;
  const srcHeight = sourceSettings.height;
  if (!srcWidth || !srcHeight) return null;
  const scale = Math.min(preset.width / srcWidth, preset.height / srcHeight, 1);
  const evenRound = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  return {
    width: evenRound(srcWidth * scale),
    height: evenRound(srcHeight * scale),
  };
}

function getTrackCapabilitiesSafe(track: MediaStreamTrack | undefined): Record<string, unknown> {
  if (!track || typeof track.getCapabilities !== 'function') return {};
  try {
    return track.getCapabilities() as Record<string, unknown>;
  } catch {
    return {};
  }
}

interface RustDiagnosticsSnapshot {
  rssMb: number;
  childCount: number;
  timestampMs: number;
}

interface RawShareLeakMemorySample {
  capturedAt: string;
  rssMb: number | null;
  childProcessCount: number | null;
  jsHeapUsedMb: number | null;
  jsHeapTotalMb: number | null;
  domNodes: number;
}

interface NativeCaptureLeakSessionState {
  summary: ShareSessionLeakSummary;
  startedAtMs: number;
  stopRequestedAtMs: number | null;
  baselineRawPromise: Promise<RawShareLeakMemorySample>;
  activeRaw: RawShareLeakMemorySample | null;
}

function makeShareLeakSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `share-leak-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function toShareLeakMemorySample(
  sample: RawShareLeakMemorySample,
  baseline: RawShareLeakMemorySample | null,
): ShareLeakMemorySample {
  const baselineRss = baseline?.rssMb ?? null;
  const baselineJsHeapUsed = baseline?.jsHeapUsedMb ?? null;
  return {
    capturedAt: sample.capturedAt,
    rssMb: sample.rssMb,
    childProcessCount: sample.childProcessCount,
    jsHeapUsedMb: sample.jsHeapUsedMb,
    jsHeapTotalMb: sample.jsHeapTotalMb,
    domNodes: sample.domNodes,
    deltaRssMb:
      baselineRss !== null && sample.rssMb !== null
        ? Math.round((sample.rssMb - baselineRss) * 10) / 10
        : null,
    deltaJsHeapUsedMb:
      baselineJsHeapUsed !== null && sample.jsHeapUsedMb !== null
        ? Math.round((sample.jsHeapUsedMb - baselineJsHeapUsed) * 10) / 10
        : null,
    deltaDomNodes: baseline ? sample.domNodes - baseline.domNodes : null,
  };
}

function leakSessionBackendForStage(stage: NativeShareLeakStage): ShareLeakCaptureBackend {
  return stage === 'native_capture_start' ? 'native-wgc' : 'browser-display-media';
}

const publisherPeerConnectionIds = new WeakMap<RTCPeerConnection, string>();
let publisherPeerConnectionIdCounter = 0;

function getPublisherPeerConnectionId(peerConnection: RTCPeerConnection | null): string | null {
  if (!peerConnection) return null;
  const existing = publisherPeerConnectionIds.get(peerConnection);
  if (existing) return existing;
  publisherPeerConnectionIdCounter += 1;
  const nextId = `publisher-pc-${publisherPeerConnectionIdCounter}`;
  publisherPeerConnectionIds.set(peerConnection, nextId);
  return nextId;
}

function hasReusableInactiveVideoTransceiver(
  snapshot: ShareLeakBrowserWebRtcSnapshot | null,
): boolean {
  return (
    snapshot?.transceivers.some(
      (transceiver) =>
        transceiver.stopped !== true &&
        transceiver.direction === 'inactive' &&
        transceiver.senderTrackId === null &&
        transceiver.receiverTrackKind === 'video',
    ) ?? false
  );
}

interface WavisSenderData {
  reused: boolean;
  degradationPreferenceConfigured: boolean;
  attemptedPreferences: string[];
  invalidStateSkipped: boolean;
  lastErrorName: string | null;
  lastErrorMessage: string | null;
}

type WavisSenderDataStoreHost = typeof globalThis & {
  __wavisSenderData?: WeakMap<RTCRtpSender, WavisSenderData>;
};

function getWavisSenderDataStore(): WeakMap<RTCRtpSender, WavisSenderData> | null {
  return (globalThis as WavisSenderDataStoreHost).__wavisSenderData ?? null;
}

function getShareSenderDegradationPreferenceResult(
  sender: RTCRtpSender | null | undefined,
): ShareLeakDegradationPreferenceResult | null {
  if (!sender) return null;
  const senderData = getWavisSenderDataStore()?.get(sender);
  if (!senderData) return null;
  const attemptedPreferences = Array.isArray(senderData.attemptedPreferences)
    ? senderData.attemptedPreferences.filter((value): value is string => typeof value === 'string')
    : [];
  const senderWasReused = senderData.reused === true;
  const invalidStateSkipped = senderData.invalidStateSkipped === true;
  const finalErrorName =
    typeof senderData.lastErrorName === 'string' ? senderData.lastErrorName : null;
  const finalErrorMessage =
    typeof senderData.lastErrorMessage === 'string' ? senderData.lastErrorMessage : null;

  if (
    !senderWasReused &&
    attemptedPreferences.length === 0 &&
    !invalidStateSkipped &&
    finalErrorName === null &&
    finalErrorMessage === null
  ) {
    return null;
  }

  return {
    senderWasReused,
    attemptedPreferences,
    finalErrorName,
    finalErrorMessage,
    invalidStateSkipped,
  };
}

/* ─── Mic Gain Processor ─────────────────────────────────────────── */

type NoiseSuppressionStats = {
  enabled: boolean;
  inputRms: number;
  outputRms: number;
  attenuationRatio: number;
  noiseFrames: number;
  speechFrames: number;
  attenuatedFrames: number;
  underruns: number;
  noiseFloor: number;
  gateGain: number;
};

type NoiseSuppressionStatePayload = {
  state: 'bypass' | 'speech_passed' | 'noise_attenuated' | 'noise_detected';
  noiseFloor: number;
  gateGain: number;
  inputRms: number;
  outputRms: number;
};

/** Composite track processor: JS noise suppression first, then user input gain. */
class MicAudioProcessor implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> {
  name = 'wavis-mic-audio';
  processedTrack?: MediaStreamTrack;
  private source: MediaStreamAudioSourceNode | null = null;
  private denoiseNode: AudioWorkletNode | null = null;
  private gainNode: GainNode | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  /** Stored from init() so restart() can reuse it (LiveKit omits audioContext on restart). */
  private audioCtx: AudioContext | null = null;
  private _gain = 1.0;
  private denoiseEnabled = false;
  private onStats?: (stats: NoiseSuppressionStats) => void;
  private onState?: (state: NoiseSuppressionStatePayload) => void;
  private static moduleLoadedForCtx: AudioContext | null = null;
  private static moduleLoadPromise: Promise<void> | null = null;

  constructor(params?: {
    denoiseEnabled?: boolean;
    onStats?: (stats: NoiseSuppressionStats) => void;
    onState?: (state: NoiseSuppressionStatePayload) => void;
  }) {
    this.denoiseEnabled = params?.denoiseEnabled ?? false;
    this.onStats = params?.onStats;
    this.onState = params?.onState;
  }

  setGain(gain: number): void {
    this._gain = Math.max(0, Math.min(1, gain));
    if (this.gainNode) this.gainNode.gain.value = this._gain;
  }

  setDenoiseEnabled(enabled: boolean): void {
    this.denoiseEnabled = enabled;
    this.denoiseNode?.port.postMessage({
      type: 'config',
      enabled,
    });
  }

  private async ensureWorkletModule(ctx: AudioContext): Promise<void> {
    if (MicAudioProcessor.moduleLoadedForCtx !== ctx) {
      const workletUrl = new URL('./mic-noise-suppression-worklet.js', import.meta.url).href;
      MicAudioProcessor.moduleLoadedForCtx = ctx;
      MicAudioProcessor.moduleLoadPromise = ctx.audioWorklet.addModule(workletUrl);
    }
    await MicAudioProcessor.moduleLoadPromise!;
  }

  async init({ track, audioContext }: AudioProcessorOptions): Promise<void> {
    // AudioProcessorOptions is a livekit-client SDK type, and init() is invoked
    // by the SDK's internal pipeline, not our own code — even if the SDK's .d.ts
    // declares audioContext required, we don't control whether its runtime
    // behavior actually honors that.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    const ctx = audioContext ?? this.audioCtx;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!ctx) throw new Error('MicAudioProcessor: no AudioContext available');
    this.audioCtx = ctx;
    await this.ensureWorkletModule(ctx);
    this.source = ctx.createMediaStreamSource(new MediaStream([track]));
    this.denoiseNode = new AudioWorkletNode(ctx, 'wavis-mic-noise-suppression', {
      outputChannelCount: [1],
    });
    this.denoiseNode.port.onmessage = (event: MessageEvent<{ type: string; payload: unknown }>) => {
      if (event.data.type === 'stats') {
        this.onStats?.(event.data.payload as NoiseSuppressionStats);
      } else if (event.data.type === 'state') {
        this.onState?.(event.data.payload as NoiseSuppressionStatePayload);
      }
    };
    this.denoiseNode.port.postMessage({
      type: 'config',
      enabled: this.denoiseEnabled,
    });
    this.gainNode = ctx.createGain();
    this.gainNode.gain.value = this._gain;
    this.destination = ctx.createMediaStreamDestination();
    this.source.connect(this.denoiseNode);
    this.denoiseNode.connect(this.gainNode);
    this.gainNode.connect(this.destination);
    this.processedTrack = this.destination.stream.getAudioTracks()[0];
  }

  async restart(opts: AudioProcessorOptions): Promise<void> {
    // Keep old chain alive until new one succeeds — if init() throws, the
    // sender still has a working processedTrack instead of a dead one.
    const oldSource = this.source;
    const oldGain = this.gainNode;
    const oldDest = this.destination;
    this.source = null;
    this.gainNode = null;
    this.destination = null;
    await this.init(opts);
    oldSource?.disconnect();
    oldGain?.disconnect();
    oldDest?.disconnect();
  }

  // Stays async even without an await: call sites (e.g. this.micAudioProcessor
  // ?.destroy().catch(() => {})) depend on the Promise-returning contract.
  // eslint-disable-next-line @typescript-eslint/require-await
  async destroy(): Promise<void> {
    this.source?.disconnect();
    this.denoiseNode?.disconnect();
    this.gainNode?.disconnect();
    this.destination?.disconnect();
    this.source = null;
    this.denoiseNode = null;
    this.gainNode = null;
    this.destination = null;
    this.processedTrack = undefined;
  }
}

/* ─── Class ─────────────────────────────────────────────────────── */

export class LiveKitModule {
  private room: Room | null = null;
  private audioContext: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private participantGains: Map<string, GainNode> = new Map();
  private participantSources: Map<string, MediaStreamAudioSourceNode> = new Map();
  private participantPassthrough = new Set<string>();
  private participantFilters: Map<
    string,
    { highShelf: BiquadFilterNode; lowPass: BiquadFilterNode }
  > = new Map();
  private passthroughFilterSettings: PassthroughFilterSettings = { enabled: true, strength: 50 };
  private desiredParticipantVolumes: Map<string, number> = new Map();
  private audioElementMap: Map<string, HTMLAudioElement> = new Map();
  private cameraTracks: Map<string, RemoteCameraEntry> = new Map();
  private screenShareElements: Map<
    string,
    {
      stream: MediaStream;
      startedAtMs: number;
      trackSid: string;
      trackEndedCleanup?: () => void;
    }
  > = new Map();
  private screenShareAudioTracks: Map<
    string,
    { track: RemoteTrack; participant: RemoteParticipant }
  > = new Map();
  private screenShareAudioPublications: Map<string, RemoteTrackPublication> = new Map();
  /** Participants whose viewer window is open but whose audio track hadn't arrived yet when attachScreenShareAudio was called. */
  private screenShareAudioPending = new Set<string>();
  /** Participants whose direct viewer or Watch All tile currently owns playback. */
  private screenShareAudioViewerOwners = new Set<string>();
  /** Server-authoritative share type metadata. Missing legacy metadata stays video-gated. */
  private remoteShareTypes = new Map<string, RemoteShareType | undefined>();
  /** Participants whose authoritative share type is audio-only. */
  private audioOnlySharers = new Set<string>();
  private pendingLevels: Map<string, { isSpeaking: boolean; rmsLevel: number }> = new Map();
  private rafId: number | null = null;
  private statsInterval: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private teardownComplete: Promise<void> | null = null;
  private roomDisconnectSettled: Promise<void> | null = null;
  private gestureListener: (() => void) | null = null;
  private listeners: Array<{ event: RoomEvent; handler: (...args: unknown[]) => void }> = [];
  private callbacks: MediaCallbacks;
  private analyserMap: Map<string, AnalyserNode> = new Map();
  private analyserInterval: ReturnType<typeof setInterval> | null = null;
  // True once any analyser tick has observed real signal since the last
  // trailing-silence emission — lets startAnalyserPolling() emit exactly one
  // all-zero update when audio actually goes silent (see there for why).
  private analyserHadSignal = false;
  private localMicAnalyser: AnalyserNode | null = null;
  private localMicSource: MediaStreamAudioSourceNode | null = null;
  private localMicInterval: ReturnType<typeof setInterval> | null = null;
  private micAudioProcessor: MicAudioProcessor | null = null;
  private localMicTrack: LocalAudioTrack | null = null;
  private localCameraPublication: LocalTrackPublication | null = null;
  private localCameraMediaTrack: MediaStreamTrack | null = null;
  /** Whether the JS-side noise suppression processor should be active on this session's mic. */
  private jsDenoise = false;
  /** Session preference used when voice-room later opts the microphone into publishing. */
  private sessionDenoiseEnabled = false;
  /** True when mic publishing should use the native Rust mic bridge for this session. */
  private useNativeMicBridgeForMic = false;
  /** True only when the JS noise suppression processor is confirmed attached to the live mic track. */
  private jsDenoiseProcessorActive = false;
  /** Active native mic bridge instance (Windows + denoiseEnabled only). */
  private nativeMicBridge: NativeMicBridge | null = null;

  /* ─── Audio Output Routing ────────────────────────────────────── */
  private deviceChangeListener: (() => void) | null = null;
  private sharePinnedAudioOutputDeviceId: string | null = null;

  /* ─── WASAPI Audio Bridge ────────────────────────────────────── */
  private wasapiAudioCtx: AudioContext | null = null;
  private wasapiWorkletNode: AudioWorkletNode | null = null;
  private wasapiDestNode: MediaStreamAudioDestinationNode | null = null;
  private wasapiAudioPublication: LocalTrackPublication | null = null;
  private wasapiAudioTransceiver: RTCRtpTransceiver | null = null;
  private wasapiFrameUnlisten: (() => void) | null = null;
  private wasapiStoppedUnlisten: (() => void) | null = null;

  /** Counter for wasapi audio frames received — used for diagnostic logging. */
  private wasapiFrameCount = 0;

  /**
   * masterGain value saved when system audio share starts so it can be
   * restored when sharing stops.  null = no share active.
   */
  private preShareGain: number | null = null;

  /* ─── Screen Share Quality State ──────────────────────────────── */
  private currentCaptureProfile: CaptureProfile = { ...DEFAULT_CAPTURE_PROFILE };
  private currentPublishOptions: ScreenSharePublishOptions = { ...DEFAULT_PUBLISH_OPTIONS };
  private currentQuality: ShareQuality = 'high';
  private postPublishRetryTimeout: ReturnType<typeof setTimeout> | null = null;
  private screenShareStatsInterval: ReturnType<typeof setInterval> | null = null;
  private adaptiveState: AdaptiveQualityState | null = null;
  private nativeCaptureLeakSession: NativeCaptureLeakSessionState | null = null;

  /* ─── Audio/share quality delta tracking (reset on disconnect) ─── */
  /** Cumulative concealment events at last stats poll — used to compute per-interval delta. */
  private prevConcealmentEventsTotal = 0;
  /** Cumulative PLI count at last share stats poll — used to compute per-interval delta. */
  private prevSharePliCount = 0;
  /** Cumulative NACK count at last share stats poll — used to compute per-interval delta. */
  private prevShareNackCount = 0;
  private prevShareFramesSent = 0;
  private prevShareFramesEncoded = 0;
  private prevShareFrameTimestamp = 0;
  /** Last known jitter buffer delay ms — carried forward when subscriber report not polled. */
  private lastJitterBufferDelayMs = 0;
  /** Last known concealment events per interval — carried forward between polls. */
  private lastConcealmentEventsPerInterval = 0;
  /** Last known ICE candidate type — carried forward once resolved. */
  private lastCandidateType: 'host' | 'srflx' | 'relay' | 'unknown' = 'unknown';
  /** Last known available outgoing bandwidth kbps. */
  private lastAvailableBandwidthKbps = 0;
  /** Last known RTT ms — carried forward on subscriber-only cycles where RTT is 0. */
  private lastRttMs = 0;
  /** Last known packet loss % — carried forward between polls. */
  private lastPacketLossPercent = 0;
  /** Last known jitter ms — carried forward between polls. */
  private lastJitterMs = 0;
  /** Cumulative framesDropped at last subscriber poll — used to compute per-interval delta. */
  private prevVideoRecvFramesDropped = 0;
  /** Cumulative freezeCount at last subscriber poll — used to compute per-interval delta. */
  private prevVideoRecvFreezeCount = 0;
  /** Cumulative totalFreezesDuration (seconds) at last subscriber poll — float delta. */
  private prevVideoRecvTotalFreezesDuration = 0;
  /** Cumulative pliCount (receiver-sent) at last subscriber poll. */
  private prevVideoRecvPliCount = 0;
  /** Cumulative nackCount (receiver-sent) at last subscriber poll. */
  private prevVideoRecvNackCount = 0;

  constructor(callbacks: MediaCallbacks) {
    this.callbacks = callbacks;
    console.log(LOG, 'created');
  }

  private setNoiseSuppressionActive(active: boolean): void {
    if (this.jsDenoiseProcessorActive === active) return;
    this.jsDenoiseProcessorActive = active;
    this.callbacks.onNoiseSuppressionState?.(active);
    console.log(NS_LOG, `processor ${active ? 'active' : 'inactive'}`);
  }

  private handleNoiseSuppressionStats(stats: NoiseSuppressionStats): void {
    if (!DEBUG_NOISE_SUPPRESSION) return;
    console.log(
      NS_LOG,
      `stats enabled=${stats.enabled} in_rms=${stats.inputRms.toFixed(3)} out_rms=${stats.outputRms.toFixed(3)} attenuation=${stats.attenuationRatio.toFixed(3)} noise_frames=${stats.noiseFrames} speech_frames=${stats.speechFrames} attenuated_frames=${stats.attenuatedFrames} underruns=${stats.underruns} noise_floor=${stats.noiseFloor.toFixed(3)} gate=${stats.gateGain.toFixed(3)}`,
    );
  }

  private handleNoiseSuppressionState(state: NoiseSuppressionStatePayload): void {
    if (!DEBUG_NOISE_SUPPRESSION) return;
    console.log(
      NS_LOG,
      `state=${state.state} noise_floor=${state.noiseFloor.toFixed(3)} gate=${state.gateGain.toFixed(3)} in_rms=${state.inputRms.toFixed(3)} out_rms=${state.outputRms.toFixed(3)}`,
    );
  }

  private clearRemoteCameraEntry(participantId: string): void {
    const entry = this.cameraTracks.get(participantId);
    entry?.readyCleanup?.();
    this.cameraTracks.delete(participantId);
  }

  private async waitForRemoteCameraReady(track: MediaStreamTrack): Promise<() => void> {
    const stream = new MediaStream([track]);
    const video = document.createElement('video');
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;

    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    video.style.cssText =
      'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;pointer-events:none;opacity:0;';
    document.body.appendChild(video);
    video.play().catch(() => {});

    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timeout !== null) {
          clearTimeout(timeout);
          timeout = null;
        }
        resolve();
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        if (timeout !== null) {
          clearTimeout(timeout);
          timeout = null;
        }
        reject(error);
      };

      timeout = setTimeout(() => {
        fail(new Error('remote camera ready timeout'));
      }, REMOTE_CAMERA_READY_TIMEOUT_MS);

      if (track.readyState !== 'live') {
        finish();
        return;
      }

      const videoWithRvfc = video as HTMLVideoElement & {
        requestVideoFrameCallback?: (callback: () => void) => number;
        cancelVideoFrameCallback?: (handle: number) => void;
      };
      if (typeof videoWithRvfc.requestVideoFrameCallback === 'function') {
        const rafHandle = videoWithRvfc.requestVideoFrameCallback(() => finish());
        // Store the handle so cleanup() can cancel it on WebKit where the
        // callback may stay queued after srcObject is nulled.
        (video as HTMLVideoElement & { _rvfcHandle?: number })._rvfcHandle = rafHandle;
        return;
      }

      if ('onloadeddata' in video) {
        video.onloadeddata = () => finish();
        return;
      }

      finish();
    }).catch((error) => {
      video.srcObject = null;
      video.onloadeddata = null;
      video.remove();
      throw error;
    });

    return () => {
      if (timeout !== null) {
        clearTimeout(timeout);
        timeout = null;
      }
      // Cancel any pending requestVideoFrameCallback before detaching srcObject
      // so WebKit doesn't fire the callback on a detached element.
      const videoWithRvfc = video as HTMLVideoElement & {
        cancelVideoFrameCallback?: (handle: number) => void;
        _rvfcHandle?: number;
      };
      if (
        typeof videoWithRvfc.cancelVideoFrameCallback === 'function' &&
        videoWithRvfc._rvfcHandle !== undefined
      ) {
        videoWithRvfc.cancelVideoFrameCallback(videoWithRvfc._rvfcHandle);
      }
      video.srcObject = null;
      video.onloadeddata = null;
      video.remove();
    };
  }

  private shouldUseJsNoiseSuppression(denoiseEnabled: boolean): boolean {
    return denoiseEnabled && (isWindows() || isMac());
  }

  private shouldUseNativeMicBridge(_denoiseEnabled: boolean): boolean {
    return false;
  }

  private logNoiseSuppressionCapabilities(track: MediaStreamTrack, context: string): void {
    console.log(
      NS_LOG,
      `${context} capabilities=${JSON.stringify(getTrackCapabilitiesSafe(track))} settings=${JSON.stringify(getTrackSettingsSafe(track))} browser_constraint_is_baseline_only=true`,
    );
  }

  private async syncMicProcessor(
    reason: string,
    opts?: { originalTrack?: MediaStreamTrack | null },
  ): Promise<void> {
    const track = this.localMicTrack;
    if (!track) return;

    const volume = await getInputVolume();
    const gain = inputVolumeToGain(volume);
    const shouldEnableDenoise = this.jsDenoise;
    const needsProcessor = shouldEnableDenoise || volume < 100;
    const originalTrack = opts?.originalTrack ?? track.mediaStreamTrack;

    if (!needsProcessor) {
      if (track.getProcessor()) {
        await track.stopProcessor().catch(() => {});
      }
      this.micAudioProcessor?.destroy().catch(() => {});
      this.micAudioProcessor = null;
      this.setNoiseSuppressionActive(false);
      this.stopLocalMicMonitor();
      console.log(
        NS_LOG,
        `${reason} processor bypassed gain=${gain.toFixed(3)} denoise=${shouldEnableDenoise}`,
      );
      return;
    }

    const processor = new MicAudioProcessor({
      denoiseEnabled: shouldEnableDenoise,
      onStats: (stats) => this.handleNoiseSuppressionStats(stats),
      onState: (state) => this.handleNoiseSuppressionState(state),
    });
    processor.setGain(gain);

    this.micAudioProcessor?.destroy().catch(() => {});
    this.micAudioProcessor = processor;
    track.setAudioContext(this.ensureAudioContext());
    await track.setProcessor(processor);
    this.setNoiseSuppressionActive(shouldEnableDenoise);
    this.startLocalMicMonitor(originalTrack);

    console.log(
      NS_LOG,
      `${reason} processor attached denoise=${shouldEnableDenoise} gain=${gain.toFixed(3)} original_track_id=${originalTrack.id} processed_track_id=${processor.processedTrack?.id ?? 'unknown'} publication_track_id=${track.mediaStreamTrack.id}`,
    );
  }

  private beginShareLeakSession(details: {
    shareSessionId?: string | null;
    mode: 'screen_audio' | 'window';
    sourceId: string;
    sourceName: string;
    startStage: NativeShareLeakStage;
    captureBackend?: ShareLeakCaptureBackend;
    sourceKind?: 'screen' | 'window';
  }): void {
    // Both Windows browser/WebView capture and the native picker path feed the
    // same leak-session summary. Keep instrumentation on both entry points:
    // startScreenShare() for normal Windows/macOS shares, and
    // beginNativeCaptureLeakSession() for the custom Rust capture path.
    const shareSessionId = details.shareSessionId ?? makeShareLeakSessionId();
    const startedAt = new Date().toISOString();
    const captureBackend = details.captureBackend ?? leakSessionBackendForStage(details.startStage);
    this.nativeCaptureLeakSession = {
      summary: {
        shareSessionId,
        sourceId: details.sourceId,
        sourceName: details.sourceName,
        mode: details.mode,
        captureBackend,
        sourceKind: details.sourceKind,
        startedAt,
        endedAt: startedAt,
        stages: {},
        counters: {
          pollTicks: 0,
          pollErrors: 0,
          newFrames: 0,
          duplicateFrameSkips: 0,
          coalescedFrames: 0,
          skippedPollsFrameWorkInFlight: 0,
          overlappingPollSkips: 0,
          decodeFailures: 0,
          keepaliveWrites: 0,
          earlyFrameBufferPeak: 0,
          firstFrameLatencyMs: null,
          stopCleanupLatencyMs: null,
        },
        cleanupFlags: {
          pollIntervalCleared: null,
          frameHandlerCleared: null,
          earlyFramesCleared: null,
          canvasRemoved: null,
          publicationCleared: null,
          unpublishAttempted: null,
          unpublishSucceeded: null,
          trackStopped: null,
        },
        browserWebRtcBeforeStop: null,
        browserWebRtcAfterStop: null,
        senderReuseDiagnostics: {
          publishWebRtcSnapshot: null,
          videoSenderCount: null,
          reuseExpected: false,
          events: [],
          finalSetParametersError: null,
          degradationPreferenceResult: null,
        },
        strandedSenders: [],
        strandedSenderInvariant: null,
        baselineMemory: null,
        activeMemory: null,
        cleanupMemory: null,
        error: null,
      },
      startedAtMs: Date.now(),
      stopRequestedAtMs: null,
      baselineRawPromise: this.captureRawShareLeakMemorySnapshot(),
      activeRaw: null,
    };
    this.markNativeCaptureLeakStage(details.startStage);
  }

  beginNativeCaptureLeakSession(details: {
    shareSessionId: string | null;
    mode: 'screen_audio' | 'window';
    sourceId: string;
    sourceName: string;
    sourceKind: 'screen' | 'window';
    captureBackend: Extract<
      ShareLeakCaptureBackend,
      'native-wgc' | 'native-gdi-screen' | 'native-gdi-window'
    >;
  }): void {
    if (!details.shareSessionId) return;
    // This is only the custom native-source path used by the share picker.
    // It is not the default Windows `/share` path; that goes through
    // startScreenShare() and must keep its own leak instrumentation.
    this.beginShareLeakSession({
      shareSessionId: details.shareSessionId,
      mode: details.mode,
      sourceId: details.sourceId,
      sourceName: details.sourceName,
      startStage: 'native_capture_start',
      sourceKind: details.sourceKind,
      captureBackend: details.captureBackend,
    });
  }

  markNativeCaptureFailure(reason: string): void {
    if (!this.nativeCaptureLeakSession) return;
    this.nativeCaptureLeakSession.summary.error = reason;
    console.warn(
      LOG,
      `native capture: session=${this.nativeCaptureLeakSession.summary.shareSessionId} failure=${reason}`,
    );
  }

  attachWindowsNativeCaptureDiagnostics(diagnostics: WindowsNativeCaptureDiagnostics | null): void {
    if (!this.nativeCaptureLeakSession || !diagnostics) return;
    this.nativeCaptureLeakSession.summary.windowsNativeCaptureDiagnostics = diagnostics;
  }

  private getPublisherPeerConnection(): RTCPeerConnection | null {
    if (!this.room) return null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const engine = (this.room as any).engine;
    const publisher = engine?.pcManager?.publisher;
    const candidates = [publisher, publisher?.pc, publisher?._pc];
    for (const candidate of candidates) {
      if (
        candidate &&
        typeof candidate.getSenders === 'function' &&
        typeof candidate.getTransceivers === 'function'
      ) {
        return candidate as RTCPeerConnection;
      }
    }
    return null;
  }

  private captureBrowserWebRtcSnapshot(
    expectedTrackId?: string | null,
  ): ShareLeakBrowserWebRtcSnapshot | null {
    if (!this.room) return null;

    const localPublications = Array.from(this.room.localParticipant.trackPublications.values());
    const screenSharePublication = this.room.localParticipant.getTrackPublication(
      Track.Source.ScreenShare,
    );
    const publicationTrackId = screenSharePublication?.track?.mediaStreamTrack.id ?? null;
    const resolvedTrackId = expectedTrackId ?? publicationTrackId;
    const peerConnection = this.getPublisherPeerConnection();
    const publisherPeerConnectionId = getPublisherPeerConnectionId(peerConnection);
    const senders = peerConnection ? peerConnection.getSenders() : null;
    const transceivers = peerConnection ? peerConnection.getTransceivers() : null;
    const videoSenders = senders?.filter((sender) => sender.track?.kind === 'video') ?? null;
    const screenShareSenders =
      videoSenders && resolvedTrackId
        ? videoSenders.filter((sender) => sender.track?.id === resolvedTrackId)
        : null;

    return {
      capturedAt: new Date().toISOString(),
      publisherPeerConnectionId,
      publicationExists: !!screenSharePublication,
      expectedTrackId: resolvedTrackId,
      publicationTrackId,
      localScreenSharePublicationCount: localPublications.filter(
        (pub) => pub.source === Track.Source.ScreenShare,
      ).length,
      localVideoPublicationCount: localPublications.filter((pub) => pub.kind === Track.Kind.Video)
        .length,
      senderCount: senders ? senders.length : null,
      videoSenderCount: videoSenders ? videoSenders.length : null,
      transceiverCount: transceivers ? transceivers.length : null,
      screenShareSenderCount: screenShareSenders ? screenShareSenders.length : null,
      liveVideoSenderTrackIds: videoSenders
        ? videoSenders
            .filter((sender) => sender.track?.readyState === 'live')
            .map((sender) => sender.track?.id)
            .filter((id): id is string => typeof id === 'string')
        : [],
      endedVideoSenderTrackIds: videoSenders
        ? videoSenders
            .filter((sender) => sender.track?.readyState === 'ended')
            .map((sender) => sender.track?.id)
            .filter((id): id is string => typeof id === 'string')
        : [],
      transceivers: transceivers
        ? transceivers.map((transceiver, index) => ({
            index,
            mid: transceiver.mid ?? null,
            direction: transceiver.direction,
            currentDirection: transceiver.currentDirection ?? null,
            stopped:
              typeof (transceiver as { stopped?: unknown }).stopped === 'boolean'
                ? ((transceiver as { stopped?: boolean }).stopped ?? null)
                : null,
            senderTrackId: transceiver.sender.track?.id ?? null,
            senderTrackKind: transceiver.sender.track?.kind ?? null,
            senderTrackReadyState: transceiver.sender.track?.readyState ?? null,
            receiverTrackKind: transceiver.receiver.track.kind,
          }))
        : [],
    };
  }

  private async captureRawShareLeakMemorySnapshot(): Promise<RawShareLeakMemorySample> {
    let rssMb: number | null = null;
    let childProcessCount: number | null = null;
    try {
      const raw = await invoke<RustDiagnosticsSnapshot>('get_diagnostics_snapshot');
      rssMb = raw.rssMb;
      childProcessCount = raw.childCount;
    } catch {
      // Diagnostics IPC is best-effort for leak triage.
    }

    const perfMemory = (
      performance as {
        memory?: {
          usedJSHeapSize: number;
          totalJSHeapSize: number;
        };
      }
    ).memory;

    return {
      capturedAt: new Date().toISOString(),
      rssMb,
      childProcessCount,
      jsHeapUsedMb: perfMemory ? perfMemory.usedJSHeapSize / 1024 / 1024 : null,
      jsHeapTotalMb: perfMemory ? perfMemory.totalJSHeapSize / 1024 / 1024 : null,
      domNodes:
        typeof document.querySelectorAll === 'function' ? document.querySelectorAll('*').length : 0,
    };
  }

  private markNativeCaptureLeakStage(stage: NativeShareLeakStage): void {
    if (!this.nativeCaptureLeakSession) return;
    if (!this.nativeCaptureLeakSession.summary.stages[stage]) {
      this.nativeCaptureLeakSession.summary.stages[stage] = new Date().toISOString();
    }
    if (
      stage === 'first_js_frame_seen' &&
      this.nativeCaptureLeakSession.summary.counters.firstFrameLatencyMs === null
    ) {
      this.nativeCaptureLeakSession.summary.counters.firstFrameLatencyMs =
        Date.now() - this.nativeCaptureLeakSession.startedAtMs;
    }
    console.log(
      LOG,
      `[share-leak] session=${this.nativeCaptureLeakSession.summary.shareSessionId} stage=${stage}`,
    );
  }

  private getShareLeakSenderReuseDiagnostics(): ShareLeakSenderReuseDiagnostics | null {
    return this.nativeCaptureLeakSession?.summary.senderReuseDiagnostics ?? null;
  }

  private recordShareLeakSenderReuseEvent(
    name: 'publish_started' | 'publish_snapshot_captured' | 'reuse_inferred',
    detail: string,
  ): void {
    const diagnostics = this.getShareLeakSenderReuseDiagnostics();
    if (!diagnostics) return;
    diagnostics.events.push({
      capturedAt: new Date().toISOString(),
      name,
      detail,
    });
  }

  private noteShareLeakPublishStart(): void {
    const session = this.nativeCaptureLeakSession;
    const diagnostics = this.getShareLeakSenderReuseDiagnostics();
    if (!session || !diagnostics) return;

    const prePublishSnapshot = this.captureBrowserWebRtcSnapshot();
    diagnostics.reuseExpected = hasReusableInactiveVideoTransceiver(prePublishSnapshot);
    const senderCount = prePublishSnapshot?.senderCount ?? 'n/a';
    const transceiverCount = prePublishSnapshot?.transceiverCount ?? 'n/a';

    this.recordShareLeakSenderReuseEvent(
      'publish_started',
      `sender_count=${senderCount} transceivers=${transceiverCount} reusable_inactive_video_transceiver=${diagnostics.reuseExpected}`,
    );
    console.log(
      LOG,
      `[share-leak] session=${session.summary.shareSessionId} publish_start sender_count=${senderCount} transceivers=${transceiverCount} reusable_inactive_video_transceiver=${diagnostics.reuseExpected}`,
    );
  }

  // Stop ALL inactive video transceivers before each screen share publish.
  // This prevents the LiveKit transceiver reuse patch from claiming a stale
  // m-line that was previously used for camera (or an earlier screen share
  // session), which confuses the SFU: the SFU associates the new screen share
  // track with the old trackSid from that m-line, breaking routing for viewers.
  // Stopped transceivers are skipped by `isStopped` checks in both the reuse
  // patch and the sweep, so a fresh transceiver is always created — giving the
  // SFU a clean, unambiguous m-line for the new AddTrack signal.
  private stopAllInactiveVideoTransceivers(): void {
    const peerConnection = this.getPublisherPeerConnection();
    if (!peerConnection) {
      return;
    }
    for (const transceiver of peerConnection.getTransceivers()) {
      // Preserve the previous screen share transceiver so livekit-fix can
      // reuse its MID in the upcoming publish, avoiding the Chrome extension
      // ID collision that occurs when a new m-section is added while the old
      // one is still active in the remote SDP. stopAllInactiveVideoTransceivers
      // is called right before the publishTrack that will consume this slot;
      // the reference is cleared immediately after this sweep returns.
      if (transceiver === this.screenShareTransceiverForReuse) {
        continue;
      }
      if (isInactiveVideoLeakCandidate(transceiver)) {
        try {
          transceiver.stop();
        } catch {
          // Best-effort: do not block the next publish attempt.
        }
      }
    }
  }

  private captureShareLeakPublishDiagnostics(): void {
    const session = this.nativeCaptureLeakSession;
    const diagnostics = this.getShareLeakSenderReuseDiagnostics();
    if (!session || !diagnostics) return;

    const publishSnapshot = this.captureBrowserWebRtcSnapshot();
    diagnostics.publishWebRtcSnapshot = publishSnapshot;
    diagnostics.videoSenderCount = publishSnapshot?.videoSenderCount ?? null;
    const trackId = publishSnapshot?.publicationTrackId ?? null;
    const peerConnection = this.getPublisherPeerConnection();
    const publishSender =
      trackId && peerConnection
        ? (peerConnection.getSenders().find((sender) => sender.track?.id === trackId) ?? null)
        : null;
    diagnostics.degradationPreferenceResult =
      getShareSenderDegradationPreferenceResult(publishSender);
    const publishTransceiver = publishSnapshot?.transceivers.find(
      (transceiver) => transceiver.senderTrackId === trackId,
    );
    const senderCount = publishSnapshot?.senderCount ?? 'n/a';
    const videoSenderCount = publishSnapshot?.videoSenderCount ?? 'n/a';
    const transceiverCount = publishSnapshot?.transceiverCount ?? 'n/a';
    const publishMid = publishTransceiver?.mid ?? 'n/a';

    this.recordShareLeakSenderReuseEvent(
      'publish_snapshot_captured',
      `sender_count=${senderCount} video_senders=${videoSenderCount} transceivers=${transceiverCount} publication_track_id=${trackId ?? 'n/a'} publish_mid=${publishMid}`,
    );
    console.log(
      LOG,
      `[share-leak] session=${session.summary.shareSessionId} publish_snapshot sender_count=${senderCount} video_senders=${videoSenderCount} transceivers=${transceiverCount} publication_track_id=${trackId ?? 'n/a'} publish_mid=${publishMid}`,
    );

    this.recordShareLeakSenderReuseEvent(
      'reuse_inferred',
      `reusable_inactive_video_transceiver=${diagnostics.reuseExpected} publish_mid=${publishMid}`,
    );
    console.log(
      LOG,
      `[share-leak] session=${session.summary.shareSessionId} reuse_inferred reusable_inactive_video_transceiver=${diagnostics.reuseExpected} publish_mid=${publishMid}`,
    );

    if (diagnostics.degradationPreferenceResult) {
      const { senderWasReused, attemptedPreferences, invalidStateSkipped, finalErrorName } =
        diagnostics.degradationPreferenceResult;
      console.log(
        LOG,
        `[share-leak] session=${session.summary.shareSessionId} degradation_preference sender_was_reused=${senderWasReused} attempted_preferences=${attemptedPreferences.join('|') || 'none'} invalid_state_skipped=${invalidStateSkipped} final_error_name=${finalErrorName ?? 'none'}`,
      );
    }
  }

  private async finalizeNativeCaptureLeakSession(): Promise<void> {
    const session = this.nativeCaptureLeakSession;
    if (!session) return;

    const baselineRaw = await session.baselineRawPromise;
    const cleanupRaw = await this.captureRawShareLeakMemorySnapshot();
    const summary = session.summary;
    summary.baselineMemory = toShareLeakMemorySample(baselineRaw, baselineRaw);
    summary.activeMemory = session.activeRaw
      ? toShareLeakMemorySample(session.activeRaw, baselineRaw)
      : null;
    summary.cleanupMemory = toShareLeakMemorySample(cleanupRaw, baselineRaw);
    if (session.stopRequestedAtMs !== null) {
      summary.counters.stopCleanupLatencyMs = Date.now() - session.stopRequestedAtMs;
    }
    summary.endedAt = cleanupRaw.capturedAt;
    if (!summary.stages.session_closed) {
      summary.stages.session_closed = cleanupRaw.capturedAt;
    }
    const strandedSenders =
      summary.browserWebRtcAfterStop?.transceivers
        .filter(isStrandedSenderTransceiver)
        .map((transceiver) => ({
          trackId: transceiver.mid ?? `transceiver-${transceiver.index}`,
          direction: transceiver.direction,
        })) ?? [];
    summary.strandedSenders = strandedSenders;
    for (const strandedSender of strandedSenders) {
      emitTelemetryEvent({
        name: 'share.leak.stranded_sender',
        trackId: strandedSender.trackId,
        direction: strandedSender.direction,
        ts: Date.now(),
      });
    }
    const expected = expectedActiveVideoSenderSlots(summary.browserWebRtcAfterStop);
    const videoSenderCount = summary.browserWebRtcAfterStop?.videoSenderCount ?? null;
    if (summary.senderReuseDiagnostics) {
      summary.senderReuseDiagnostics.videoSenderCount = videoSenderCount;
    }
    summary.strandedSenderInvariant = {
      expected,
      videoSenderCount,
      stranded: strandedSenders.length,
      satisfied:
        expected === null || videoSenderCount === null
          ? null
          : videoSenderCount + strandedSenders.length === expected,
    };
    const cleanupRssDelta = summary.cleanupMemory.deltaRssMb ?? 'n/a';
    const cleanupHeapDelta = summary.cleanupMemory.deltaJsHeapUsedMb ?? 'n/a';
    const afterStopSenders = summary.browserWebRtcAfterStop?.screenShareSenderCount ?? 'n/a';
    console.log(
      LOG,
      `[share-leak] session_closed metrics session=${summary.shareSessionId} backend=${summary.captureBackend} cleanup_rss_delta_mb=${cleanupRssDelta} cleanup_heap_delta_mb=${cleanupHeapDelta} after_stop_screen_share_senders=${afterStopSenders}`,
    );
    console.log(LOG, '[share-leak] session_closed summary_json', summary);
    this.callbacks.onShareLeakSummary?.(summary);
    this.nativeCaptureLeakSession = null;
  }

  /* ─── Preset → Capture/Publish Sync ──────────────────────────── */

  /**
   * Derive capture profile and publish options from the active quality preset.
   * Called before every screen share start/restart so the initial getDisplayMedia
   * constraints and LiveKit encoding match the user's selected preset.
   */
  private syncProfileFromPreset(): void {
    const preset = QUALITY_PRESETS[this.currentQuality];
    this.currentCaptureProfile = {
      ...this.currentCaptureProfile,
      resolution: { ...preset.resolution },
      frameRate: preset.maxFramerate,
      contentHint: preset.contentHint,
    };
    this.currentPublishOptions = {
      ...this.currentPublishOptions,
      screenShareEncoding: {
        maxBitrate: preset.maxBitrate,
        maxFramerate: preset.maxFramerate,
      },
      degradationPreference: 'maintain-resolution',
    };
  }

  private async syncCodecPolicyFromSettings(): Promise<void> {
    const shootoutOverride = getShootoutCodecOverride();
    const codecOverride: ScreenShareCodecOverride =
      shootoutOverride ?? (await getScreenShareCodec());
    const codecPolicy =
      codecOverride === 'auto'
        ? getDefaultCodecPolicy()
        : getDefaultCodecPolicy({ defaultPrimaryCodec: codecOverride });

    this.currentPublishOptions = {
      ...this.currentPublishOptions,
      videoCodec: codecPolicy.primary,
      backupCodec: codecPolicy.backup ? { codec: codecPolicy.backup } : false,
      simulcast: codecPolicy.simulcast,
    };
  }

  private async prepareScreenSharePublishOptions(): Promise<ScreenSharePublishOptions> {
    this.syncProfileFromPreset();
    await this.syncCodecPolicyFromSettings();
    return this.currentPublishOptions;
  }

  private async prepareWindowsNativeCapturePublishOptions(): Promise<ScreenSharePublishOptions> {
    const preset = windowsNativeCapturePreset(this.currentQuality);
    this.currentPublishOptions = {
      ...this.currentPublishOptions,
      screenShareEncoding: {
        maxBitrate: preset.maxBitrate,
        maxFramerate: preset.maxFramerate,
      },
      degradationPreference: 'maintain-resolution',
    };
    await this.syncCodecPolicyFromSettings();
    return this.currentPublishOptions;
  }

  /* ─── AudioContext ────────────────────────────────────────────── */

  private ensureAudioContext(): AudioContext {
    if (!this.audioContext) {
      this.audioContext = new AudioContext();
      this.masterGain = this.audioContext.createGain();
      this.masterGain.gain.setValueAtTime(perceptualGain(70), this.audioContext.currentTime);

      // Route masterGain directly to AudioContext.destination.
      // AudioContext.setSinkId() is called with a real Chromium hex deviceId (resolved
      // from the WASAPI label via the prototype-captured enumerateDevices) to route all
      // Web Audio output to the user's selected output device.
      this.masterGain.connect(this.audioContext.destination);
      if (DEBUG_AUDIO_OUTPUT || DEBUG_SHARE_AUDIO || DEBUG_SHARE_TRACK_SUB) {
        console.log(LOG, '[audio-output] shared AudioContext created', {
          sampleRate: this.audioContext.sampleRate,
          state: this.audioContext.state,
        });
      }
    }
    if (this.audioContext.state === 'suspended') {
      // Try to resume immediately — in Tauri (WebView2/WebKit) the autoplay
      // policy is often more relaxed than in a browser tab, so this may
      // succeed without a user gesture.
      this.audioContext
        .resume()
        .then(() => {
          if (this.audioContext?.state === 'running') {
            this.callbacks.onSystemEvent('audio context resumed');
          }
        })
        .catch(() => {
          /* ignore — fallback to gesture listener below */
        });

      // Also register a gesture listener as fallback in case resume() fails
      if (!this.gestureListener) {
        const resume = () => {
          this.audioContext
            ?.resume()
            .then(() => {
              this.callbacks.onSystemEvent('audio context resumed');
            })
            .catch(() => {
              /* ignore — best-effort resume from a user gesture */
            });
          document.removeEventListener('click', resume);
          document.removeEventListener('keydown', resume);
          this.gestureListener = null;
        };
        document.addEventListener('click', resume, { once: true });
        document.addEventListener('keydown', resume, { once: true });
        this.gestureListener = resume;
        this.callbacks.onSystemEvent(
          'audio context suspended — click or press a key to enable audio',
        );
      }
    }
    return this.audioContext;
  }

  /**
   * Route the Web Audio context (and the LiveKit room) to the saved output
   * device so that Wavis audio never plays through the system default endpoint
   * (which gets captured by screen share loopback).
   *
   * Called at three points so the routing is always active:
   *   1. When the room connects (and on every reconnect).
   *   2. When system audio devices change (devicechange event).
   *   3. When the user manually selects an output device.
   *
   * No-op when no device has been saved yet, or when setSinkId is unavailable.
   */
  private async setAudioContextSinkId(deviceId: string): Promise<boolean> {
    if (!this.audioContext || !('setSinkId' in this.audioContext)) {
      if (DEBUG_AUDIO_OUTPUT) {
        console.warn(
          LOG,
          '[audio-output] AudioContext.setSinkId NOT SUPPORTED — Wavis audio cannot be routed away from system default',
        );
      }
      return false;
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (this.audioContext as any).setSinkId(deviceId);
      if (DEBUG_AUDIO_OUTPUT) {
        const displayId = deviceId === '' ? '(default)' : deviceId.slice(0, 16) + '…';
        console.log(
          LOG,
          '[audio-output] audioContext.setSinkId SUCCESS — audio now routed to:',
          displayId,
        );
      }
      return true;
    } catch (err) {
      console.warn(
        LOG,
        '[audio-output] audioContext.setSinkId FAILED:',
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  private async resolveBrowserOutputDeviceIdFromLabel(deviceLabel: string): Promise<string | null> {
    const browserEnumerateDevices = getBrowserEnumerateDevices();
    if (!browserEnumerateDevices) return null;

    try {
      const realDevices = await browserEnumerateDevices();
      if (DEBUG_AUDIO_OUTPUT) {
        const realOutputs = realDevices.filter((d) => d.kind === 'audiooutput');
        console.log(
          LOG,
          '[audio-output] real browser output devices:',
          realOutputs.map((d) => `"${d.label}" (${d.deviceId.slice(0, 16)}…)`),
        );
      }
      const match = realDevices.find(
        (d) => d.kind === 'audiooutput' && audioOutputLabelsMatch(d.label, deviceLabel),
      );
      return match?.deviceId ?? null;
    } catch (err) {
      if (DEBUG_AUDIO_OUTPUT) {
        console.warn(
          LOG,
          '[audio-output] browser enumerateDevices failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
      return null;
    }
  }

  private async resolveSavedAudioOutputDeviceId(savedId: string): Promise<string> {
    const deviceLabel = savedId.startsWith('output:') ? savedId.slice('output:'.length) : savedId;
    const resolvedId = await this.resolveBrowserOutputDeviceIdFromLabel(deviceLabel);
    if (resolvedId) {
      if (DEBUG_AUDIO_OUTPUT) {
        console.log(
          LOG,
          `[audio-output] resolved saved output "${deviceLabel}" → real deviceId: ${resolvedId.slice(0, 16)}…`,
        );
      }
      return resolvedId;
    }

    if (DEBUG_AUDIO_OUTPUT) {
      console.warn(
        LOG,
        `[audio-output] no real device matched label "${deviceLabel}" — falling back to savedId`,
      );
    }
    return savedId;
  }

  private async resolveCoreAudioOutputDeviceId(
    coreAudioUid: string,
    deviceName?: string | null,
  ): Promise<string | null> {
    const patchedDevices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    const nativeMatch = patchedDevices.find(
      (device) =>
        device.kind === 'audiooutput' &&
        (device.deviceId === coreAudioUid || device.groupId === coreAudioUid),
    );

    if (nativeMatch) {
      return this.resolveBrowserOutputDeviceIdFromLabel(nativeMatch.label);
    }

    // CoreAudio UIDs (e.g. "~:AMS2_StackedOutput:0") don't match browser deviceId/groupId
    // on the bypass path. Fall back to label matching using the device name from Rust.
    if (deviceName) {
      if (DEBUG_AUDIO_OUTPUT) {
        console.log(
          LOG,
          '[audio-output] CoreAudio UID not matched in enumerateDevices; trying label fallback for:',
          deviceName,
        );
      }
      return this.resolveBrowserOutputDeviceIdFromLabel(deviceName);
    }

    return null;
  }

  private async pinShareAudioOutputToRealDevice(
    coreAudioUid: string,
    deviceName?: string | null,
  ): Promise<void> {
    const resolvedDeviceId = await this.resolveCoreAudioOutputDeviceId(coreAudioUid, deviceName);
    if (!resolvedDeviceId) {
      console.warn(
        LOG,
        '[share-audio] no browser audiooutput matched CoreAudio UID; skipping AudioContext pinning:',
        coreAudioUid,
      );
      return;
    }

    const didPin = await this.setAudioContextSinkId(resolvedDeviceId);
    if (didPin) {
      this.sharePinnedAudioOutputDeviceId = resolvedDeviceId;
      if (DEBUG_SHARE_AUDIO) {
        console.log(
          LOG,
          '[share-audio] room audio pinned to real output device:',
          resolvedDeviceId.slice(0, 16) + '…',
        );
      }
    }
  }

  private async restoreAudioOutputDeviceAfterShare(): Promise<void> {
    const hadPinnedOutput = this.sharePinnedAudioOutputDeviceId !== null;
    this.sharePinnedAudioOutputDeviceId = null;

    if (!hadPinnedOutput) return;

    const savedId = await getAudioOutputDevice();
    if (savedId) {
      await this.applyAudioOutputDevice();
      return;
    }

    await this.setAudioContextSinkId('');
  }

  private async applyAudioOutputDevice(): Promise<void> {
    if (this.sharePinnedAudioOutputDeviceId) {
      if (DEBUG_AUDIO_OUTPUT) {
        console.log(
          LOG,
          '[audio-output] share override active — keeping room audio pinned to:',
          this.sharePinnedAudioOutputDeviceId.slice(0, 16) + '…',
        );
      }
      await this.setAudioContextSinkId(this.sharePinnedAudioOutputDeviceId);
      return;
    }

    const savedId = await getAudioOutputDevice();

    if (DEBUG_AUDIO_OUTPUT) {
      console.log(
        LOG,
        '[audio-output] applyAudioOutputDevice called — saved deviceId:',
        savedId ?? '(none)',
      );
    }

    if (!savedId) {
      if (DEBUG_AUDIO_OUTPUT) {
        console.log(LOG, '[audio-output] no saved output device — using system default');
      }
      return;
    }

    const preferredResolvedId = await this.resolveSavedAudioOutputDeviceId(savedId);
    await this.setAudioContextSinkId(preferredResolvedId);

    if (this.room) {
      try {
        await this.room.switchActiveDevice('audiooutput', savedId);
        if (DEBUG_AUDIO_OUTPUT) {
          console.log(LOG, '[audio-output] room.switchActiveDevice SUCCESS');
        }
      } catch (err) {
        console.warn(
          LOG,
          '[audio-output] room.switchActiveDevice FAILED:',
          err instanceof Error ? err.message : String(err),
        );
      }
    } else if (DEBUG_AUDIO_OUTPUT) {
      console.log(
        LOG,
        '[audio-output] room not ready — skipping switchActiveDevice (will retry on connect)',
      );
    }
    return;

    /*
    // Route the Web Audio context to the selected output device.
    // Tauri's native media module patches navigator.mediaDevices.enumerateDevices at the
    // *instance* level to return WASAPI endpoint IDs (e.g. "output:Altavoces (Razer...)").
    // AudioContext.setSinkId() uses the WebView2 audio engine which only accepts real
    // Chromium hex deviceIds. We captured MediaDevices.prototype.enumerateDevices at module
    // load time (before any patching) to resolve the real hex deviceId by matching label.
    // The browser appends a USB vendor:product suffix to the label, so we use startsWith.
    let resolvedId = savedId;
    if (_realEnumerateDevices) {
      try {
        const realDevices = await _realEnumerateDevices();
        if (DEBUG_AUDIO_OUTPUT) {
          const realOutputs = realDevices.filter(d => d.kind === 'audiooutput');
          console.log(LOG, '[audio-output] real browser output devices:', realOutputs.map(d => `"${d.label}" (${d.deviceId.slice(0, 16)}…)`));
        }
        // WASAPI IDs are prefixed with "output:" — strip it to get the base device label.
        // The real browser label may have a USB vendor:product suffix appended (e.g. " (1532:0552)"),
        // so match with startsWith rather than strict equality.
        const wasapiLabel = savedId.startsWith('output:') ? savedId.slice('output:'.length) : savedId;
        const match = realDevices.find(
          d => d.kind === 'audiooutput' && d.label.startsWith(wasapiLabel),
        );
        if (match) {
          resolvedId = match.deviceId;
          if (DEBUG_AUDIO_OUTPUT) {
            console.log(LOG, `[audio-output] resolved WASAPI label "${wasapiLabel}" → real deviceId: ${resolvedId.slice(0, 16)}… (browser label: "${match.label}")`);
          }
        } else {
          if (DEBUG_AUDIO_OUTPUT) {
            console.warn(LOG, `[audio-output] no real device matched label "${wasapiLabel}" — falling back to savedId`);
          }
        }
      } catch (err) {
        if (DEBUG_AUDIO_OUTPUT) {
          console.warn(LOG, '[audio-output] _realEnumerateDevices failed:', err instanceof Error ? err.message : String(err));
        }
      }
    }

    if (this.audioContext && 'setSinkId' in this.audioContext) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (this.audioContext as any).setSinkId(resolvedId);
        if (DEBUG_AUDIO_OUTPUT) {
          console.log(LOG, '[audio-output] audioContext.setSinkId SUCCESS — audio now routed to:', resolvedId.slice(0, 16) + '…');
        }
      } catch (err) {
        console.warn(LOG, '[audio-output] audioContext.setSinkId FAILED:', err instanceof Error ? err.message : String(err));
      }
    } else if (DEBUG_AUDIO_OUTPUT) {
      console.warn(LOG, '[audio-output] AudioContext.setSinkId NOT SUPPORTED — Wavis audio cannot be routed away from system default');
    }

    // Also tell LiveKit so any elements it manages internally follow the same device.
    if (this.room) {
      try {
        await this.room.switchActiveDevice('audiooutput', savedId);
        if (DEBUG_AUDIO_OUTPUT) {
          console.log(LOG, '[audio-output] room.switchActiveDevice SUCCESS');
        }
      } catch (err) {
        console.warn(LOG, '[audio-output] room.switchActiveDevice FAILED:', err instanceof Error ? err.message : String(err));
      }
    } else if (DEBUG_AUDIO_OUTPUT) {
      console.log(LOG, '[audio-output] room not ready — skipping switchActiveDevice (will retry on connect)');
    }
    */
  }
  /**
   * Apply the user's saved audio input device to the active LiveKit room.
   * Mirrors applyAudioOutputDevice() — strips the "input:" WASAPI prefix,
   * resolves the real Chromium deviceId by matching label, then calls
   * room.switchActiveDevice('audioinput', resolvedId).
   * No-op when no device has been saved yet or when the room is not connected.
   */
  private async applyAudioInputDevice(): Promise<void> {
    if (!this.room) return;
    const resolvedId = await this.resolveSavedAudioInputDeviceId();
    if (!resolvedId) return;

    try {
      await this.room.switchActiveDevice('audioinput', resolvedId);
    } catch (err) {
      console.warn(
        LOG,
        '[audio-input] switchActiveDevice FAILED:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async resolveSavedAudioInputDeviceId(): Promise<string | null> {
    const savedId = await getAudioInputDevice();
    if (!savedId) return null;

    let resolvedId = savedId;
    const browserEnumerateDevices = getBrowserEnumerateDevices();
    if (browserEnumerateDevices) {
      try {
        const realDevices = await browserEnumerateDevices();
        const wasapiLabel = savedId.startsWith('input:') ? savedId.slice('input:'.length) : savedId;
        const match = realDevices.find(
          (d) => d.kind === 'audioinput' && d.label.startsWith(wasapiLabel),
        );
        if (match) {
          resolvedId = match.deviceId;
        }
      } catch {
        // ignore — fall back to savedId
      }
    }

    return resolvedId;
  }

  private async buildMicrophoneCaptureOptions(): Promise<Record<string, unknown>> {
    const options: Record<string, unknown> = {
      noiseSuppression: false,
    };
    const deviceId = await this.resolveSavedAudioInputDeviceId();
    if (deviceId) {
      options.deviceId = deviceId;
    }
    return options;
  }

  /**
   * Register a devicechange listener that re-applies the saved output device
   * any time the OS audio device list changes (e.g. headphones plugged in/out).
   * Idempotent — only registers once per session.
   */
  private startDeviceChangeWatcher(): void {
    if (this.deviceChangeListener) return;
    const handler = () => {
      if (DEBUG_AUDIO_OUTPUT) {
        navigator.mediaDevices
          .enumerateDevices()
          .then((devices) => {
            const outputs = devices.filter((d) => d.kind === 'audiooutput');
            console.log(
              LOG,
              '[audio-output] devicechange event — output devices now:',
              outputs.map((d) => `"${d.label}" (${d.deviceId.slice(0, 8)}…)`),
            );
          })
          .catch(() => {});
      }
      void this.applyAudioOutputDevice();
    };
    navigator.mediaDevices.addEventListener('devicechange', handler);
    this.deviceChangeListener = handler;
    if (DEBUG_AUDIO_OUTPUT) {
      console.log(LOG, '[audio-output] devicechange watcher registered');
    }
  }

  /** Unregister the devicechange listener (called on disconnect). */
  private stopDeviceChangeWatcher(): void {
    if (!this.deviceChangeListener) return;
    navigator.mediaDevices.removeEventListener('devicechange', this.deviceChangeListener);
    this.deviceChangeListener = null;
  }

  /** Connect to LiveKit SFU. Creates Room in listen-only mode. */
  async connect(sfuUrl: string, token: string, iceConfig?: TurnIceConfigPayload): Promise<void> {
    try {
      // 0. Read denoise preference for this session.
      const denoiseEnabled = await getDenoiseEnabled();
      const useNativeBridge = this.shouldUseNativeMicBridge(denoiseEnabled);
      this.sessionDenoiseEnabled = denoiseEnabled;
      this.useNativeMicBridgeForMic = useNativeBridge;
      this.jsDenoise = this.shouldUseJsNoiseSuppression(denoiseEnabled);
      this.setNoiseSuppressionActive(false);
      console.log(
        NS_LOG,
        `session start platform=${isWindows() ? 'windows' : isMac() ? 'mac' : 'other'} denoise_pref=${denoiseEnabled} native_bridge_bypassed=${!useNativeBridge} js_processor_enabled=${this.jsDenoise}`,
      );

      // 1. Build ICE configuration
      const rtcConfig = buildRtcConfiguration(iceConfig);

      console.log(LOG, 'creating LiveKit Room with config:', {
        ...LIVEKIT_ROOM_OPTIONS,
        platform: isMac() ? 'mac' : isWindows() ? 'windows' : 'other',
        hasIceServers: !!rtcConfig.iceServers,
        iceServerCount: rtcConfig.iceServers?.length ?? 0,
        iceServers: rtcConfig.iceServers?.map((s) => ({
          urls: s.urls,
          username: s.username,
          // credential intentionally omitted — Requirement 2.5
        })),
      });

      // 2. Create Room
      this.room = new Room({ ...LIVEKIT_ROOM_OPTIONS });

      // 2. Eagerly init AudioContext before connecting
      this.ensureAudioContext();

      // 3. Helper to register listeners with cleanup tracking
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const addListener = (event: RoomEvent, handler: (...args: any[]) => void) => {
        this.room!.on(event, handler as (...args: unknown[]) => void);
        this.listeners.push({ event, handler: handler as (...args: unknown[]) => void });
      };

      // 4. Connection gating flags
      let lkConnected = false;
      let micReady = false;
      let listenOnly = false;
      let mediaConnectedFired = false;

      const checkReady = () => {
        if (mediaConnectedFired) return;
        if (lkConnected && (micReady || listenOnly)) {
          mediaConnectedFired = true;
          this.callbacks.onMediaConnected();
          // Apply output device here — getUserMedia has already completed at this
          // point so the browser has audio permission and setSinkId will succeed.
          // Calling it earlier (RoomEvent.Connected) always fails because getUserMedia
          // hasn't run yet and setSinkId requires an active audio permission grant.
          if (DEBUG_AUDIO_OUTPUT)
            console.log(LOG, '[audio-output] checkReady — mic ready, applying output device');
          void this.applyAudioOutputDevice();
          void this.applyAudioInputDevice();
        }
      };

      // 5. Register all event listeners

      // a. Connected
      addListener(RoomEvent.Connected, () => {
        if (this.disposed) return;
        lkConnected = true;
        listenOnly = true;
        for (const participant of this.room?.remoteParticipants.values() ?? []) {
          this.callbacks.onRemoteParticipantConnected?.(participant.identity);
          this.syncRemoteParticipantPublications(participant, 'connected');
        }
        // Watch for OS device changes so the routing survives plug/unplug events.
        this.startDeviceChangeWatcher();
        checkReady();
      });

      // b. Disconnected
      addListener(RoomEvent.Disconnected, () => {
        if (this.disposed) return;
        // Before onMediaDisconnected: that one tears this module down.
        this.loseScreenShareOnDisconnect();
        for (const participant of this.room?.remoteParticipants.values() ?? []) {
          this.callbacks.onRemoteParticipantDisconnected?.(participant.identity);
        }
        this.callbacks.onMediaDisconnected();
      });

      // c. Reconnecting
      addListener(RoomEvent.Reconnecting, () => {
        if (this.disposed) return;
        for (const participant of this.room?.remoteParticipants.values() ?? []) {
          this.callbacks.onRemoteParticipantDisconnected?.(participant.identity);
        }
        this.callbacks.onMediaReconnecting?.();
        this.callbacks.onSystemEvent('LiveKit reconnecting…');
      });

      addListener(RoomEvent.Reconnecting, () => {
        if (this.disposed) return;
        this.beginScreenShareRecovery();
      });

      // d. Reconnected
      addListener(RoomEvent.Reconnected, () => {
        if (this.disposed) return;
        this.callbacks.onMediaReconnected?.();
        for (const participant of this.room?.remoteParticipants.values() ?? []) {
          this.callbacks.onRemoteParticipantConnected?.(participant.identity);
          this.syncRemoteParticipantPublications(participant, 'reconnected');
        }
        this.callbacks.onSystemEvent('LiveKit reconnected');
        // Re-apply output device routing after reconnect — the room's internal
        // audio elements are recreated and lose the previous sinkId.
        if (DEBUG_AUDIO_OUTPUT)
          console.log(LOG, '[audio-output] RoomEvent.Reconnected — re-applying output device');
        void this.applyAudioOutputDevice();
        void this.applyAudioInputDevice();
        this.rebindWasapiAudioPublication();
        void this.finishScreenShareRecovery();
      });

      // e0. TrackPublished — diagnostic (debug only): log all publications to trace
      // whether ScreenShareAudio reaches the viewer.
      if (DEBUG_SHARE_TRACK_SUB) {
        addListener(
          RoomEvent.TrackPublished,
          (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
            console.log(
              LOG,
              `[diag] TrackPublished — participant: ${participant.identity}, source: ${publication.source}, kind: ${publication.kind}, sid: ${publication.trackSid}`,
            );
          },
        );
      }

      addListener(
        RoomEvent.TrackPublished,
        (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
          if (this.disposed) return;
          if (publication.source === Track.Source.Camera) {
            const existing = this.cameraTracks.get(participant.identity);
            this.cameraTracks.set(participant.identity, {
              publication,
              track: existing?.track ?? null,
              // isMuted is a non-optional getter on the SDK class, but this file's
              // own test mocks build partial publication objects that don't always
              // define it (confirmed against livekit-media.test.ts).
              // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
              muted: publication.isMuted ?? existing?.muted ?? false,
              readyCleanup: existing?.readyCleanup ?? null,
            });
            // setSubscribed/setEnabled/setVideoQuality are all non-optional in the
            // SDK, but this file's test mocks implement partial subsets of them —
            // same reasoning as the isMuted guard above.
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            publication.setSubscribed?.(true);
            if (DEBUG_VIDEO_FEED)
              console.log(
                LOG,
                '[video-feed] remote camera published, subscribing',
                participant.identity,
                'trackSid:',
                publication.trackSid,
              );
            this.callbacks.onRemoteCameraPublished?.(participant.identity);
            return;
          }
          if (
            publication.source === Track.Source.ScreenShare &&
            publication.kind === Track.Kind.Video
          ) {
            if (DEBUG_SHARE_TRACK_SUB) {
              console.log(
                LOG,
                `[diag] TrackPublished ScreenShare — participant: ${participant.identity}, trackSid: ${publication.trackSid}, isSubscribed: ${publication.isSubscribed}`,
              );
            }
            if (this.remoteShareTypes.get(participant.identity) === 'audio_only') {
              if (DEBUG_SHARE_AUDIO)
                console.log(
                  LOG,
                  '[audio-only-diag] clearing inferred audio_only: ScreenShare video published',
                  { identity: participant.identity },
                );
              this.setRemoteShareType(participant.identity, undefined);
            }
            // Subscribed but not forwarded — see attachRemoteScreenShareTrack.
            // Same partial-mock reasoning as the TrackPublished camera case above.
            /* eslint-disable @typescript-eslint/no-unnecessary-condition */
            publication.setSubscribed?.(true);
            publication.setEnabled?.(false);
            /* eslint-enable @typescript-eslint/no-unnecessary-condition */
            return;
          }
          if (publication.source !== Track.Source.ScreenShareAudio) return;
          this.screenShareAudioPublications.set(participant.identity, publication);
          publication.setSubscribed(this.shouldPlayScreenShareAudio(participant.identity));
        },
      );

      // e. TrackSubscribed
      addListener(
        RoomEvent.TrackSubscribed,
        (
          track: RemoteTrack,
          publication: RemoteTrackPublication,
          participant: RemoteParticipant,
        ) => {
          if (this.disposed) return;
          if (track.kind === Track.Kind.Video && publication.source === Track.Source.Camera) {
            // Force-keep this subscription enabled regardless of adaptive stream.
            // VideoTile attaches via `video.srcObject = new MediaStream([track])`, bypassing
            // LiveKit's element observer (track.attach()/registerElement). With no registered
            // consumer, adaptiveStream pauses the track server-side after the first frame.
            publication.setEnabled(true);

            const previous = this.cameraTracks.get(participant.identity);
            previous?.readyCleanup?.();
            const entry: RemoteCameraEntry = {
              publication,
              track: null,
              // Same partial-mock reasoning as the TrackPublished isMuted guard above.
              // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
              muted: publication.isMuted ?? false,
              readyCleanup: null,
            };
            this.cameraTracks.set(participant.identity, entry);
            if (DEBUG_VIDEO_FEED)
              console.log(
                LOG,
                '[video-feed] camera TrackSubscribed',
                participant.identity,
                'trackSid:',
                track.sid,
                'readyState:',
                track.mediaStreamTrack.readyState,
              );

            this.waitForRemoteCameraReady(track.mediaStreamTrack)
              .then((cleanup) => {
                if (this.disposed) {
                  cleanup();
                  return;
                }
                const currentEntry = this.cameraTracks.get(participant.identity);
                if (!currentEntry || currentEntry.publication !== publication) {
                  cleanup();
                  return;
                }
                currentEntry.track = track.mediaStreamTrack;
                // Same partial-mock reasoning as the TrackPublished isMuted guard above.
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                currentEntry.muted = publication.isMuted ?? currentEntry.muted;
                currentEntry.readyCleanup = cleanup;
                if (DEBUG_VIDEO_FEED)
                  console.log(
                    LOG,
                    '[video-feed] remote camera ready',
                    participant.identity,
                    'trackSid:',
                    track.sid,
                  );
                this.callbacks.onRemoteCameraReady?.(participant.identity, track.mediaStreamTrack);
              })
              .catch((err) => {
                // Subscription-timeout warnings are always logged (unconditional per design).
                console.warn(
                  LOG,
                  '[video-feed] remote camera ready failed/timeout',
                  participant.identity,
                  'trackSid:',
                  track.sid,
                  err,
                );
                const currentEntry = this.cameraTracks.get(participant.identity);
                if (currentEntry?.publication === publication) {
                  currentEntry.readyCleanup = null;
                }
              });
            return;
          }
          if (track.kind === Track.Kind.Audio) {
            // Defer screen share audio — only attach when user opens the viewer,
            // unless it's an audio-only share (no video track), in which case attach immediately.
            if (this.isDeferredScreenShareAudioTrack(participant, publication, track)) {
              if (publication.source === Track.Source.ScreenShareAudio) {
                this.screenShareAudioPublications.set(participant.identity, publication);
              }
              this.screenShareAudioTracks.set(participant.identity, { track, participant });
              const isPending = this.screenShareAudioPending.has(participant.identity);
              if (DEBUG_SHARE_TRACK_SUB || DEBUG_SHARE_AUDIO) {
                console.log(
                  LOG,
                  `[screen-share-audio] TrackSubscribed ScreenShareAudio — identity=${participant.identity} muted=${track.isMuted} readyState=${track.mediaStreamTrack.readyState} enabled=${track.mediaStreamTrack.enabled} isPending=${isPending}`,
                );
              }
              if (DEBUG_SHARE_TRACK_SUB || DEBUG_SHARE_AUDIO) {
                const mst = track.mediaStreamTrack;
                const settings =
                  typeof mst.getSettings === 'function' ? mst.getSettings() : undefined;
                console.log(LOG, '[screen-share-audio] TrackSubscribed diagnostics', {
                  participantIdentity: participant.identity,
                  trackSid: track.sid,
                  publicationTrackSid: publication.trackSid,
                  streamState: publication.track ? publication.track.streamState : undefined,
                  isMuted: publication.isMuted,
                  audioContextSampleRate: this.audioContext?.sampleRate ?? null,
                  mediaStreamTrackId: mst.id,
                  mediaStreamTrackLabel: mst.label,
                  mediaStreamTrackReadyState: mst.readyState,
                  mediaStreamTrackMuted: mst.muted,
                  settings,
                });
              }
              // Infer audio-only when share_started WS message omits shareType
              // (older sender clients). ScreenShareAudio with no ScreenShare video = audio-only.
              if (
                publication.source === Track.Source.ScreenShareAudio &&
                this.remoteShareTypes.get(participant.identity) !== 'audio_only'
              ) {
                const hasVideoShare = !!participant.getTrackPublication(Track.Source.ScreenShare);
                if (!hasVideoShare) {
                  if (DEBUG_SHARE_AUDIO)
                    console.log(
                      LOG,
                      '[audio-only-diag] inferred audio_only: ScreenShareAudio present but no ScreenShare video',
                      { identity: participant.identity },
                    );
                  this.setRemoteShareType(participant.identity, 'audio_only');
                }
              }
              if (this.shouldPlayScreenShareAudio(participant.identity)) {
                this.attachDesiredScreenShareAudio(participant.identity);
              } else if (typeof publication.setSubscribed === 'function') {
                publication.setSubscribed(false);
              }
            } else {
              this.attachAudioTrack(participant, track);
            }
          } else if (
            track.kind === Track.Kind.Video &&
            publication.source === Track.Source.ScreenShare
          ) {
            if (DEBUG_SHARE_TRACK_SUB) {
              console.log(
                LOG,
                `[diag] TrackSubscribed ScreenShare — participant: ${participant.identity}, trackSid: ${publication.trackSid}, readyState: ${track.mediaStreamTrack.readyState}`,
              );
            }
            if (this.remoteShareTypes.get(participant.identity) === 'audio_only') {
              if (DEBUG_SHARE_AUDIO)
                console.log(
                  LOG,
                  '[audio-only-diag] clearing inferred audio_only: ScreenShare video subscribed',
                  { identity: participant.identity },
                );
              this.setRemoteShareType(participant.identity, undefined);
            }
            this.attachRemoteScreenShareTrack(participant, publication, track, 'track_subscribed');
          }
        },
      );

      // f. TrackUnsubscribed
      addListener(
        RoomEvent.TrackUnsubscribed,
        (
          track: RemoteTrack,
          publication: RemoteTrackPublication,
          participant: RemoteParticipant,
        ) => {
          if (this.disposed) return;
          if (track.kind === Track.Kind.Video && publication.source === Track.Source.Camera) {
            this.clearRemoteCameraEntry(participant.identity);
            this.callbacks.onRemoteCameraUnpublished?.(participant.identity);
            return;
          }
          if (track.kind === Track.Kind.Audio) {
            if (this.isDeferredScreenShareAudioTrack(participant, publication, track)) {
              // Clean up deferred screen share audio
              this.screenShareAudioTracks.delete(participant.identity);
              // Also clean up if it was attached
              this.cleanupParticipantAudio(`${participant.identity}:screen-share`);
            } else {
              this.cleanupParticipantAudio(participant.identity);
            }
          } else if (
            track.kind === Track.Kind.Video &&
            publication.source === Track.Source.ScreenShare
          ) {
            const entry = this.screenShareElements.get(participant.identity);
            if (entry && entry.trackSid === track.sid) {
              entry.trackEndedCleanup?.();
              this.screenShareElements.delete(participant.identity);
              this.callbacks.onScreenShareUnsubscribed(participant.identity);
              this.syncScreenShareAudioPolicy(participant.identity);
            }
          }
        },
      );

      // g. ActiveSpeakersChanged
      addListener(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
        if (this.disposed) return;
        // Write to pending levels for rAF coalescing
        for (const speaker of speakers) {
          this.pendingLevels.set(speaker.identity, { isSpeaking: true, rmsLevel: 1.0 });
        }
        this.scheduleAudioLevelFlush();
        // Also fire the direct callback for speaking resolution precedence
        this.callbacks.onActiveSpeakers(speakers.map((s) => s.identity));
        // Feed the local level indicator from server-reported data.
        // At < 100% the startLocalMicMonitor interval provides smoother 50ms updates;
        // this fallback drives the self-indicator at 100% with no Web Audio tap.
        const localLevel = this.room?.localParticipant.audioLevel ?? 0;
        this.callbacks.onLocalAudioLevel(localLevel);
      });

      // h. ParticipantDisconnected
      addListener(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
        if (this.disposed) return;
        this.callbacks.onRemoteParticipantDisconnected?.(participant.identity);
        if (this.cameraTracks.has(participant.identity)) {
          this.clearRemoteCameraEntry(participant.identity);
          this.callbacks.onRemoteCameraUnpublished?.(participant.identity);
        }
        this.cleanupParticipantAudio(participant.identity);
        // Clean up deferred screen share audio
        this.screenShareAudioTracks.delete(participant.identity);
        this.screenShareAudioPublications.delete(participant.identity);
        this.screenShareAudioPending.delete(participant.identity);
        this.screenShareAudioViewerOwners.delete(participant.identity);
        this.remoteShareTypes.delete(participant.identity);
        this.cleanupParticipantAudio(`${participant.identity}:screen-share`);
        if (this.audioOnlySharers.delete(participant.identity)) {
          this.callbacks.onAudioOnlySharerRemoved?.(participant.identity);
        }
        if (this.screenShareElements.has(participant.identity)) {
          const entry = this.screenShareElements.get(participant.identity);
          entry?.trackEndedCleanup?.();
          this.screenShareElements.delete(participant.identity);
          this.callbacks.onScreenShareUnsubscribed(participant.identity);
        }
      });

      // i. ParticipantConnected — recover screen share audio missed by the
      // "not present" race (track-added signal arrived before participant-added).
      // Fires for existing participants on room join as well as new joiners.
      addListener(RoomEvent.ParticipantConnected, (participant: RemoteParticipant) => {
        if (this.disposed) return;
        this.callbacks.onRemoteParticipantConnected?.(participant.identity);
        this.syncRemoteParticipantPublications(participant, 'participant_connected');
        // Only act if we're already waiting for this participant's audio
        // (viewer window opened before TrackSubscribed could fire).
        if (!this.screenShareAudioPending.has(participant.identity)) return;
        for (const pub of participant.trackPublications.values()) {
          if (pub.source === Track.Source.ScreenShareAudio && pub.track) {
            const track = pub.track;
            this.screenShareAudioTracks.set(participant.identity, { track, participant });
            if (DEBUG_SHARE_AUDIO)
              console.log(
                LOG,
                `[screen-share-audio] ParticipantConnected recovery for ${participant.identity}`,
              );
            this.attachDesiredScreenShareAudio(participant.identity);
            break;
          }
        }
      });

      // j. ConnectionQualityChanged
      addListener(
        RoomEvent.ConnectionQualityChanged,
        (_quality: unknown, _participant: Participant) => {
          if (this.disposed) return;
          console.log(LOG, 'connection quality changed', _quality, _participant.identity);
        },
      );

      // j. LocalTrackPublished
      addListener(
        RoomEvent.LocalTrackPublished,
        (publication: LocalTrackPublication, _participant: LocalParticipant) => {
          if (this.disposed) return;
          if (publication.source === Track.Source.Camera) {
            this.localCameraPublication = publication;
            this.localCameraMediaTrack =
              publication.track?.mediaStreamTrack ?? this.localCameraMediaTrack;
          }
          if (publication.track?.kind === Track.Kind.Audio) {
            // Suppress local playback on screen share audio tracks — the LiveKit SDK
            // strips suppressLocalAudioPlayback from getDisplayMedia() options, so we
            // apply it post-capture on the MediaStreamTrack directly.
            if (publication.source === Track.Source.ScreenShareAudio) {
              this.suppressLocalAudioOnTrack(publication.track.mediaStreamTrack);
            } else {
              micReady = true;
              // Capture mst before async block so the closure has it.
              const mst = publication.track.mediaStreamTrack;
              this.localMicTrack = publication.track as LocalAudioTrack;
              this.logNoiseSuppressionCapabilities(mst, 'local_track_published');
              this.syncMicProcessor('local_track_published', { originalTrack: mst }).catch(
                (err) => {
                  this.setNoiseSuppressionActive(false);
                  console.warn(LOG, 'mic processor attach failed:', err);
                  this.callbacks.onSystemEvent(
                    `mic processor fallback — using plain mic (${err instanceof Error ? err.message : String(err)})`,
                  );
                },
              );
              checkReady();
            }
          }
        },
      );

      // k. LocalTrackUnpublished
      addListener(
        RoomEvent.LocalTrackUnpublished,
        (publication: LocalTrackPublication, _participant: LocalParticipant) => {
          if (this.disposed) return;
          if (publication.source === Track.Source.Camera) {
            this.localCameraPublication = null;
            this.localCameraMediaTrack = null;
          }
          if (publication.source === Track.Source.ScreenShare) {
            // The SDK unpublishes and republishes every track while it restarts
            // the session. That is not the end of the share.
            if (this.screenShareRecovery && this.screenShareRecovery.phase !== 'cancelled') return;
            this.callbacks.onLocalScreenShareEnded();
          }
        },
      );

      addListener(
        RoomEvent.TrackUnpublished,
        (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
          if (this.disposed) return;
          if (publication.source !== Track.Source.Camera) return;
          this.clearRemoteCameraEntry(participant.identity);
          this.callbacks.onRemoteCameraUnpublished?.(participant.identity);
        },
      );

      // l. MediaDevicesError
      addListener(RoomEvent.MediaDevicesError, (error: Error) => {
        if (this.disposed) return;
        this.callbacks.onSystemEvent(`media device error: ${error.message}`);
      });

      // m. TrackMuted — remote participant muted their audio
      addListener(
        RoomEvent.TrackMuted,
        (publication: RemoteTrackPublication, participant: Participant) => {
          if (this.disposed) return;
          if (publication.source === Track.Source.Camera) {
            const entry = this.cameraTracks.get(participant.identity);
            if (entry) {
              entry.muted = true;
            }
            this.callbacks.onRemoteCameraMutedChanged?.(participant.identity, true);
            return;
          }
          if (
            publication.kind === Track.Kind.Audio &&
            participant !== this.room?.localParticipant
          ) {
            this.callbacks.onParticipantMuteChanged(participant.identity, true);
          }
        },
      );

      // n. TrackUnmuted — remote participant unmuted their audio
      addListener(
        RoomEvent.TrackUnmuted,
        (publication: RemoteTrackPublication, participant: Participant) => {
          if (this.disposed) return;
          if (publication.source === Track.Source.Camera) {
            const entry = this.cameraTracks.get(participant.identity);
            if (entry) {
              entry.muted = false;
            }
            this.callbacks.onRemoteCameraMutedChanged?.(participant.identity, false);
            return;
          }
          if (
            publication.kind === Track.Kind.Audio &&
            participant !== this.room?.localParticipant
          ) {
            this.callbacks.onParticipantMuteChanged(participant.identity, false);
          }
        },
      );

      // o. TrackMuted/TrackUnmuted for LOCAL participant — detect external mute changes
      // (e.g. LiveKit re-enabling mic on reconnect, or OS-level mute)
      addListener(
        RoomEvent.TrackMuted,
        (publication: TrackPublication, participant: Participant) => {
          if (this.disposed) return;
          if (
            participant === this.room?.localParticipant &&
            publication.kind === Track.Kind.Audio
          ) {
            this.callbacks.onParticipantMuteChanged(participant.identity, true);
          }
        },
      );
      addListener(
        RoomEvent.TrackUnmuted,
        (publication: TrackPublication, participant: Participant) => {
          if (this.disposed) return;
          if (
            participant === this.room?.localParticipant &&
            publication.kind === Track.Kind.Audio
          ) {
            this.callbacks.onParticipantMuteChanged(participant.identity, false);
          }
        },
      );

      // p. TrackStreamStateChanged — detect paused/resumed screen share or camera video (adaptive stream)
      addListener(
        RoomEvent.TrackStreamStateChanged,
        (
          publication: RemoteTrackPublication,
          streamState: Track.StreamState,
          participant: RemoteParticipant,
        ) => {
          if (this.disposed) return;
          if (publication.source === Track.Source.Camera && publication.kind === Track.Kind.Video) {
            if (streamState === Track.StreamState.Paused) {
              // Always warn — adaptiveStream pausing a camera track is unexpected
              // (we call setEnabled(true) on subscribe) and worth logging unconditionally.
              console.warn(
                LOG,
                '[video-feed] camera stream paused by adaptiveStream — re-enabling',
                participant.identity,
                'trackSid:',
                publication.trackSid,
              );
              publication.setEnabled(true);
            } else if (streamState === Track.StreamState.Active) {
              if (DEBUG_VIDEO_FEED)
                console.log(
                  LOG,
                  '[video-feed] camera stream active',
                  participant.identity,
                  'trackSid:',
                  publication.trackSid,
                );
            }
          }
          if (
            publication.source === Track.Source.ScreenShare &&
            publication.kind === Track.Kind.Video
          ) {
            console.log(
              LOG,
              `screen share stream state ${streamState} for ${participant.identity} — trackSid: ${publication.trackSid}, ts: ${Date.now()}`,
            );
            // Subscribed but not forwarded — see attachRemoteScreenShareTrack.
            // Same partial-mock reasoning as the TrackPublished case above.
            /* eslint-disable @typescript-eslint/no-unnecessary-condition */
            publication.setSubscribed?.(true);
            publication.setEnabled?.(false);
            /* eslint-enable @typescript-eslint/no-unnecessary-condition */
            if (streamState === Track.StreamState.Paused) {
              console.log(
                LOG,
                `screen share paused for ${participant.identity} — trackSid: ${publication.trackSid}, ts: ${Date.now()}`,
              );
              if (DEBUG_CAPTURE)
                console.log(LOG, `screen share paused — enabled: ${publication.isEnabled}`);
              // Don't re-emit the stream here — wait for Active state to confirm
              // the track actually resumed. Re-emitting a paused stream causes
              // the viewer to attach a dead MediaStream.
            } else if (streamState === Track.StreamState.Active) {
              console.log(
                LOG,
                `screen share resumed for ${participant.identity} — trackSid: ${publication.trackSid}, ts: ${Date.now()}`,
              );
              const entry = this.screenShareElements.get(participant.identity);
              if (entry) {
                // Wrap in a fresh MediaStream so downstream reference-equality
                // checks (Watch All effect: stream !== prevStream) detect the
                // change and call resendStream with the now-active track.
                const freshStream = new MediaStream(entry.stream.getTracks());
                this.screenShareElements.set(participant.identity, {
                  ...entry,
                  stream: freshStream,
                });
                if (DEBUG_CAPTURE)
                  console.log(LOG, `screen share resumed — new streamId: ${freshStream.id}`);
                this.callbacks.onScreenShareSubscribed(participant.identity, freshStream);
              }
            }
          }
        },
      );

      // 6. Stats polling (10s interval).
      // Every cycle: per-receiver stats (RemoteTrack.receiver.getStats()) for audio quality
      // (jitter buffer, concealment) and video receive (screen share fps, freeze, etc.).
      // Publisher PC polled every other cycle for RTT, bandwidth, and candidate type.
      // RTT, loss, jitter are carried forward so they don't oscillate between cycles.
      if (this.statsInterval !== null) clearInterval(this.statsInterval);
      let pollPublisher = true; // start with a publisher poll on first tick
      this.statsInterval = setInterval(() => {
        void (async () => {
          if (this.disposed || !this.room) return;
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const engine = (this.room as any).engine;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const pubTransport: any = engine?.pcManager?.publisher ?? engine?.publisher;

            // Per-receiver stats: call receiver.getStats() directly on each remote track.
            // This bypasses PC topology entirely — works regardless of whether LiveKit
            // uses single-PC (publisher-only) or dual-PC (subscriber-primary/publisher-primary) mode.
            // The subscriber PCTransport is optional and may be absent; per-track receivers are always present.
            let audioReceiverReport: RTCStatsReport | null = null;
            let videoReceiverReport: RTCStatsReport | null = null;
            for (const participant of this.room.remoteParticipants.values()) {
              for (const pub of participant.trackPublications.values()) {
                const remoteTrack = pub.track;
                if (!remoteTrack?.receiver) continue;
                // First remote microphone audio track → jitter buffer, concealment, loss, jitter
                if (
                  !audioReceiverReport &&
                  pub.kind === Track.Kind.Audio &&
                  pub.source !== Track.Source.ScreenShareAudio
                ) {
                  try {
                    audioReceiverReport = await remoteTrack.receiver.getStats();
                  } catch {
                    /* ignore */
                  }
                }
                // Screen share video track → video receive stats (fps, decode time, freeze, etc.)
                if (
                  !videoReceiverReport &&
                  pub.source === Track.Source.ScreenShare &&
                  pub.kind === Track.Kind.Video
                ) {
                  try {
                    videoReceiverReport = await remoteTrack.receiver.getStats();
                  } catch {
                    /* ignore */
                  }
                }
              }
            }
            // this.disposed is set by disconnect() on a separate call path, which
            // can run while this setInterval callback is mid-flight across the
            // awaits above — a real cross-closure disposal race, not dead code.
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (this.disposed) return;

            if (audioReceiverReport) {
              const sub = extractStatsFromReports([audioReceiverReport]);
              if (sub.jitterBufferDelayMs > 0)
                this.lastJitterBufferDelayMs = sub.jitterBufferDelayMs;
              const concDelta = sub.concealmentEventsTotal - this.prevConcealmentEventsTotal;
              this.lastConcealmentEventsPerInterval = Math.max(0, concDelta);
              this.prevConcealmentEventsTotal = sub.concealmentEventsTotal;
              if (sub.rttMs > 0) this.lastRttMs = sub.rttMs;
              if (sub.packetLossPercent > 0) this.lastPacketLossPercent = sub.packetLossPercent;
              if (sub.jitterMs > 0) this.lastJitterMs = sub.jitterMs;
            }

            if (videoReceiverReport) {
              this.extractVideoReceiveStats(videoReceiverReport);
            }

            // Poll publisher every other cycle — candidate-pair RTT + bandwidth are most reliable
            // on the publisher PC (always present, always has an active ICE candidate pair).
            if (pollPublisher) {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              async function resolveStats(transport: any): Promise<RTCStatsReport | null> {
                if (!transport) return null;
                if (typeof transport.getStats === 'function')
                  return transport.getStats() as Promise<RTCStatsReport>;
                const pc = transport.pc ?? transport._pc;
                if (pc && typeof pc.getStats === 'function')
                  return pc.getStats() as Promise<RTCStatsReport>;
                return null;
              }
              const pubReport = await resolveStats(pubTransport);
              // Same cross-closure disposal race as above.
              // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
              if (this.disposed) return;
              if (pubReport) {
                const pub = extractStatsFromReports([pubReport]);
                if (pub.candidateType !== 'unknown') this.lastCandidateType = pub.candidateType;
                if (pub.availableBandwidthKbps > 0)
                  this.lastAvailableBandwidthKbps = pub.availableBandwidthKbps;
                if (pub.rttMs > 0) this.lastRttMs = pub.rttMs;
                if (pub.packetLossPercent > 0) this.lastPacketLossPercent = pub.packetLossPercent;
                if (pub.jitterMs > 0) this.lastJitterMs = pub.jitterMs;
              }
            }
            pollPublisher = !pollPublisher;

            this.callbacks.onConnectionQuality({
              rttMs: this.lastRttMs,
              packetLossPercent: this.lastPacketLossPercent,
              jitterMs: this.lastJitterMs,
              jitterBufferDelayMs: this.lastJitterBufferDelayMs,
              concealmentEventsPerInterval: this.lastConcealmentEventsPerInterval,
              candidateType: this.lastCandidateType,
              availableBandwidthKbps: this.lastAvailableBandwidthKbps,
            });
          } catch {
            // ignore stats errors
          }
        })();
      }, 10_000);

      // 7. Connect to SFU
      const finalSfuUrl = sfuUrl.trim();
      console.log(LOG, `attempting to connect to SFU: ${finalSfuUrl}`);
      console.log(
        LOG,
        `platform: ${isMac() ? 'mac (WKWebView)' : isWindows() ? 'windows (WebView2)' : 'other'}`,
      );
      console.log(LOG, `user agent: ${navigator.userAgent}`);
      console.log(LOG, `WebSocket available: ${typeof WebSocket !== 'undefined'}`);
      console.log(LOG, `RTCPeerConnection available: ${typeof RTCPeerConnection !== 'undefined'}`);

      // Mac-specific: Try to work around WKWebView WebSocket issues
      const connectOptions: RoomConnectOptions = {
        autoSubscribe: true,
        rtcConfig: Object.keys(rtcConfig).length > 0 ? rtcConfig : undefined,
      };

      console.log(
        LOG,
        'connect options:',
        JSON.stringify({
          autoSubscribe: connectOptions.autoSubscribe,
          hasRtcConfig: !!connectOptions.rtcConfig,
          iceServerCount: connectOptions.rtcConfig?.iceServers?.length ?? 0,
        }),
      );

      await this.room.connect(finalSfuUrl, token, connectOptions);
      console.log(LOG, 'SFU connection successful');
    } catch (err) {
      console.error(LOG, 'SFU connection failed:', err);
      // Log more details about the error
      if (err instanceof Error) {
        console.error(LOG, 'Error name:', err.name);
        console.error(LOG, 'Error message:', err.message);
        console.error(LOG, 'Error stack:', err.stack);
      }
      this.callbacks.onMediaFailed(err instanceof Error ? err.message : String(err));
    }
  }

  /** Disconnect from LiveKit SFU. Cleans up all resources. Idempotent. */
  disconnect(): void {
    // 1. Idempotent guard
    if (this.disposed) return;

    // 2. Mark as disposed before detaching event handlers so reconnect logic
    // ignores any SDK events fired during local unpublish.
    this.disposed = true;

    this.teardownComplete = this.disconnectOrdered().catch((err) => {
      console.warn(
        LOG,
        'disconnect teardown failed:',
        err instanceof Error ? err.message : String(err),
      );
    });
  }

  /**
   * Resolves once local teardown has settled, including the room.disconnect()
   * call that stops the mic capture track. The updater awaits this (bounded)
   * so the installer cannot kill the process while the capture device is
   * still open — a mid-capture kill can leave Bluetooth/USB headsets wedged
   * until they are reconnected (issue #230).
   */
  async waitForTeardown(): Promise<void> {
    await this.teardownComplete;
    await this.roomDisconnectSettled;
  }

  private async disconnectOrdered(): Promise<void> {
    const room = this.room;

    // 3. Cancel pending rAF
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);

    // 4. Clear stats polling
    if (this.statsInterval !== null) clearInterval(this.statsInterval);

    // 4b. Clear post-publish retry timeout
    if (this.postPublishRetryTimeout !== null) clearTimeout(this.postPublishRetryTimeout);

    // 4c. Clear screen share stats polling
    this.stopScreenShareStatsPolling();

    // Stop remote playback immediately. Network/SFU cleanup below can await,
    // but the local user should not keep hearing room or share audio.
    this.cleanupAllParticipantAudio();

    // 4g. Clean up WASAPI audio bridge before room.disconnect() so the track can
    //     be unpublished cleanly and cannot keep publishing after room teardown.
    //     Runs ahead of the screen-share teardown below so that a slow or
    //     failing stopScreenShare()/stopNativeCapture() call cannot delay or
    //     block closing this dedicated AudioContext. Not awaited, matching the
    //     other fire-and-forget teardown calls in this method (see note below).
    this.stopWasapiAudioBridge().catch(() => {});

    // 4d. Clean up native capture bridge (Windows custom share)
    if (this.nativeCapturePollInterval !== null) {
      clearTimeout(this.nativeCapturePollInterval);
      this.nativeCapturePollInterval = null;
    }
    if (this.nativeCaptureKeepaliveInterval !== null) {
      clearInterval(this.nativeCaptureKeepaliveInterval);
      this.nativeCaptureKeepaliveInterval = null;
    }
    this.nativeCaptureStreamAbort?.abort();
    this.nativeCaptureStreamAbort = null;
    this.nativeCaptureFailureUnlisten?.();
    this.nativeCaptureFailureUnlisten = null;
    this.nativeCaptureFailureReason = null;
    this.nativeCaptureFailureReject = null;
    this.nativeCaptureFailureListenerPromise = null;
    this.nativeCaptureUnlisten = null;
    this.nativeCaptureFrameHandler = null;
    this.nativeCaptureEarlyFrames = [];
    this.releaseNativeCaptureDecodedCache();
    this.nativeBridgeCadenceStats = null;
    this.nativeBridgeReportBaseline = null;
    const hadNativeCapturePublication = this.nativeCapturePublication !== null;
    if (hadNativeCapturePublication) {
      // Delegate to stopNativeCapture so unpublishTrack is requested before
      // room.disconnect() runs; it eagerly nulls nativeCapturePublication.
      // Not awaited: disconnect() is a synchronous, fire-and-forget void method
      // used throughout the codebase, and local resource teardown further
      // below must not be gated behind this network round-trip completing.
      this.stopNativeCapture().catch(() => {});
    }
    if (!hadNativeCapturePublication) {
      this.stopScreenShare().catch(() => {});
    }
    if (this.nativeCaptureCanvas) {
      this.nativeCaptureCanvas.remove();
      this.nativeCaptureCanvas = null;
    }

    // 4e. Clear analyser polling
    if (this.analyserInterval !== null) clearInterval(this.analyserInterval);
    this.analyserMap.clear();
    this.analyserHadSignal = false;

    // 4f. Clear local mic monitor
    this.stopLocalMicMonitor();

    // 4g2. Clean up native mic bridge. Tauri listener is unregistered synchronously
    //      inside NativeMicBridge.stop() before the first await.
    if (this.nativeMicBridge) {
      this.nativeMicBridge.stop().catch(() => {});
      this.nativeMicBridge = null;
      this.callbacks.onNativeMicBridgeState?.(false);
    }

    // 4h. Destroy mic processor
    this.micAudioProcessor?.destroy().catch(() => {});
    this.micAudioProcessor = null;
    this.setNoiseSuppressionActive(false);
    this.localMicTrack = null;
    if (this.localCameraMediaTrack) {
      this.localCameraMediaTrack.stop();
      this.localCameraMediaTrack = null;
    }
    this.localCameraPublication = null;

    // 5. Room cleanup (null-safe — room may never have been assigned)
    if (room !== null) {
      for (const entry of this.listeners) {
        room.off(entry.event, entry.handler);
      }
      // Not awaited: room.disconnect() is a network round-trip. Local resource
      // teardown below (AudioContext, gain nodes, mic/camera tracks) must happen
      // immediately and must not be gated behind that round-trip completing.
      // The settled promise is retained so waitForTeardown() callers (the
      // updater) can still wait for the mic capture track to be stopped.
      this.roomDisconnectSettled = Promise.resolve(room.disconnect())
        .then(() => undefined)
        .catch(() => {});
    }

    // 6. Clear listeners registry
    this.listeners = [];

    // 7. Clean up all remote playback graph nodes again in case anything was
    // added during local unpublish. This must disconnect the
    // MediaStreamAudioSourceNode as well as the gain node; otherwise detached
    // screen-share/audio-only streams can keep feeding the Web Audio graph.
    this.cleanupAllParticipantAudio();

    // 8. Clear screen share entries
    for (const entry of this.screenShareElements.values()) {
      entry.trackEndedCleanup?.();
    }
    this.screenShareElements.clear();

    // 8b. Clear deferred screen share audio tracks
    this.screenShareAudioTracks.clear();
    this.screenShareAudioPublications.clear();
    this.screenShareAudioPending.clear();
    this.screenShareAudioViewerOwners.clear();
    this.remoteShareTypes.clear();
    this.audioOnlySharers.clear();

    // 10. Disconnect master gain
    if (this.masterGain) this.masterGain.disconnect();

    // 11. Close AudioContext (ignore errors)
    // Note: wasapiAudioCtx is closed by stopWasapiAudioBridge() called above (step 4g).
    if (this.audioContext) this.audioContext.close().catch(() => {});

    // 12. Remove gesture listeners and device watcher
    if (this.gestureListener) {
      document.removeEventListener('click', this.gestureListener);
      document.removeEventListener('keydown', this.gestureListener);
    }
    this.stopDeviceChangeWatcher();

    // 13. Null out references
    this.room = null;
    this.audioContext = null;
    this.wasapiAudioCtx = null;
    this.masterGain = null;
    this.rafId = null;
    this.statsInterval = null;
    this.analyserInterval = null;
    this.postPublishRetryTimeout = null;
    this.adaptiveState = null;
    this.gestureListener = null;
    this.prevConcealmentEventsTotal = 0;
    this.prevSharePliCount = 0;
    this.prevShareNackCount = 0;
    this.prevShareFramesSent = 0;
    this.prevShareFramesEncoded = 0;
    this.prevShareFrameTimestamp = 0;
    this.lastJitterBufferDelayMs = 0;
    this.lastConcealmentEventsPerInterval = 0;
    this.lastCandidateType = 'unknown';
    this.lastAvailableBandwidthKbps = 0;
    this.lastRttMs = 0;
    this.lastPacketLossPercent = 0;
    this.lastJitterMs = 0;
    this.prevVideoRecvFramesDropped = 0;
    this.prevVideoRecvFreezeCount = 0;
    this.prevVideoRecvTotalFreezesDuration = 0;
    this.prevVideoRecvPliCount = 0;
    this.prevVideoRecvNackCount = 0;

    // 14. Log
    console.log(LOG, 'disconnected');
  }

  /** Enable/disable local microphone track. */
  async setMicEnabled(enabled: boolean): Promise<void> {
    if (!this.room) return;
    // When the native mic bridge is active, the published track is a custom
    // MediaStreamTrack — toggle it directly instead of calling setMicrophoneEnabled
    // which would try to re-request getUserMedia.
    if (this.nativeMicBridge && this.localMicTrack) {
      this.localMicTrack.mediaStreamTrack.enabled = enabled;
      return;
    }
    if (enabled && this.useNativeMicBridgeForMic && !this.localMicTrack) {
      try {
        await this.startNativeMicBridge(this.sessionDenoiseEnabled);
        return;
      } catch (err) {
        console.warn(LOG, 'native mic bridge failed, falling back to browser mic:', err);
        this.callbacks.onSystemEvent(
          `native mic bridge failed - falling back to browser mic (no denoise)`,
        );
      }
    }
    try {
      await this.room.localParticipant.setMicrophoneEnabled(
        enabled,
        enabled ? await this.buildMicrophoneCaptureOptions() : { noiseSuppression: false },
      );
    } catch (err) {
      if (enabled) {
        const message = isMac()
          ? 'Microphone access denied. Enable it in System Settings > Privacy & Security > Microphone, then try again. Continuing in listen-only mode.'
          : `mic permission denied: ${err instanceof Error ? err.message : String(err)} - listen-only mode`;
        this.callbacks.onSystemEvent(message);
      }
    }
  }

  /** Set per-participant volume (0–100 → perceptual gain curve). */
  setParticipantVolume(participantIdentity: string, volume: number): void {
    this.desiredParticipantVolumes.set(participantIdentity, volume);
    const gain = this.participantGains.get(participantIdentity);
    if (gain) {
      gain.gain.setValueAtTime(perceptualGain(volume), this.audioContext?.currentTime ?? 0);
    }
  }

  setParticipantPassthrough(participantIdentity: string, enabled: boolean): void {
    if (enabled) {
      this.participantPassthrough.add(participantIdentity);
    } else {
      this.participantPassthrough.delete(participantIdentity);
    }
    this.updateParticipantFilterGraph(participantIdentity);
  }

  setPassthroughFilterSettings(settings: PassthroughFilterSettings): void {
    this.passthroughFilterSettings = {
      enabled: Boolean(settings.enabled),
      strength: Math.max(0, Math.min(100, Math.round(settings.strength))),
    };
    for (const identity of this.participantGains.keys()) {
      this.updateParticipantFilterGraph(identity);
    }
  }

  /** Set master volume (0–100 → perceptual gain curve). */
  setScreenShareAudioVolume(participantIdentity: string, volume: number): void {
    const key = `${participantIdentity}:screen-share`;
    this.desiredParticipantVolumes.set(key, volume);
    const gain = this.participantGains.get(key);
    if (gain) {
      gain.gain.setValueAtTime(perceptualGain(volume), this.audioContext?.currentTime ?? 0);
    }
  }

  setMasterVolume(volume: number): void {
    if (this.masterGain) {
      this.masterGain.gain.setValueAtTime(
        perceptualGain(volume),
        this.audioContext?.currentTime ?? 0,
      );
    }
  }

  /**
   * Start screen share via browser/WebView getDisplayMedia.
   * This is the path normal Windows/macOS `/share` uses, so leak diagnostics
   * for those repros must be added here, not only in the native picker flow.
   * Returns true if successful, false on cancel/denial.
   */
  async startScreenShare(): Promise<boolean> {
    if (!this.room) return false;

    const pubOpts = await this.prepareScreenSharePublishOptions();
    const profile = this.currentCaptureProfile;
    const nativeShareAudio = usesNativeScreenShareAudio();
    const rustShareAudio = usesRustScreenShareAudio();
    if (DEBUG_WASAPI)
      console.log(
        LOG,
        '[wasapi-diag] startScreenShare: nativeShareAudio=%s profile.audio=%s userAgent=%s',
        nativeShareAudio,
        profile.audio,
        navigator.userAgent.slice(0, 60),
      );

    const captureOpts = {
      resolution: {
        width: profile.resolution.width,
        height: profile.resolution.height,
        frameRate: profile.frameRate,
      },
      contentHint: profile.contentHint,
      surfaceSwitching: profile.surfaceSwitching,
      selfBrowserSurface: profile.selfBrowserSurface,
      // Windows/macOS and Linux capture system audio outside getDisplayMedia,
      // so browser capture stays video-only and audio can be isolated.
      audio: nativeShareAudio || rustShareAudio ? false : profile.audio,
      suppressLocalAudioPlayback: profile.suppressLocalAudioPlayback,
    };

    const publishOpts = buildSdkScreenSharePublishOptions(pubOpts);

    if (isWindows()) {
      // Windows users usually land here, not in beginNativeCaptureLeakSession().
      // Keep this session start in sync with any future leak logging changes.
      this.beginShareLeakSession({
        mode: 'screen_audio',
        sourceId: 'browser-display-media',
        sourceName: 'Browser Screen Share Picker',
        startStage: 'browser_capture_start',
      });
    }

    try {
      this.stopAllInactiveVideoTransceivers();
      this.noteShareLeakPublishStart();
      await this.room.localParticipant.setScreenShareEnabled(true, captureOpts, publishOpts);
      this.captureShareLeakPublishDiagnostics();
      if (this.nativeCaptureLeakSession) {
        this.nativeCaptureLeakSession.activeRaw = await this.captureRawShareLeakMemorySnapshot();
      }
      this.markNativeCaptureLeakStage('publish_track_done');
      if (!nativeShareAudio) {
        this.suppressLocalScreenShareAudio();
      }
      if (nativeShareAudio && profile.audio) {
        await this.startWasapiScreenShareAudio();
        this.suppressLocalScreenShareAudio();
      }
      if (rustShareAudio && profile.audio) {
        await this.startLinuxScreenShareAudio();
      }
      // Initialize adaptive quality state
      this.adaptiveState = {
        currentTier: 'full',
        consecutiveLossPolls: 0,
        consecutiveRecoveryPolls: 0,
        consecutiveBandwidthPolls: 0,
        basePreset: this.currentQuality,
      };
      // Schedule post-publish tuning after a short delay to let the track become live
      this.postPublishRetryTimeout = setTimeout(() => {
        this.postPublishRetryTimeout = null;
        this.applyPostPublishTuning();
      }, 100);
      this.startScreenShareStatsPolling();
      const _shootoutEnv = getShootoutEnv();
      if (_shootoutEnv) startShootoutSampling(_shootoutEnv);

      return true;
    } catch (err) {
      // Fall back to browser defaults on constraint rejection
      const isOverconstrained =
        err instanceof Error &&
        (err.name === 'OverconstrainedError' || err.name.includes('Overconstrained'));
      if (isOverconstrained) {
        console.warn(LOG, 'capture constraints rejected, falling back to defaults:', err.message);
        this.callbacks.onSystemEvent('capture constraints rejected — using browser defaults');
        try {
          const fallbackCaptureOpts =
            nativeShareAudio || rustShareAudio ? { audio: false } : undefined;
          this.stopAllInactiveVideoTransceivers();
          this.noteShareLeakPublishStart();
          await this.room.localParticipant.setScreenShareEnabled(true, fallbackCaptureOpts);
          this.captureShareLeakPublishDiagnostics();
          if (this.nativeCaptureLeakSession) {
            this.nativeCaptureLeakSession.activeRaw =
              await this.captureRawShareLeakMemorySnapshot();
          }
          this.markNativeCaptureLeakStage('publish_track_done');
          if (!nativeShareAudio) {
            this.suppressLocalScreenShareAudio();
          }
          if (nativeShareAudio && profile.audio) {
            await this.startWasapiScreenShareAudio();
            this.suppressLocalScreenShareAudio();
          }
          if (rustShareAudio && profile.audio) {
            await this.startLinuxScreenShareAudio();
          }
          // Initialize adaptive quality state for fallback path too
          this.adaptiveState = {
            currentTier: 'full',
            consecutiveLossPolls: 0,
            consecutiveRecoveryPolls: 0,
            consecutiveBandwidthPolls: 0,
            basePreset: this.currentQuality,
          };
          // Schedule post-publish tuning for fallback path too
          this.postPublishRetryTimeout = setTimeout(() => {
            this.postPublishRetryTimeout = null;
            this.applyPostPublishTuning();
          }, 100);
          this.startScreenShareStatsPolling();
          return true;
        } catch (fallbackErr) {
          this.markNativeCaptureFailure(
            fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          );
          await this.finalizeNativeCaptureLeakSession();
          console.log(
            LOG,
            'screen share fallback failed:',
            fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          );
          this.callbacks.onSystemEvent(
            `screen share failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
          );
          return false;
        }
      }
      // Platform-level permission denial (e.g. macOS Screen Recording permission not
      // granted in System Preferences). Distinct from a user-cancelled picker, which
      // throws NotAllowedError with "Permission denied". Rethrow so the caller can
      // surface a useful OS-level hint rather than silently returning false.
      const isPlatformDenied =
        err instanceof Error &&
        err.name === 'NotAllowedError' &&
        err.message.toLowerCase().includes('not allowed by the user agent');
      if (isPlatformDenied) {
        this.markNativeCaptureFailure(err.message);
        await this.finalizeNativeCaptureLeakSession();
        throw err;
      }
      this.markNativeCaptureFailure(err instanceof Error ? err.message : String(err));
      await this.finalizeNativeCaptureLeakSession();
      console.log(LOG, 'screen share failed:', err instanceof Error ? err.message : String(err));
      this.callbacks.onSystemEvent(
        `screen share failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /** Check if screen share audio track exists and is not muted. */
  hasScreenShareAudio(): boolean {
    if (!this.room) return false;
    const pub = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShareAudio);
    return !!(pub?.track && !pub.isMuted);
  }

  /** Returns the active local screen-share MediaStreamTrack for motion sampling, or null if none. */
  getLocalScreenShareTrack(): MediaStreamTrack | null {
    const pub = this.room?.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    return pub?.track?.mediaStreamTrack ?? null;
  }

  /**
   * A full LiveKit reconnect started. Keep the capture running: the SDK
   * republishes local tracks once the session is back, and
   * finishScreenShareRecovery() checks that it did.
   */
  private beginScreenShareRecovery(): void {
    if (this.screenShareRecovery?.phase === 'pending') return;
    const track = this.room?.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track
      ?.mediaStreamTrack;
    if (!track) return;
    this.screenShareRecovery = { track, phase: 'pending' };
    // Stats and tuning belong to the connection that just dropped.
    this.clearScreenShareRuntimeState();
    console.log(LOG, 'screen share kept alive during LiveKit reconnect');
  }

  /** The user stopped or replaced the share while the reconnect was running. */
  private cancelScreenShareRecovery(): void {
    if (this.screenShareRecovery) this.screenShareRecovery.phase = 'cancelled';
  }

  private async finishScreenShareRecovery(): Promise<void> {
    const recovery = this.screenShareRecovery;
    if (!recovery) return;

    const findRepublished = (): LocalTrackPublication | null => {
      const pub = this.room?.localParticipant.getTrackPublication(Track.Source.ScreenShare);
      return pub?.track?.mediaStreamTrack === recovery.track ? pub : null;
    };
    const isStale = () => this.disposed || this.screenShareRecovery !== recovery;

    // The SDK republishes tracks in parallel and reports Reconnected as soon as
    // one of them fails, so the share can land slightly later.
    let publication = findRepublished();
    const deadline = Date.now() + SCREEN_SHARE_REPUBLISH_GRACE_MS;
    while (
      !publication &&
      recovery.phase === 'pending' &&
      recovery.track.readyState !== 'ended' &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, SCREEN_SHARE_REPUBLISH_POLL_MS));
      if (isStale()) return;
      publication = findRepublished();
    }

    if (recovery.phase === 'cancelled') {
      // Stopped mid-republish: drop the copy the SDK may have put back. The stop
      // was already signaled, so this unpublish must stay silent.
      if (publication) {
        recovery.phase = 'discarding';
        await this.room?.localParticipant.unpublishTrack(recovery.track).catch(() => {});
      }
      recovery.track.stop();
      if (this.screenShareRecovery === recovery) this.screenShareRecovery = null;
      return;
    }

    this.screenShareRecovery = null;
    if (!publication || recovery.track.readyState === 'ended') {
      this.reportScreenShareLost();
      return;
    }

    if (this.nativeCapturePublication) this.nativeCapturePublication = publication;
    // Belonged to the closed peer connection.
    this.screenShareTransceiverForReuse = null;
    this.adaptiveState = {
      currentTier: 'full',
      consecutiveLossPolls: 0,
      consecutiveRecoveryPolls: 0,
      consecutiveBandwidthPolls: 0,
      basePreset: this.currentQuality,
    };
    this.postPublishRetryTimeout = setTimeout(() => {
      this.postPublishRetryTimeout = null;
      this.applyPostPublishTuning();
    }, 100);
    this.startScreenShareStatsPolling();
    this.callbacks.onSystemEvent('Screen share resumed after reconnect');
  }

  /** LiveKit gave up on the session, so a running share cannot come back. */
  private loseScreenShareOnDisconnect(): void {
    const pending = this.screenShareRecovery?.phase === 'pending';
    this.screenShareRecovery = null;
    if (pending || this.nativeCapturePublication) this.reportScreenShareLost();
  }

  private reportScreenShareLost(): void {
    this.clearScreenShareRuntimeState();
    console.warn(LOG, 'screen share could not be resumed after LiveKit reconnect');
    this.callbacks.onSystemEvent('Screen share stopped: it could not resume after the reconnect');
    this.callbacks.onLocalScreenShareLost?.();
  }

  /**
   * After a full reconnect the share-audio track has a new publication on a new
   * peer connection. Point at those so a later stop frees the right transceiver.
   */
  private rebindWasapiAudioPublication(): void {
    if (!this.wasapiAudioPublication) return;
    const publication = this.room?.localParticipant.getTrackPublication(
      Track.Source.ScreenShareAudio,
    );
    if (!publication || publication === this.wasapiAudioPublication) return;
    this.wasapiAudioPublication = publication;
    const track = publication.track?.mediaStreamTrack;
    this.wasapiAudioTransceiver =
      (track &&
        this.getPublisherPeerConnection()
          ?.getTransceivers()
          .find((t) => t.sender.track === track)) ??
      null;
  }

  private clearScreenShareRuntimeState(): void {
    if (this.postPublishRetryTimeout !== null) {
      clearTimeout(this.postPublishRetryTimeout);
      this.postPublishRetryTimeout = null;
    }
    this.stopScreenShareStatsPolling();
    this.adaptiveState = null;
  }

  /**
   * Windows-specific hard teardown for the browser-managed screen share track.
   * Explicitly unpublishes the local track so the browser capture is torn down
   * deterministically, then best-effort clears any residual SDK screen-share
   * state. We still capture the MediaStreamTrack up front so we can force-stop
   * it in finally even if LiveKit has already dropped its publication reference.
   */
  private async hardTeardownLocalScreenShare(
    reason: 'stop' | 'change-source',
    options: { stopNativeAudio: boolean },
  ): Promise<void> {
    if (!this.room) return;

    this.cancelScreenShareRecovery();
    this.clearScreenShareRuntimeState();

    const publication = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    const localTrack = publication?.track;
    const mediaTrack = localTrack?.mediaStreamTrack;
    const settings = getTrackSettingsSafe(mediaTrack);
    const displaySurface =
      typeof settings.displaySurface === 'string' ? settings.displaySurface : 'unknown';
    const beforeState = mediaTrack?.readyState ?? 'missing';
    const expectedTrackId = mediaTrack?.id ?? null;

    console.log(
      LOG,
      `screen share teardown [${reason}]: publication=${!!localTrack} readyState=${beforeState} displaySurface=${displaySurface} nativeAudio=${options.stopNativeAudio}`,
    );

    const leakSession = this.nativeCaptureLeakSession;
    if (leakSession && leakSession.stopRequestedAtMs === null) {
      leakSession.stopRequestedAtMs = Date.now();
      leakSession.activeRaw = await this.captureRawShareLeakMemorySnapshot();
      // Guard against concurrent disconnect() nulling this.room while awaiting above.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.disposed || !this.room) return;
      leakSession.summary.browserWebRtcBeforeStop =
        this.captureBrowserWebRtcSnapshot(expectedTrackId);
      this.markNativeCaptureLeakStage('share_stop_requested');
    }

    if (options.stopNativeAudio && usesNativeScreenShareAudio()) {
      await this.stopWasapiScreenShareAudio();
      // Guard against concurrent disconnect() nulling this.room while awaiting above.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.disposed || !this.room) return;
    }

    let disableFailed = false;
    let manualFallbackUsed = false;
    try {
      if (localTrack) {
        if (leakSession) {
          leakSession.summary.cleanupFlags.unpublishAttempted = true;
        }
        await this.room.localParticipant.unpublishTrack(mediaTrack ?? localTrack);
        manualFallbackUsed = true;
        if (leakSession) {
          leakSession.summary.cleanupFlags.unpublishSucceeded = true;
        }
        this.markNativeCaptureLeakStage('unpublish_done');
        try {
          await this.room.localParticipant.setScreenShareEnabled(false);
        } catch (disableErr) {
          disableFailed = true;
          console.warn(
            LOG,
            `screen share teardown [${reason}] setScreenShareEnabled(false) failed after unpublish: ${disableErr instanceof Error ? disableErr.message : String(disableErr)}`,
          );
        }
      } else {
        if (leakSession) {
          leakSession.summary.cleanupFlags.unpublishAttempted = true;
        }
        await this.room.localParticipant.setScreenShareEnabled(false);
        if (leakSession) {
          leakSession.summary.cleanupFlags.unpublishSucceeded = true;
        }
        this.markNativeCaptureLeakStage('unpublish_done');
      }
    } catch (err) {
      if (localTrack) {
        console.warn(
          LOG,
          `screen share teardown [${reason}] unpublishTrack failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } else {
        disableFailed = true;
        console.warn(
          LOG,
          `screen share teardown [${reason}] setScreenShareEnabled(false) failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      throw err;
    } finally {
      if (leakSession) {
        // this.room?. guards the same concurrent-disconnect race as above; once
        // this.room is non-null, Room.localParticipant is non-optional per the SDK.
        leakSession.summary.cleanupFlags.publicationCleared =
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          this.room?.localParticipant.getTrackPublication(Track.Source.ScreenShare) === undefined;
      }
      if (mediaTrack) {
        try {
          mediaTrack.stop();
        } catch {
          // best-effort finalizer — releasing the capture matters more than stop() errors
        }
        if (leakSession) {
          leakSession.summary.cleanupFlags.trackStopped = true;
        }
        this.markNativeCaptureLeakStage('track_stopped');
        console.log(
          LOG,
          `screen share teardown [${reason}] finalized: readyState=${mediaTrack.readyState} displaySurface=${displaySurface} disableFailed=${disableFailed} manualFallbackUsed=${manualFallbackUsed}`,
        );
      } else {
        console.log(
          LOG,
          `screen share teardown [${reason}] finalized: readyState=missing displaySurface=${displaySurface} disableFailed=${disableFailed} manualFallbackUsed=${manualFallbackUsed}`,
        );
      }
      if (leakSession) {
        leakSession.summary.browserWebRtcAfterStop =
          this.captureBrowserWebRtcSnapshot(expectedTrackId);
      }
      await this.finalizeNativeCaptureLeakSession();
    }
  }

  /** Stop screen share. */
  async stopScreenShare(): Promise<void> {
    if (!this.room) return;
    if (isWindows()) {
      await this.hardTeardownLocalScreenShare('stop', { stopNativeAudio: true });
      return;
    }
    this.cancelScreenShareRecovery();
    this.clearScreenShareRuntimeState();
    if (usesNativeScreenShareAudio()) {
      await this.stopWasapiScreenShareAudio();
    }
    if (usesRustScreenShareAudio()) {
      await this.stopLinuxScreenShareAudio();
    }
    // Guard: disconnect() may have nulled the room while awaiting audio teardown above.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!this.room) return;
    await this.room.localParticipant.setScreenShareEnabled(false);
  }

  /** List available audio devices. */
  async listDevices(): Promise<{ inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[] }> {
    try {
      const [inputs, outputs] = await Promise.all([
        Room.getLocalDevices('audioinput'),
        Room.getLocalDevices('audiooutput'),
      ]);
      return { inputs, outputs };
    } catch (err) {
      console.warn(
        LOG,
        'device enumeration failed:',
        err instanceof Error ? err.message : String(err),
      );
      return { inputs: [], outputs: [] };
    }
  }

  /** Set microphone input volume (0–100). Persists and immediately updates the
   *  composite mic processor if a mic track is active. */
  async setInputVolume(volume: number): Promise<void> {
    await setInputVolume(volume);
    if (!this.localMicTrack) return;
    await this.syncMicProcessor('input_volume_changed', {
      originalTrack: this.localMicTrack.mediaStreamTrack,
    });
  }

  /** Toggle JS-side noise suppression on the active mic track. */
  async setDenoiseEnabled(enabled: boolean): Promise<void> {
    if (this.nativeMicBridge) {
      await this.nativeMicBridge.setDenoiseEnabled(enabled);
      return;
    }
    this.jsDenoise = this.shouldUseJsNoiseSuppression(enabled);
    if (!this.localMicTrack) return;
    this.logNoiseSuppressionCapabilities(this.localMicTrack.mediaStreamTrack, 'toggle');
    await this.syncMicProcessor('toggle', { originalTrack: this.localMicTrack.mediaStreamTrack });
  }

  /** Switch audio input device. Persists the choice and immediately applies it
   *  when a room is connected (mirrors setOutputDevice behaviour). */
  async setInputDevice(deviceId: string): Promise<void> {
    // Persist first so applyAudioInputDevice reads the new value.
    await setStoreValue(STORE_KEYS.audioInputDevice, deviceId);
    if (this.nativeMicBridge) {
      await this.nativeMicBridge.setInputDevice(deviceId);
      return;
    }
    console.log(NS_LOG, `input_device_switch device=${deviceId}`);
    await this.applyAudioInputDevice();
  }

  /** Switch audio output device. Persists the choice and immediately reroutes
   *  the Web Audio context so Wavis audio leaves the system default endpoint. */
  async setOutputDevice(deviceId: string): Promise<void> {
    if (!this.room) return;
    if (DEBUG_AUDIO_OUTPUT)
      console.log(LOG, '[audio-output] setOutputDevice called — persisting deviceId:', deviceId);
    // Persist first so applyAudioOutputDevice reads the new value.
    await setStoreValue(STORE_KEYS.audioOutputDevice, deviceId);
    await this.applyAudioOutputDevice();
  }

  /**
   * Apply a quality preset to the active screen share track.
   * Looks up the preset from QUALITY_PRESETS, applies constraints and contentHint.
   * On failure, logs a warning and retains the previous quality setting.
   */
  async setScreenShareQuality(quality: ShareQuality): Promise<void> {
    const previousQuality = this.currentQuality;
    this.currentQuality = quality;
    if (!this.room) return;
    const pub = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    if (!pub || !pub.track) return;

    const isNativeCapture = this.nativeCapturePublication !== null;
    const preset = isNativeCapture ? windowsNativeCapturePreset(quality) : QUALITY_PRESETS[quality];
    try {
      const track = pub.track.mediaStreamTrack;
      track.contentHint = preset.contentHint;
      const constraints: MediaTrackConstraints = { frameRate: { max: preset.maxFramerate } };
      // Native Rust capture already emits AR-preserving frames at a fixed size —
      // stamping a 16:9 box here just makes Chromium's video adapter re-scale
      // the encoder output on every switch. Only browser (getDisplayMedia)
      // captures need the AR-fitted box.
      if (!isNativeCapture) {
        const fitted = fitPresetToSourceAspect(preset.resolution, getTrackSettingsSafe(track));
        if (fitted) {
          constraints.width = { ideal: fitted.width };
          constraints.height = { ideal: fitted.height };
        }
      }
      await track.applyConstraints(constraints);
      this.callbacks.onSystemEvent(`screen share quality: ${quality}`);
      // Re-report actual quality info so the UI updates
      const settings = getTrackSettingsSafe(track);
      this.callbacks.onShareQualityInfo?.({
        width: (settings.width as number) || 0,
        height: (settings.height as number) || 0,
        frameRate: (settings.frameRate as number) || 0,
      });
    } catch (err) {
      console.warn(LOG, 'setScreenShareQuality failed:', err);
      this.currentQuality = previousQuality;
    }
  }

  /**
   * Restart screen share with audio enabled/disabled.
   * On Windows/macOS: decouples audio from video — starts/stops native audio
   * capture only, video track stays live (no getDisplayMedia restart).
   * On other platforms: LiveKit SDK requires re-publishing to toggle audio.
   * Preserves the current capture profile and publish options.
   * Returns true if successful.
   */
  async restartScreenShareWithAudio(withAudio: boolean): Promise<boolean> {
    if (!this.room) return false;

    // Windows/macOS: audio is decoupled from video — toggle the native bridge
    // only, keeping the video track live.
    if (usesNativeScreenShareAudio()) {
      try {
        if (withAudio) {
          await this.startWasapiScreenShareAudio();
        } else {
          await this.stopWasapiScreenShareAudio();
        }
        this.callbacks.onSystemEvent(`screen share audio: ${withAudio ? 'on' : 'off'}`);
        return true;
      } catch (err) {
        console.log(
          LOG,
          'restartScreenShareWithAudio (WASAPI) failed:',
          err instanceof Error ? err.message : String(err),
        );
        this.callbacks.onSystemEvent(
          `screen share audio toggle failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    }

    // Linux: audio is captured by the Rust pipeline (PulseAudio → Rust LiveKit
    // SDK via conn.feed_screen_audio); the JS SDK never publishes the
    // ScreenShareAudio track, so the macOS-style mute/unmute and the
    // getDisplayMedia({audio:true}) restart below both miss. Drive the Rust
    // audio_share_start / audio_share_stop IPC directly instead.
    if (isLinux()) {
      try {
        if (withAudio) {
          const sourceId = await invoke<string>('get_default_audio_monitor_fast');
          const result = await invoke<AudioShareStartResult>('audio_share_start', { sourceId });
          emitAudioCaptureSelectionTelemetry(result);
        } else {
          await invoke('audio_share_stop');
        }
        this.callbacks.onSystemEvent(`screen share audio: ${withAudio ? 'on' : 'off'}`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(LOG, 'restartScreenShareWithAudio (Linux) failed:', msg);
        this.callbacks.onSystemEvent(`screen share audio toggle failed: ${msg}`);
        return false;
      }
    }

    // ── macOS fallback ────────────────────────────────────────────────────────
    //
    // Preferred path: mute/unmute the existing ScreenShareAudio track.
    // This never calls getDisplayMedia and works from any call context
    // (including Tauri IPC callbacks where user-gesture propagation is lost
    // between windows). Only falls back to a full setScreenShareEnabled restart
    // when no audio track exists yet (share started without audio).
    const audioPublication = this.room.localParticipant.getTrackPublication(
      Track.Source.ScreenShareAudio,
    );
    const hasUserGesture =
      typeof navigator !== 'undefined' &&
      (navigator as { userActivation?: { isActive: boolean } }).userActivation?.isActive === true;

    if (DEBUG_SHARE_AUDIO) {
      console.log(LOG, '[share-audio] restartScreenShareWithAudio', {
        withAudio,
        hasAudioTrack: !!audioPublication?.track,
        trackMuted: audioPublication?.isMuted,
        hasUserGesture,
        userActivationIsActive: (navigator as { userActivation?: { isActive: boolean } })
          .userActivation?.isActive,
      });
    }

    // Fast path: mute/unmute existing track — no getDisplayMedia needed.
    if (audioPublication?.track) {
      try {
        if (withAudio) {
          if (DEBUG_SHARE_AUDIO)
            console.log(LOG, '[share-audio] unmuting existing ScreenShareAudio track');
          await audioPublication.track.unmute();
        } else {
          if (DEBUG_SHARE_AUDIO)
            console.log(LOG, '[share-audio] muting existing ScreenShareAudio track');
          await audioPublication.track.mute();
        }
        this.callbacks.onSystemEvent(`screen share audio: ${withAudio ? 'on' : 'off'}`);
        return true;
      } catch (muteErr) {
        if (DEBUG_SHARE_AUDIO)
          console.warn(
            LOG,
            '[share-audio] mute/unmute failed, falling through to restart:',
            muteErr,
          );
        // Fall through to full restart below.
      }
    }

    // Slow path: no audio track exists yet (share started without audio) — need
    // a full setScreenShareEnabled restart, which calls getDisplayMedia.
    // This requires a direct user gesture in THIS window. On macOS, gestures from
    // a child Tauri window (e.g. ScreenSharePage) do NOT transfer here via IPC.
    if (DEBUG_SHARE_AUDIO)
      console.log(
        LOG,
        '[share-audio] no existing audio track — full restart required, hasUserGesture:',
        hasUserGesture,
      );
    if (!hasUserGesture) {
      if (DEBUG_SHARE_AUDIO)
        console.warn(LOG, '[share-audio] skipping restart: no user gesture in this window');
      this.callbacks.onSystemEvent(
        'screen share audio toggle skipped — use the audio button in the main window',
      );
      return false;
    }

    const pubOpts = await this.prepareScreenSharePublishOptions();
    const profile = this.currentCaptureProfile;

    const captureOpts = {
      resolution: {
        width: profile.resolution.width,
        height: profile.resolution.height,
        frameRate: profile.frameRate,
      },
      contentHint: profile.contentHint,
      surfaceSwitching: profile.surfaceSwitching,
      selfBrowserSurface: profile.selfBrowserSurface,
      audio: usesNativeScreenShareAudio() || usesRustScreenShareAudio() ? false : withAudio,
      suppressLocalAudioPlayback: profile.suppressLocalAudioPlayback,
    };

    const publishOpts = buildSdkScreenSharePublishOptions(pubOpts);

    try {
      if (DEBUG_SHARE_AUDIO)
        console.log(
          LOG,
          '[share-audio] calling setScreenShareEnabled(false) then setScreenShareEnabled(true, audio:',
          withAudio,
          ')',
        );
      this.clearScreenShareRuntimeState();
      await this.room.localParticipant.setScreenShareEnabled(false);
      await this.room.localParticipant.setScreenShareEnabled(true, captureOpts, publishOpts);
      // Suppress local audio playback on the screen share audio track
      if (withAudio) this.suppressLocalScreenShareAudio();
      // Reinitialize adaptive quality state on restart
      this.adaptiveState = {
        currentTier: 'full',
        consecutiveLossPolls: 0,
        consecutiveRecoveryPolls: 0,
        consecutiveBandwidthPolls: 0,
        basePreset: this.currentQuality,
      };
      // Re-apply post-publish tuning after the new track is published
      this.postPublishRetryTimeout = setTimeout(() => {
        this.postPublishRetryTimeout = null;
        this.applyPostPublishTuning();
      }, 100);
      this.startScreenShareStatsPolling();
      this.callbacks.onSystemEvent(`screen share audio: ${withAudio ? 'on' : 'off'}`);
      return true;
    } catch (err) {
      console.log(
        LOG,
        'restartScreenShareWithAudio failed:',
        err instanceof Error ? err.message : String(err),
      );
      this.callbacks.onSystemEvent(
        `screen share restart failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Change the screen share source (re-pick window/screen).
   *
   * Acquire-before-drop: shows the OS picker while the existing publication
   * stays live, so remote viewers never see an interruption. The old track is
   * replaced in-place only after the user confirms a new source. If the user
   * cancels the picker, the existing share continues uninterrupted.
   *
   * When no publication is currently active (share not yet started), falls
   * through to the standard setScreenShareEnabled path.
   *
   * Returns true if the source was changed successfully.
   */
  async changeScreenShareSource(): Promise<boolean> {
    if (!this.room) return false;

    const pubOpts = await this.prepareScreenSharePublishOptions();
    const profile = this.currentCaptureProfile;

    const captureOpts = {
      resolution: {
        width: profile.resolution.width,
        height: profile.resolution.height,
        frameRate: profile.frameRate,
      },
      contentHint: profile.contentHint,
      surfaceSwitching: profile.surfaceSwitching,
      selfBrowserSurface: profile.selfBrowserSurface,
      audio: usesNativeScreenShareAudio() || usesRustScreenShareAudio() ? false : profile.audio,
      suppressLocalAudioPlayback: profile.suppressLocalAudioPlayback,
    };

    const publishOpts = buildSdkScreenSharePublishOptions(pubOpts);

    const publication = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    const existingLocalTrack = publication?.track;

    try {
      if (existingLocalTrack) {
        // Acquire-before-drop: show the OS picker while the current share stays live.
        // getDisplayMedia throws (NotAllowedError / AbortError) if the user cancels,
        // at which point we return false without touching the existing publication.
        const newStream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            width: captureOpts.resolution.width,
            height: captureOpts.resolution.height,
            frameRate: captureOpts.resolution.frameRate,
            // Non-standard Chrome constraints — cast to avoid TS errors.
            surfaceSwitching: captureOpts.surfaceSwitching,
            selfBrowserSurface: captureOpts.selfBrowserSurface,
          } as MediaTrackConstraints,
          audio: captureOpts.audio
            ? ({
                suppressLocalAudioPlayback: captureOpts.suppressLocalAudioPlayback,
              } as MediaTrackConstraints)
            : false,
        });

        const newVideoTrack = newStream.getVideoTracks()[0];
        // Without noUncheckedIndexedAccess, TS types getVideoTracks()[0] as always
        // defined even though an empty track array is a real getDisplayMedia edge case.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!newVideoTrack) {
          newStream.getTracks().forEach((t) => t.stop());
          return false;
        }

        // Apply content hint to the new track before replacing.
        (newVideoTrack as MediaStreamTrack & { contentHint: string }).contentHint =
          captureOpts.contentHint;

        // Replace the track in-place — existing publication stays live for remote viewers.
        try {
          await (existingLocalTrack as LocalVideoTrack).replaceTrack(newVideoTrack, {
            userProvidedTrack: true,
          });
        } catch (replaceErr) {
          // Stop the newly acquired track so we don't leak the capture handle.
          newVideoTrack.stop();
          throw replaceErr;
        }

        // Suppress local audio playback on browser-managed screen share audio.
        // Native WASAPI audio is left running — consistent with the original
        // change-source path which also kept native audio alive (stopNativeAudio: false).
        if (!usesNativeScreenShareAudio() && profile.audio) {
          this.suppressLocalScreenShareAudio();
        }
      } else {
        // No existing publication — use the standard capture-and-publish path.
        await this.room.localParticipant.setScreenShareEnabled(true, captureOpts, publishOpts);
        if (!usesNativeScreenShareAudio() && profile.audio) this.suppressLocalScreenShareAudio();
      }

      // Reinitialize adaptive quality and stats for the new source.
      this.clearScreenShareRuntimeState();
      this.adaptiveState = {
        currentTier: 'full',
        consecutiveLossPolls: 0,
        consecutiveRecoveryPolls: 0,
        consecutiveBandwidthPolls: 0,
        basePreset: this.currentQuality,
      };
      // Re-apply post-publish tuning after the new track is published.
      this.postPublishRetryTimeout = setTimeout(() => {
        this.postPublishRetryTimeout = null;
        this.applyPostPublishTuning();
      }, 100);
      this.startScreenShareStatsPolling();
      return true;
    } catch (err) {
      console.log(
        LOG,
        'changeScreenShareSource failed:',
        err instanceof Error ? err.message : String(err),
      );
      // Do NOT tear down the existing publication on failure — the user may have
      // cancelled the picker, in which case the original share is still active.
      return false;
    }
  }

  /**
   * Returns true when a local screen share publication is currently active.
   * Used by voice-room.ts to reconcile backend signaling state after a failed
   * source change.
   */
  hasActiveScreenShareTrack(): boolean {
    if (!this.room) return false;
    return (
      this.room.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track !== undefined
    );
  }

  /**
   * Monitor a remote screen share track's underlying MediaStreamTrack for
   * replacement. When the streamer changes which window they're sharing,
   * LiveKit replaces the mediaStreamTrack on the RemoteTrack. The old track
   * fires 'ended', but our stored MediaStream still references it — causing
   * a black screen in the viewer. This method detects the replacement and
   * rebuilds the stream.
   *
   * Returns a cleanup function to remove the listener.
   */
  private monitorScreenShareTrack(
    participant: RemoteParticipant,
    publication: RemoteTrackPublication,
    track: RemoteTrack,
  ): () => void {
    const mst = track.mediaStreamTrack;
    let cleaned = false;

    const onEnded = () => {
      if (this.disposed || cleaned) return;
      console.log(
        LOG,
        `monitorScreenShareTrack: track ended for ${participant.identity} — trackSid: ${track.sid ?? '?'}, readyState: ${mst.readyState}, ts: ${Date.now()}`,
      );

      // The 'ended' event may fire before LiveKit has swapped in the new
      // track on the publication. Try immediately, then retry with backoff
      // to cover longer reconnection windows.
      const tryRebuild = (): boolean => {
        const currentTrack = publication.track;
        if (
          !currentTrack ||
          currentTrack.mediaStreamTrack === mst ||
          currentTrack.mediaStreamTrack.readyState === 'ended'
        ) {
          return false;
        }

        const entry = this.screenShareElements.get(participant.identity);
        if (!entry) return true; // entry gone, nothing to rebuild

        console.log(
          LOG,
          `screen share track replaced for ${participant.identity}, rebuilding stream — oldTrackSid: ${entry.trackSid}, newTrackSid: ${currentTrack.sid ?? '?'}, ts: ${Date.now()}`,
        );

        // Build a new MediaStream from the replacement track
        const newStream = new MediaStream([currentTrack.mediaStreamTrack]);

        // Keep the publication subscribed but not forwarded — see
        // attachRemoteScreenShareTrack.
        publication.setEnabled(false);

        // Clean up old listener and install a new one for the replacement track
        cleaned = true;
        mst.removeEventListener('ended', onEnded);

        // Update the entry with the new stream and a fresh monitor
        this.screenShareElements.set(participant.identity, {
          stream: newStream,
          startedAtMs: entry.startedAtMs,
          trackSid: currentTrack.sid ?? entry.trackSid,
          trackEndedCleanup: this.monitorScreenShareTrack(participant, publication, currentTrack),
        });

        // Re-emit so the loopback bridge rebuilds with the new stream
        this.callbacks.onScreenShareSubscribed(participant.identity, newStream);
        console.log(
          LOG,
          `monitorScreenShareTrack: rebuild succeeded for ${participant.identity} — newStreamId: ${newStream.id}, newTrackSid: ${currentTrack.sid ?? '?'}, ts: ${Date.now()}`,
        );
        return true;
      };

      if (tryRebuild()) return;

      // Retry with backoff so longer LiveKit reconnections can still recover.
      const delays = [200, 400, 800];
      let attempt = 0;

      const retryLoop = () => {
        if (attempt >= delays.length) {
          console.log(
            LOG,
            `screen share track ended for ${participant.identity}, no replacement after ${attempt + 1} attempts — trackSid: ${track.sid ?? '?'}, ts: ${Date.now()}`,
          );
          return;
        }

        setTimeout(() => {
          if (this.disposed || cleaned) return;
          if (tryRebuild()) return;
          attempt += 1;
          retryLoop();
        }, delays[attempt]);
      };

      retryLoop();
    };

    mst.addEventListener('ended', onEnded);

    return () => {
      cleaned = true;
      mst.removeEventListener('ended', onEnded);
    };
  }

  /** Return list of active remote screen shares, sorted by startedAtMs descending (most recent first). */
  getActiveScreenShares(): Array<{ identity: string; stream: MediaStream; startedAtMs: number }> {
    return Array.from(this.screenShareElements.entries())
      .map(([identity, entry]) => ({
        identity,
        stream: entry.stream,
        startedAtMs: entry.startedAtMs,
      }))
      .sort((a, b) => b.startedAtMs - a.startedAtMs);
  }

  refreshRemoteScreenShare(participantIdentity: string): void {
    const participant = this.room?.remoteParticipants.get(participantIdentity);
    if (!participant) {
      if (DEBUG_SHARE_TRACK_SUB) {
        console.log(
          LOG,
          `refreshRemoteScreenShare: no LiveKit remoteParticipant for identity ${participantIdentity} — retry will silently no-op`,
        );
      }
      return;
    }

    const publication = participant.getTrackPublication(Track.Source.ScreenShare);
    if (!publication || publication.kind !== Track.Kind.Video) {
      if (DEBUG_SHARE_TRACK_SUB) {
        console.log(
          LOG,
          `refreshRemoteScreenShare: no screen-share video publication for ${participantIdentity}`,
        );
      }
      return;
    }

    // Both are declared non-optional in the livekit-client SDK, but this
    // file's own test mocks construct partial publication objects that don't
    // always implement them (confirmed against livekit-media.test.ts).
    // Subscribed but not forwarded — see attachRemoteScreenShareTrack.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    publication.setSubscribed?.(true);
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    publication.setEnabled?.(false);

    const track = publication.track;
    if (track && track.kind === Track.Kind.Video) {
      this.attachRemoteScreenShareTrack(participant, publication, track, 'signaling_recovery');
    }
  }

  /* ─── Post-Publish Track Tuning ──────────────────────────────── */

  /**
   * Apply post-publish tuning to the screen share track:
   * - Set contentHint to 'detail' for text/UI clarity
   * - Apply constraints for ideal resolution and minimum frame rate
   * - Retry once on failure, then log warning and continue
   */
  private applyPostPublishTuning(): void {
    if (!this.room) return;

    const pub = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    const mediaTrack = pub?.track?.mediaStreamTrack;
    if (!mediaTrack) {
      console.warn(LOG, 'post-publish tuning: no screen share track found');
      return;
    }

    // Set content hint for text/UI clarity
    mediaTrack.contentHint = 'detail';

    // Apply constraints with retry logic — derive from active preset so the
    // floor/ideal values never conflict with the preset's maxFramerate.
    const preset = QUALITY_PRESETS[this.currentQuality];
    const idealFps = preset.maxFramerate;
    const constraints: MediaTrackConstraints = {
      frameRate: { min: 24, ideal: idealFps },
    };
    // Native Rust capture already produces AR-preserving frames at a fixed
    // size; only fit a width/height box for browser (getDisplayMedia) captures.
    if (!this.nativeCapturePublication) {
      const fitted = fitPresetToSourceAspect(preset.resolution, getTrackSettingsSafe(mediaTrack));
      if (fitted) {
        constraints.width = { ideal: fitted.width };
        constraints.height = { ideal: fitted.height };
      }
    }

    const reportQualityInfo = () => {
      const settings = getTrackSettingsSafe(mediaTrack);
      const info: ShareQualityInfo = {
        width: (settings.width as number) || 0,
        height: (settings.height as number) || 0,
        frameRate: (settings.frameRate as number) || 0,
      };
      console.log(LOG, `screen share actual: ${info.width}x${info.height} @ ${info.frameRate}fps`);
      this.callbacks.onShareQualityInfo?.(info);
    };

    mediaTrack
      .applyConstraints(constraints)
      .then(() => {
        reportQualityInfo();
      })
      .catch(() => {
        // First failure — retry once after 300ms
        this.postPublishRetryTimeout = setTimeout(() => {
          this.postPublishRetryTimeout = null;
          mediaTrack
            .applyConstraints(constraints)
            .then(() => {
              reportQualityInfo();
            })
            .catch((retryErr: unknown) => {
              // Second failure — log warning, report whatever we got, and continue
              console.warn(
                LOG,
                'post-publish applyConstraints failed after retry:',
                retryErr instanceof Error ? retryErr.message : String(retryErr),
              );
              reportQualityInfo();
            });
        }, 300);
      });
  }

  /* ─── Screen Share Sender Stats Polling ───────────────────────── */

  /**
   * Start periodic sender stats logging for the active screen share.
   * Polls every 5 seconds, logging outbound bitrate, fps, and quality limitation reason.
   * On polling failure, logs a warning and skips that cycle.
   */
  private startScreenShareStatsPolling(): void {
    this.stopScreenShareStatsPolling();
    let prevBytesSent = 0;
    let prevTimestamp = 0;
    this.screenShareStatsInterval = setInterval(() => {
      if (this.disposed || !this.room) {
        this.stopScreenShareStatsPolling();
        return;
      }
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const engine = (this.room as any).engine;
        const publisher = engine?.pcManager?.publisher;
        if (publisher && typeof publisher.getStats === 'function') {
          publisher
            .getStats()
            .then(async (report: RTCStatsReport) => {
              if (this.disposed) return;
              try {
                let bytesSent = 0;
                let timestamp = 0;
                let fps = 0;
                let browserReportedFps = 0;
                let framesSentCumulative = 0;
                let framesEncodedCumulative = 0;
                let qualityLimitation = 'none';
                let packetsSent = 0;
                let packetsLost = 0;
                let frameWidth = 0;
                let frameHeight = 0;
                let pliCountCumulative = 0;
                let nackCountCumulative = 0;
                let availableBandwidthKbps = 0;
                report.forEach((stat: Record<string, unknown>) => {
                  if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
                    if (typeof stat.bytesSent === 'number') bytesSent = stat.bytesSent;
                    if (typeof stat.timestamp === 'number') timestamp = stat.timestamp;
                    if (typeof stat.framesPerSecond === 'number')
                      browserReportedFps = stat.framesPerSecond;
                    if (typeof stat.framesSent === 'number') framesSentCumulative = stat.framesSent;
                    if (typeof stat.framesEncoded === 'number')
                      framesEncodedCumulative = stat.framesEncoded;
                    if (typeof stat.qualityLimitationReason === 'string')
                      qualityLimitation = stat.qualityLimitationReason;
                    if (typeof stat.packetsSent === 'number') packetsSent = stat.packetsSent;
                    if (typeof stat.frameWidth === 'number') frameWidth = stat.frameWidth;
                    if (typeof stat.frameHeight === 'number') frameHeight = stat.frameHeight;
                    if (typeof stat.pliCount === 'number') pliCountCumulative = stat.pliCount;
                    if (typeof stat.nackCount === 'number') nackCountCumulative = stat.nackCount;
                  }
                  // Read packet loss from remote-inbound-rtp (RTCP receiver reports for our outbound stream)
                  if (stat.type === 'remote-inbound-rtp' && stat.kind === 'video') {
                    if (typeof stat.packetsLost === 'number') packetsLost = stat.packetsLost;
                  }
                  // Available outgoing bandwidth from nominated ICE candidate pair
                  if (stat.type === 'candidate-pair' && stat.nominated === true) {
                    if (typeof stat.availableOutgoingBitrate === 'number') {
                      availableBandwidthKbps = Math.round(stat.availableOutgoingBitrate / 1000);
                    }
                  }
                });
                let bitrateKbps = 0;
                if (prevTimestamp > 0 && timestamp > prevTimestamp) {
                  const deltaBytes = bytesSent - prevBytesSent;
                  const deltaSec = (timestamp - prevTimestamp) / 1000;
                  bitrateKbps = Math.round((deltaBytes * 8) / deltaSec / 1000);
                }
                prevBytesSent = bytesSent;
                prevTimestamp = timestamp;

                let framesSentFps = 0;
                let framesEncodedFps = 0;
                if (this.prevShareFrameTimestamp > 0 && timestamp > this.prevShareFrameTimestamp) {
                  const deltaSec = (timestamp - this.prevShareFrameTimestamp) / 1000;
                  framesSentFps = Math.max(
                    0,
                    (framesSentCumulative - this.prevShareFramesSent) / deltaSec,
                  );
                  framesEncodedFps = Math.max(
                    0,
                    (framesEncodedCumulative - this.prevShareFramesEncoded) / deltaSec,
                  );
                }
                this.prevShareFramesSent = framesSentCumulative;
                this.prevShareFramesEncoded = framesEncodedCumulative;
                this.prevShareFrameTimestamp = timestamp;
                fps =
                  framesSentFps > 0
                    ? framesSentFps
                    : framesEncodedFps > 0
                      ? framesEncodedFps
                      : browserReportedFps;

                // Compute outbound packet loss percentage
                const totalPackets = packetsSent + packetsLost;
                const packetLossPercent =
                  totalPackets > 0 ? Math.round((packetsLost / totalPackets) * 1000) / 10 : 0;

                // Compute per-interval deltas for PLI and NACK (avoid reporting ever-growing cumulative totals)
                const pliCount = Math.max(0, pliCountCumulative - this.prevSharePliCount);
                const nackCount = Math.max(0, nackCountCumulative - this.prevShareNackCount);
                this.prevSharePliCount = pliCountCumulative;
                this.prevShareNackCount = nackCountCumulative;

                console.log(
                  LOG,
                  `screen share stats: bitrate=${bitrateKbps}kbps fps=${fps} ${frameWidth}x${frameHeight} qualityLimitation=${qualityLimitation} loss=${packetLossPercent}% pli=${pliCount} nack=${nackCount}`,
                );

                // Feed packet loss and quality limitation to adaptive quality logic
                this.processAdaptiveQuality(packetLossPercent, qualityLimitation);

                // Forward stats to diagnostics window (optional callback, 5s cadence)
                await this.refreshWindowsNativeCaptureDiagnosticsForStats();
                const nativeBridge = this.nativeBridgeCadenceStats
                  ? this.snapshotNativeBridgeStatsForReport()
                  : undefined;
                if (nativeBridge && fps <= 0) {
                  fps = nativeBridge.writerFps;
                }
                this.callbacks.onShareStats?.({
                  bitrateKbps,
                  fps,
                  browserReportedFps,
                  framesSentFps,
                  framesEncodedFps,
                  qualityLimitationReason: qualityLimitation,
                  packetLossPercent,
                  frameWidth,
                  frameHeight,
                  pliCount,
                  nackCount,
                  availableBandwidthKbps,
                  nativeBridge,
                });
              } catch {
                console.warn(LOG, 'screen share stats parsing failed, skipping cycle');
              }
            })
            .catch(() => {
              console.warn(LOG, 'screen share stats polling failed, skipping cycle');
              this.emitNativeBridgeShareStatsFallback();
            });
        } else {
          this.emitNativeBridgeShareStatsFallback();
        }
      } catch {
        console.warn(LOG, 'screen share stats polling failed, skipping cycle');
        this.emitNativeBridgeShareStatsFallback();
      }
    }, 5000);
  }

  /* ─── Adaptive Quality Processing ──────────────────────────────── */

  /**
   * Process adaptive quality based on outbound packet loss and quality limitation.
   * Called from stats polling every 5 seconds.
   *
   * Tier transitions (step-down triggers — whichever fires first):
   * - Packet loss: full → reduced-fps at >5% for 2 polls; reduced-fps → reduced-resolution at >15% for 2 polls
   * - Bandwidth limitation: any tier → next lower tier when qualityLimitationReason === 'bandwidth' for 3 consecutive polls (15s)
   *
   * Recovery: any reduced tier → previous tier when loss < 3% AND no bandwidth limitation for 3 consecutive polls (15s)
   */
  private processAdaptiveQuality(packetLossPercent: number, qualityLimitation: string): void {
    if (!this.adaptiveState || !this.room) return;
    if (this.nativeCapturePublication) {
      return;
    }

    const state = this.adaptiveState;
    const oldTier = state.currentTier;
    const isBandwidthLimited = qualityLimitation === 'bandwidth';

    // --- Bandwidth limitation step-down (works at any tier except reduced-resolution) ---
    if (isBandwidthLimited && oldTier !== 'reduced-resolution') {
      state.consecutiveBandwidthPolls++;
      if (state.consecutiveBandwidthPolls >= ADAPTIVE_BANDWIDTH_STEPDOWN_POLLS) {
        const newTier: AdaptiveTier = oldTier === 'full' ? 'reduced-fps' : 'reduced-resolution';
        state.currentTier = newTier;
        state.consecutiveBandwidthPolls = 0;
        state.consecutiveLossPolls = 0;
        state.consecutiveRecoveryPolls = 0;
        this.applyAdaptiveTierConstraints(oldTier, newTier, packetLossPercent);
        return;
      }
    } else {
      state.consecutiveBandwidthPolls = 0;
    }

    // --- Packet loss step-down logic ---
    if (oldTier === 'full' && packetLossPercent > ADAPTIVE_LOSS_THRESHOLD_MODERATE) {
      state.consecutiveLossPolls++;
      state.consecutiveRecoveryPolls = 0;
      if (state.consecutiveLossPolls >= ADAPTIVE_STEPDOWN_POLLS) {
        state.currentTier = 'reduced-fps';
        state.consecutiveLossPolls = 0;
        this.applyAdaptiveTierConstraints('full', 'reduced-fps', packetLossPercent);
        return;
      }
    } else if (oldTier === 'reduced-fps' && packetLossPercent > ADAPTIVE_LOSS_THRESHOLD_SEVERE) {
      state.consecutiveLossPolls++;
      state.consecutiveRecoveryPolls = 0;
      if (state.consecutiveLossPolls >= ADAPTIVE_STEPDOWN_POLLS) {
        state.currentTier = 'reduced-resolution';
        state.consecutiveLossPolls = 0;
        this.applyAdaptiveTierConstraints('reduced-fps', 'reduced-resolution', packetLossPercent);
        return;
      }
    } else if (oldTier === 'full') {
      state.consecutiveLossPolls = 0;
    } else if (oldTier === 'reduced-fps' && packetLossPercent <= ADAPTIVE_LOSS_THRESHOLD_SEVERE) {
      if (packetLossPercent >= ADAPTIVE_RECOVERY_THRESHOLD) {
        state.consecutiveLossPolls = 0;
      }
    }

    // --- Recovery logic (requires both low loss AND no bandwidth limitation) ---
    if (
      oldTier !== 'full' &&
      packetLossPercent < ADAPTIVE_RECOVERY_THRESHOLD &&
      !isBandwidthLimited
    ) {
      state.consecutiveRecoveryPolls++;
      state.consecutiveLossPolls = 0;
      if (state.consecutiveRecoveryPolls >= ADAPTIVE_RECOVERY_POLLS) {
        const newTier: AdaptiveTier = oldTier === 'reduced-resolution' ? 'reduced-fps' : 'full';
        state.currentTier = newTier;
        state.consecutiveRecoveryPolls = 0;
        this.applyAdaptiveTierConstraints(oldTier, newTier, packetLossPercent);
        return;
      }
    } else if (oldTier !== 'full') {
      // Either loss is too high or bandwidth is still limited — reset recovery counter
      if (packetLossPercent >= ADAPTIVE_RECOVERY_THRESHOLD || isBandwidthLimited) {
        state.consecutiveRecoveryPolls = 0;
      }
    }
  }

  /**
   * Apply constraints for an adaptive tier transition.
   * Uses applyConstraints on the capture track (not simulcast layer switching).
   */
  private applyAdaptiveTierConstraints(
    oldTier: AdaptiveTier,
    newTier: AdaptiveTier,
    packetLossPercent: number,
  ): void {
    if (!this.room) return;

    const pub = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    const mediaTrack = pub?.track?.mediaStreamTrack;
    if (!mediaTrack) {
      console.warn(LOG, 'adaptive quality: no screen share track for tier change');
      return;
    }

    const preset = QUALITY_PRESETS[this.adaptiveState?.basePreset ?? this.currentQuality];

    // Determine target resolution and fps based on the new tier
    let targetWidth = preset.resolution.width;
    let targetHeight = preset.resolution.height;
    let targetFps = preset.maxFramerate;

    if (newTier === 'reduced-fps') {
      // Reduce FPS by one tier from the base preset's fps
      const currentFpsIdx = FPS_TIERS.indexOf(targetFps);
      if (currentFpsIdx >= 0 && currentFpsIdx < FPS_TIERS.length - 1) {
        targetFps = FPS_TIERS[currentFpsIdx + 1];
      } else if (currentFpsIdx < 0) {
        // Base fps not in tiers — just halve it
        targetFps = Math.max(15, Math.round(targetFps / 2));
      }
    } else if (newTier === 'reduced-resolution') {
      // Keep reduced FPS from reduced-fps tier
      const baseFpsIdx = FPS_TIERS.indexOf(preset.maxFramerate);
      if (baseFpsIdx >= 0 && baseFpsIdx < FPS_TIERS.length - 1) {
        targetFps = FPS_TIERS[baseFpsIdx + 1];
      } else {
        targetFps = Math.max(15, Math.round(preset.maxFramerate / 2));
      }
      // Reduce resolution by one tier from the base preset's resolution
      const currentResIdx = RESOLUTION_TIERS.findIndex(
        (r) => r.width === preset.resolution.width && r.height === preset.resolution.height,
      );
      if (currentResIdx >= 0 && currentResIdx < RESOLUTION_TIERS.length - 1) {
        targetWidth = RESOLUTION_TIERS[currentResIdx + 1].width;
        targetHeight = RESOLUTION_TIERS[currentResIdx + 1].height;
      } else if (currentResIdx < 0) {
        // Base resolution not in tiers — step down to 1080p or 720p
        targetWidth = 1920;
        targetHeight = 1080;
      }
    }
    // newTier === 'full' → use base preset values (already set above)

    const constraints: MediaTrackConstraints = {
      width: { ideal: targetWidth },
      height: { ideal: targetHeight },
      frameRate: { max: targetFps },
    };

    console.log(
      LOG,
      `adaptive quality: ${oldTier} → ${newTier} (loss=${packetLossPercent}%) target=${targetWidth}x${targetHeight}@${targetFps}fps`,
    );

    mediaTrack.applyConstraints(constraints).catch((err: unknown) => {
      console.warn(
        LOG,
        'adaptive quality applyConstraints failed:',
        err instanceof Error ? err.message : String(err),
      );
    });
  }

  /**
   * Extract inbound-rtp video stats from a subscriber RTCStatsReport.
   * Computes per-interval deltas for cumulative counters and fires onVideoReceiveStats.
   * No-ops when there is no inbound video track (i.e. no remote screen share active).
   */
  private extractVideoReceiveStats(report: RTCStatsReport): void {
    let fps = 0;
    let frameWidth = 0;
    let frameHeight = 0;
    let framesDroppedCum = 0;
    let packetsReceived = 0;
    let packetsLost = 0;
    let jitterBufferDelayMs = 0;
    let freezeCountCum = 0;
    let totalFreezesDurationCum = 0; // seconds (float)
    let pliCountCum = 0;
    let nackCountCum = 0;
    let totalDecodeTimeSec = 0; // seconds (float)
    let framesDecoded = 0;
    let hasVideo = false;

    for (const entry of toStatsEntries(report)) {
      if (!isInboundRtpVideoEntry(entry)) continue;
      hasVideo = true;
      if (typeof entry.framesPerSecond === 'number') fps = entry.framesPerSecond;
      if (typeof entry.frameWidth === 'number') frameWidth = entry.frameWidth;
      if (typeof entry.frameHeight === 'number') frameHeight = entry.frameHeight;
      if (typeof entry.framesDropped === 'number') framesDroppedCum = entry.framesDropped;
      if (typeof entry.packetsReceived === 'number') packetsReceived = entry.packetsReceived;
      if (typeof entry.packetsLost === 'number') packetsLost = entry.packetsLost;
      // Both jitterBufferTargetDelay and jitterBufferDelay are cumulative totals (seconds)
      // across all emitted samples — divide by jitterBufferEmittedCount to get the average.
      // Prefer jitterBufferTargetDelay (target) over jitterBufferDelay (actual) when present.
      if (
        jitterBufferDelayMs === 0 &&
        typeof entry.jitterBufferTargetDelay === 'number' &&
        typeof entry.jitterBufferEmittedCount === 'number' &&
        entry.jitterBufferEmittedCount > 0
      ) {
        jitterBufferDelayMs = Math.round(
          (entry.jitterBufferTargetDelay / entry.jitterBufferEmittedCount) * 1000,
        );
      }
      if (
        jitterBufferDelayMs === 0 &&
        typeof entry.jitterBufferDelay === 'number' &&
        typeof entry.jitterBufferEmittedCount === 'number' &&
        entry.jitterBufferEmittedCount > 0
      ) {
        jitterBufferDelayMs = Math.round(
          (entry.jitterBufferDelay / entry.jitterBufferEmittedCount) * 1000,
        );
      }
      if (typeof entry.freezeCount === 'number') freezeCountCum = entry.freezeCount;
      if (typeof entry.totalFreezesDuration === 'number')
        totalFreezesDurationCum = entry.totalFreezesDuration;
      if (typeof entry.pliCount === 'number') pliCountCum = entry.pliCount;
      if (typeof entry.nackCount === 'number') nackCountCum = entry.nackCount;
      if (typeof entry.totalDecodeTime === 'number') totalDecodeTimeSec = entry.totalDecodeTime;
      if (typeof entry.framesDecoded === 'number') framesDecoded = entry.framesDecoded;
    }

    if (!hasVideo) {
      // No remote video track — nothing to report
      return;
    }

    const totalPackets = packetsReceived + packetsLost;
    const packetLossPercent =
      totalPackets > 0 ? Math.round((packetsLost / totalPackets) * 1000) / 10 : 0;

    const framesDropped = Math.max(0, framesDroppedCum - this.prevVideoRecvFramesDropped);
    const freezeCount = Math.max(0, freezeCountCum - this.prevVideoRecvFreezeCount);
    const freezeDurationMs = Math.round(
      Math.max(0, totalFreezesDurationCum - this.prevVideoRecvTotalFreezesDuration) * 1000,
    );
    const pliCount = Math.max(0, pliCountCum - this.prevVideoRecvPliCount);
    const nackCount = Math.max(0, nackCountCum - this.prevVideoRecvNackCount);

    this.prevVideoRecvFramesDropped = framesDroppedCum;
    this.prevVideoRecvFreezeCount = freezeCountCum;
    this.prevVideoRecvTotalFreezesDuration = totalFreezesDurationCum;
    this.prevVideoRecvPliCount = pliCountCum;
    this.prevVideoRecvNackCount = nackCountCum;

    const avgDecodeTimeMs =
      framesDecoded > 0 ? Math.round((totalDecodeTimeSec / framesDecoded) * 1000 * 10) / 10 : 0;

    const stats: VideoReceiveStats = {
      fps,
      frameWidth,
      frameHeight,
      framesDropped,
      packetLossPercent,
      jitterBufferDelayMs,
      freezeCount,
      freezeDurationMs,
      pliCount,
      nackCount,
      avgDecodeTimeMs,
    };

    this.callbacks.onVideoReceiveStats?.(stats);
  }

  /** Stop screen share sender stats polling. */
  private stopScreenShareStatsPolling(): void {
    if (this.screenShareStatsInterval !== null) {
      clearInterval(this.screenShareStatsInterval);
      this.screenShareStatsInterval = null;
      stopShootoutSampling();
    }
  }

  /* ─── Audio Level Coalescing ───────────────────────────────────── */

  private scheduleAudioLevelFlush(): void {
    if (this.rafId !== null) return; // already scheduled
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (this.disposed) return;
      if (this.pendingLevels.size > 0) {
        this.callbacks.onAudioLevels(new Map(this.pendingLevels));
        this.pendingLevels.clear();
      }
    });
  }

  /* ─── Local Mic Level Monitor ───────────────────────────────────── */

  /**
   * Monitor the local mic track's RMS level via a Web Audio AnalyserNode.
   * Fires onLocalAudioLevel every 50ms so the self participant's voice
   * indicator works on Windows/macOS (where LiveKitModule is the active path).
   * Without this, the self green circle only appears via server-side
   * ActiveSpeakersChanged which can be delayed or unreliable.
   */
  private startLocalMicMonitor(mediaStreamTrack: MediaStreamTrack): void {
    this.stopLocalMicMonitor();
    try {
      const ctx = this.ensureAudioContext();
      const stream = new MediaStream([mediaStreamTrack]);
      this.localMicSource = ctx.createMediaStreamSource(stream);
      this.localMicAnalyser = ctx.createAnalyser();
      this.localMicAnalyser.fftSize = 2048;
      // Connect source → analyser only (no output — we don't want to hear ourselves)
      this.localMicSource.connect(this.localMicAnalyser);

      const buf = new Float32Array(2048);
      this.localMicInterval = setInterval(() => {
        if (this.disposed || !this.localMicAnalyser) return;
        this.localMicAnalyser.getFloatTimeDomainData(buf);
        let sumSq = 0;
        const len = this.localMicAnalyser.fftSize;
        for (let i = 0; i < len; i++) {
          sumSq += buf[i] * buf[i];
        }
        const rms = Math.sqrt(sumSq / len);
        this.callbacks.onLocalAudioLevel(rms);
      }, 50);
      console.log(LOG, 'local mic monitor started');
    } catch (err) {
      console.warn(
        LOG,
        'failed to start local mic monitor:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private stopLocalMicMonitor(): void {
    if (this.localMicInterval !== null) {
      clearInterval(this.localMicInterval);
      this.localMicInterval = null;
    }
    if (this.localMicSource) {
      this.localMicSource.disconnect();
      this.localMicSource = null;
    }
    this.localMicAnalyser = null;
  }

  /* ─── AnalyserNode RMS Polling ────────────────────────────────── */

  /**
   * Poll AnalyserNodes every 50ms to compute real RMS levels for remote
   * participants. This provides audio level data independent of LiveKit's
   * ActiveSpeakersChanged event, which may not fire for participants
   * connected via the native Rust SDK path.
   */
  private startAnalyserPolling(): void {
    if (this.analyserInterval !== null) return; // already running
    const buf = new Float32Array(2048);
    this.analyserInterval = setInterval(() => {
      if (this.disposed || this.analyserMap.size === 0) return;
      const levels = new Map<string, { isSpeaking: boolean; rmsLevel: number }>();
      let hasNonZero = false;
      for (const [identity, analyser] of this.analyserMap) {
        analyser.getFloatTimeDomainData(buf);
        let sumSq = 0;
        const len = analyser.fftSize;
        for (let i = 0; i < len; i++) {
          sumSq += buf[i] * buf[i];
        }
        const rms = Math.sqrt(sumSq / len);
        if (rms > 0.001) hasNonZero = true;
        levels.set(identity, { isSpeaking: rms > 0.02, rmsLevel: rms });
      }
      // Only emit when there's actual audio signal to avoid flooding the
      // voice-room layer with zero-level updates — except for exactly one
      // trailing emission when signal drops to silence, so a stored
      // rmsLevel can decay to zero instead of freezing at its last nonzero
      // value forever (levels already contains every analyser identity each
      // tick, near-zero included, so no extra data is needed here).
      const emitTrailingSilence = this.analyserHadSignal && !hasNonZero;
      this.analyserHadSignal = hasNonZero;
      if ((hasNonZero || emitTrailingSilence) && levels.size > 0) {
        this.callbacks.onAudioLevels(levels);
      }
    }, 50);
  }

  /* ─── Native Mic Bridge (Windows + denoiseEnabled) ──────────── */

  /** Start the native mic bridge, publish the resulting track to LiveKit,
   *  and notify voice-room via onNativeMicBridgeState. */
  private async startNativeMicBridge(denoiseEnabled: boolean): Promise<void> {
    const bridge = new NativeMicBridge();
    this.nativeMicBridge = bridge;

    const savedInputDeviceId = await getAudioInputDevice().catch(() => undefined);
    const track = await bridge.start(denoiseEnabled, savedInputDeviceId || undefined);

    if (!this.room) throw new Error('room disconnected while starting native mic bridge');

    await this.room.localParticipant.publishTrack(track, {
      source: Track.Source.Microphone,
      name: 'native-mic',
      audioPreset: { maxBitrate: MIC_OPUS_BITRATE_BPS },
      audioBitrate: MIC_OPUS_BITRATE_BPS,
      // Explicit Opus bandwidth-saving features — both default to true in
      // livekit-client today, but pinning them here protects against silent
      // regressions if SDK defaults change. dtx skips packets during silence
      // (~5–15 kbps saved per silent participant); red adds packet-loss
      // resilience by piggy-backing previous frames inside Opus packets.
      dtx: true,
      red: true,
    } as TrackPublishOptionsWithAudioBitrate);

    this.callbacks.onNativeMicBridgeState?.(true);
    console.log(LOG, 'native mic bridge started and Microphone track published');
  }

  /* ─── Placeholder methods (implemented in later tasks) ─────── */

  /* ─── WASAPI Audio Bridge ─────────────────────────────────────── */

  /**
   * Open the camera via getUserMedia (with AbortController-backed timeout) and
   * publish it to the LiveKit room as a single-encoding VP8 Camera track.
   *
   * Resolves with the published `trackId` on success.
   * Rejects with a `CameraStartError` on any failure:
   *   - `permission_denied` — OS/browser denied camera access
   *   - `device_unavailable` — no video track returned by the browser
   *   - `device_in_use` — device locked by another app
   *   - `timeout` — getUserMedia or publishTrack did not resolve within the deadline
   *   - `publish_failed` — LiveKit publication failed or timed out
   *
   * On any failure the captured MediaStreamTrack (if any) is stopped and
   * `localCameraPublication` / `localCameraMediaTrack` are cleared.
   */
  async publishCamera(opts: {
    deviceId: string | null;
    quality: CameraQuality;
  }): Promise<{ trackId: string }> {
    if (!this.room) {
      throw { kind: 'publish_failed' } satisfies CameraStartError;
    }

    if (DEBUG_VIDEO_FEED)
      console.log(LOG, '[video-feed] publishCamera start', {
        deviceId: opts.deviceId,
        quality: opts.quality.tier,
      });
    let mediaTrack: MediaStreamTrack | null = null;
    try {
      // openCameraDevice uses AbortController so a slow camera that resolves
      // after the timeout doesn't leave an orphaned track with the LED on.
      mediaTrack = await openCameraDevice(opts.deviceId).catch((err) => {
        throw classifyCameraCaptureError(err);
      });
      if (DEBUG_VIDEO_FEED)
        console.log(LOG, '[video-feed] publishCamera getUserMedia ok', {
          trackId: mediaTrack.id,
          readyState: mediaTrack.readyState,
          label: mediaTrack.label,
        });

      // publishTrack timeout: if the SDK resolves after we've already rejected,
      // the then-handler below unpublishes the phantom publication best-effort.
      // Capture the track in a const so the late-resolve closure doesn't have
      // to reach back through a possibly-mutated outer variable.
      const capturedTrack = mediaTrack;
      const room = this.room;
      const publishPromise = room.localParticipant.publishTrack(
        capturedTrack,
        buildCameraPublishOptions(opts.quality),
      );
      const publication = await withTimeout(publishPromise, CAMERA_PUBLISH_TIMEOUT_MS, {
        kind: 'publish_failed',
      } satisfies CameraStartError).catch((err) => {
        // Best-effort cleanup of a phantom publication that may arrive after
        // the timeout sentinel already rejected.
        publishPromise
          .then((pub) => {
            room.localParticipant.unpublishTrack(pub.track ?? capturedTrack).catch(() => {});
          })
          .catch(() => {});
        throw err;
      });

      this.localCameraPublication = publication;
      this.localCameraMediaTrack = mediaTrack;
      const trackId = publication.trackSid;
      if (DEBUG_VIDEO_FEED)
        console.log(LOG, '[video-feed] publishCamera published', {
          trackId,
          trackSid: publication.trackSid,
        });
      return { trackId };
    } catch (error) {
      if (mediaTrack) {
        mediaTrack.stop();
      }
      this.localCameraPublication = null;
      this.localCameraMediaTrack = null;
      if (isCameraStartError(error)) {
        if (DEBUG_VIDEO_FEED)
          console.warn(LOG, '[video-feed] publishCamera CameraStartError', error);
        throw error;
      }
      if (mediaTrack) {
        console.warn(
          LOG,
          'publishCamera: publishTrack failed, classifying as publish_failed',
          error,
        );
        throw { kind: 'publish_failed' } satisfies CameraStartError;
      }
      console.warn(
        LOG,
        'publishCamera: getUserMedia failed, classifying camera capture error',
        error,
      );
      throw classifyCameraCaptureError(error);
    }
  }

  async unpublishCamera(): Promise<void> {
    const publication =
      this.localCameraPublication ??
      this.room?.localParticipant.getTrackPublication(Track.Source.Camera) ??
      null;
    const mediaTrack = this.localCameraMediaTrack ?? publication?.track?.mediaStreamTrack ?? null;
    // Prefer the LiveKit LocalTrack wrapper so the SDK can cleanly remove its own publication.
    const localTrack = publication?.track ?? null;

    if (DEBUG_VIDEO_FEED)
      console.log(LOG, '[video-feed] unpublishCamera start', {
        hasPub: !!publication,
        hasLocalTrack: !!localTrack,
        hasMediaTrack: !!mediaTrack,
      });
    this.localCameraPublication = null;
    this.localCameraMediaTrack = null;

    try {
      const trackToUnpublish = localTrack ?? mediaTrack;
      if (this.room && trackToUnpublish) {
        await this.room.localParticipant.unpublishTrack(trackToUnpublish);
        if (DEBUG_VIDEO_FEED) console.log(LOG, '[video-feed] unpublishCamera unpublishTrack done');
      }
    } finally {
      mediaTrack?.stop();
    }
  }

  getLocalCameraTrack(): MediaStreamTrack | null {
    return (
      this.localCameraMediaTrack ?? this.localCameraPublication?.track?.mediaStreamTrack ?? null
    );
  }

  /**
   * Subscribe only to remote cameras whose participant id is in `visibleParticipantIds`;
   * unsubscribe the rest. Used to avoid pulling video bytes for cameras that voice-room
   * is currently filtering out of the tile grid (e.g. participants in another sub-room).
   *
   * Pairs with the TrackSubscribed handler that force-enables every camera publication
   * to defeat adaptiveStream — without this, hidden cameras would otherwise stay
   * subscribed and continuously stream wasted bandwidth.
   */
  applyRemoteCameraVisibility(visibleParticipantIds: ReadonlySet<string>): void {
    if (!this.room) return;
    for (const participant of this.room.remoteParticipants.values()) {
      const publication = participant.getTrackPublication(Track.Source.Camera);
      if (!publication) continue;
      const shouldSubscribe = visibleParticipantIds.has(participant.identity);
      if (publication.isSubscribed !== shouldSubscribe) {
        publication.setSubscribed(shouldSubscribe);
        if (DEBUG_VIDEO_FEED) {
          console.log(
            LOG,
            '[video-feed] applyRemoteCameraVisibility',
            participant.identity,
            'trackSid:',
            publication.trackSid,
            'subscribed:',
            shouldSubscribe,
          );
        }
      }
    }
  }

  /**
   * Update the encoding parameters of the currently-published camera track.
   *
   * Applies constraints to the capture-side MediaStreamTrack (resolution/fps)
   * and updates the RTCRtpSender encoding (bitrate cap). Does NOT call
   * `setPublishingLayers` — that is a simulcast pause/resume API and is a
   * silent no-op for single-encoding VP8 publications.
   *
   * On `OverconstrainedError` (camera hardware can't satisfy the resolution
   * constraint) the resolution constraint is dropped and only the fps/bitrate
   * are applied, so quality still degrades gracefully on cheap webcams.
   */
  async setCameraQuality(quality: CameraQuality): Promise<void> {
    const publication =
      this.localCameraPublication ??
      this.room?.localParticipant.getTrackPublication(Track.Source.Camera) ??
      null;
    const localTrack = publication?.track ?? null;
    const mediaTrack = this.localCameraMediaTrack ?? localTrack?.mediaStreamTrack ?? null;

    if (!publication || !mediaTrack) {
      return;
    }

    try {
      await mediaTrack.applyConstraints(buildCameraTrackConstraints(quality));
    } catch (err) {
      // OverconstrainedError means the camera can't satisfy the resolution
      // constraint (common on cheap USB webcams). Retry with fps-only so the
      // bitrate cap still applies and we don't loop-retry pointlessly.
      const name = err instanceof Error ? err.name : '';
      if (name === 'OverconstrainedError') {
        console.warn(
          LOG,
          '[video-feed] setCameraQuality: OverconstrainedError on resolution constraint, retrying fps-only',
          quality.tier,
        );
        await mediaTrack.applyConstraints({ frameRate: quality.maxFps });
      } else {
        throw err;
      }
    }

    const sender = (localTrack as { sender?: RTCRtpSender | null } | null)?.sender ?? null;
    if (sender) {
      const nextParameters =
        typeof sender.getParameters === 'function'
          ? sender.getParameters()
          : ({} as RTCRtpSendParameters);
      nextParameters.encodings = buildCameraSenderParameters(quality).encodings;
      await sender.setParameters(nextParameters);
    }
  }

  /**
   * Replace the underlying capture device without unpublishing — used when the
   * user changes `Selected_Camera_Source` while published (Requirement 6.6).
   *
   * Opens the new device via `openCameraDevice` (AbortController-backed timeout),
   * calls `LocalTrackPublication.replaceTrack` so the LiveKit publication keeps
   * the same track id and source, then stops the old MediaStreamTrack only after
   * the replace resolves (no flicker for remote viewers).
   *
   * On any failure the old track and publication are kept intact.
   */
  async replaceCameraDevice(deviceId: string | null): Promise<{ trackId: string }> {
    const publication =
      this.localCameraPublication ??
      this.room?.localParticipant.getTrackPublication(Track.Source.Camera) ??
      null;
    const localTrack = publication?.track ?? null;
    const currentMediaTrack = this.localCameraMediaTrack ?? localTrack?.mediaStreamTrack ?? null;

    if (!publication || !localTrack || !currentMediaTrack) {
      throw { kind: 'publish_failed' } satisfies CameraStartError;
    }

    let newMediaTrack: MediaStreamTrack | null = null;
    try {
      // openCameraDevice uses AbortController so a slow camera that resolves
      // after the timeout doesn't leave an orphaned track with the LED on.
      newMediaTrack = await openCameraDevice(deviceId).catch((err) => {
        throw classifyCameraCaptureError(err);
      });

      const replaceableTrack = localTrack as LocalVideoTrack & {
        replaceTrack?: (
          track: MediaStreamTrack,
          options?: { userProvidedTrack?: boolean },
        ) => Promise<void>;
      };
      if (typeof replaceableTrack.replaceTrack !== 'function') {
        throw { kind: 'publish_failed' } satisfies CameraStartError;
      }

      await replaceableTrack.replaceTrack(newMediaTrack, {
        userProvidedTrack: true,
      });

      currentMediaTrack.stop();
      this.localCameraPublication = publication;
      this.localCameraMediaTrack = newMediaTrack;
      const trackId = publication.trackSid;
      if (DEBUG_VIDEO_FEED)
        console.log(LOG, '[video-feed] replaceCameraDevice success', {
          oldId: currentMediaTrack.id,
          newId: newMediaTrack.id,
          trackId,
          deviceId,
        });
      return { trackId };
    } catch (error) {
      if (newMediaTrack) {
        newMediaTrack.stop();
      }
      if (isCameraStartError(error)) {
        throw error;
      }
      if (newMediaTrack) {
        throw { kind: 'publish_failed' } satisfies CameraStartError;
      }
      throw classifyCameraCaptureError(error);
    }
  }

  /**
   * Start the WASAPI audio bridge: load an AudioWorklet, create a
   * MediaStreamTrack from its output, and publish it via LiveKit as
   * ScreenShareAudio. Called from voice-room.ts after `audio_share_start`
   * succeeds on the Rust side.
   */
  async startWasapiAudioBridge(loopbackExclusionAvailable = false): Promise<void> {
    if (!this.room) throw new Error('room not connected');
    this.wasapiFrameCount = 0; // reset diagnostic counter
    // Tear down any existing bridge before starting a new one (e.g. share switch).
    if (this.wasapiWorkletNode || this.wasapiAudioPublication) {
      if (DEBUG_WASAPI)
        console.log(LOG, '[wasapi] existing bridge active — stopping before restart');
      await this.stopWasapiAudioBridge();
    }
    if (DEBUG_WASAPI)
      console.log(LOG, '[wasapi] startWasapiAudioBridge — room ok, getting audio context');
    if (!this.wasapiAudioCtx || this.wasapiAudioCtx.state === 'closed') {
      this.wasapiAudioCtx = new AudioContext({ sampleRate: 48_000 });
    }
    const ctx = this.wasapiAudioCtx;
    if (DEBUG_WASAPI)
      console.log(LOG, '[wasapi] AudioContext state:', ctx.state, 'sampleRate:', ctx.sampleRate);

    // Resume the AudioContext if suspended — WebKit (macOS) creates contexts
    // in suspended state and is stricter than WebView2 (Windows) about
    // auto-resuming. Without an explicit resume the worklet's process()
    // method never runs and the published track is silent.
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
        if (DEBUG_WASAPI) console.log(LOG, '[wasapi] AudioContext resumed, state now:', ctx.state);
        if (DEBUG_MAC_SHARE_AUDIO)
          console.log(
            LOG,
            '[mac-share-audio] AudioContext was suspended — resumed, state now: %s',
            ctx.state,
          );
      } catch (e) {
        console.warn(LOG, '[wasapi] AudioContext resume failed (will try anyway):', e);
      }
    }
    if (DEBUG_MAC_SHARE_AUDIO)
      console.log(
        LOG,
        '[mac-share-audio] AudioContext state before worklet load: %s sampleRate: %d',
        ctx.state,
        ctx.sampleRate,
      );

    // Load the worklet processor (Vite resolves the URL at build time).
    const workletUrl = new URL('./wasapi-audio-worklet.js', import.meta.url).href;
    if (DEBUG_WASAPI) console.log(LOG, '[wasapi] loading AudioWorklet module from:', workletUrl);
    try {
      await ctx.audioWorklet.addModule(workletUrl);
      if (DEBUG_WASAPI) console.log(LOG, '[wasapi] AudioWorklet module loaded');
    } catch (e) {
      if (DEBUG_WASAPI) console.error(LOG, '[wasapi] AudioWorklet addModule FAILED:', e);
      throw e;
    }

    // Create worklet node (mono output, 48 kHz — matches Rust capture format).
    if (DEBUG_WASAPI) console.log(LOG, '[wasapi] creating AudioWorkletNode wasapi-audio-processor');
    this.wasapiWorkletNode = new AudioWorkletNode(ctx, 'wasapi-audio-processor', {
      outputChannelCount: [1],
    });
    this.wasapiWorkletNode.port.onmessage = (
      event: MessageEvent<{ type: string; payload: unknown }>,
    ) => {
      if (DEBUG_WASAPI && event.data.type === 'stats') {
        console.log(LOG, '[wasapi] worklet stats:', event.data.payload);
      }
    };
    if (DEBUG_WASAPI) console.log(LOG, '[wasapi] AudioWorkletNode created');

    // Route worklet output to a MediaStream so we can publish it as a track.
    if (DEBUG_WASAPI) console.log(LOG, '[wasapi] creating MediaStreamAudioDestinationNode');
    this.wasapiDestNode = ctx.createMediaStreamDestination();
    this.wasapiWorkletNode.connect(this.wasapiDestNode);

    const audioTrack = this.wasapiDestNode.stream.getAudioTracks()[0];
    if (DEBUG_WASAPI)
      console.log(
        LOG,
        '[wasapi] audio tracks on dest stream:',
        this.wasapiDestNode.stream.getAudioTracks().length,
        'track:',
        audioTrack,
      );
    // Without noUncheckedIndexedAccess, TS types getAudioTracks()[0] as always
    // defined even though an empty track array is a real worklet-destination
    // edge case.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!audioTrack) throw new Error('no audio track from WASAPI worklet destination');

    // Snapshot transceivers before publish so we can identify the new one by set-difference.
    // We cannot use sender.track identity after publish — LiveKit may wrap/clone the track,
    // and AudioContext.close() at stop time would null sender.track anyway.
    const pcBeforePublish = this.getPublisherPeerConnection();
    const transceiversBeforePublish = new Set(pcBeforePublish?.getTransceivers() ?? []);

    // Publish as ScreenShareAudio via LiveKit.
    if (DEBUG_WASAPI) console.log(LOG, '[wasapi] publishing ScreenShareAudio track via LiveKit');
    this.wasapiAudioPublication = await this.room.localParticipant.publishTrack(audioTrack, {
      source: Track.Source.ScreenShareAudio,
      audioPreset: { maxBitrate: SYS_AUDIO_OPUS_BITRATE_BPS },
      audioBitrate: SYS_AUDIO_OPUS_BITRATE_BPS,
      // Keep the synthetic share-audio track grouped under a stable logical
      // stream so remote subscribers can map it back to the publisher instead
      // of treating the browser-generated MediaStream UUID as a participant sid.
      stream: Track.Source.ScreenShare,
      // System-audio share is typically continuous (music, video, app sound)
      // so DTX rarely fires, but explicit defaults document intent and match
      // the mic publish path. red is kept on for packet-loss resilience.
      dtx: true,
      red: true,
    } as TrackPublishOptionsWithAudioBitrate);
    // Find the transceiver that was added by publishTrack via set-difference.
    // This survives AudioContext.close() (which nulls sender.track) and is unaffected
    // by any LiveKit-internal track cloning that would break a sender.track identity check.
    const pcAfterPublish = this.getPublisherPeerConnection();
    const transceiversAfterPublish = pcAfterPublish?.getTransceivers() ?? [];
    this.wasapiAudioTransceiver =
      transceiversAfterPublish.find((t) => !transceiversBeforePublish.has(t)) ?? null;
    if (DEBUG_WASAPI)
      console.log(
        LOG,
        '[wasapi] ScreenShareAudio published, publication:',
        this.wasapiAudioPublication,
      );
    if (DEBUG_MAC_SHARE_AUDIO) {
      const pub = this.wasapiAudioPublication;
      // pub itself is never undefined here — unconditionally assigned from the
      // publishTrack() await a few synchronous lines above with no intervening
      // await — but trackSid/source/isMuted below are genuinely absent on the
      // partial mock this file's own WASAPI tests use for the publish result
      // (see livekit-media.test.ts's addPublishTrack() helper), despite the SDK
      // declaring them non-optional.
      const mst = pub.track?.mediaStreamTrack;
      console.log(
        LOG,
        '[mac-share-audio] ScreenShareAudio published — trackSid=%s source=%s muted=%s readyState=%s enabled=%s ctxState=%s',
        /* eslint-disable @typescript-eslint/no-unnecessary-condition */
        pub?.trackSid ?? 'null',
        pub?.source ?? 'null',
        pub?.isMuted ?? 'null',
        /* eslint-enable @typescript-eslint/no-unnecessary-condition */
        mst?.readyState ?? 'null',
        mst?.enabled ?? 'null',
        // wasapiAudioCtx is nulled by stopWasapiAudioBridge()/disconnectOrdered()
        // on a separate call path that can race this function's awaits above.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        this.wasapiAudioCtx?.state ?? 'null',
      );
    }
    console.log(LOG, 'WASAPI audio bridge started — publishing ScreenShareAudio');

    // ── Mute local LiveKit playback to prevent echo ────────────────────────
    // On Windows, WASAPI loopback captures all process audio including
    // WKWebView playback, so masterGain is muted during sharing to break
    // the echo loop.
    //
    // On macOS, both capture paths report loopbackExclusionAvailable=true:
    //   - SCK (12.3–14.1): setExcludesCurrentProcessAudio handles WebKit helpers
    //   - Tap (14.2+): CATapDescription excludes Wavis PIDs directly
    // No muting needed — doing so prevents the sharer from hearing peers.
    // Three-tier macOS behavior: tap and virtual-device paths isolate room audio,
    // while bare SCK falls back to the SharePicker echo warning instead of muting.
    const shouldMuteForEchoPrevention = !loopbackExclusionAvailable && !isMac();
    if (!loopbackExclusionAvailable && isMac() && DEBUG_SHARE_AUDIO) {
      console.log(
        LOG,
        '[share-audio] macOS bare-SCK fallback active - keeping masterGain live and relying on echo warning UX',
      );
    }
    if (shouldMuteForEchoPrevention && this.masterGain && this.audioContext) {
      if (this.preShareGain === null) {
        // guard: don't overwrite if already muted
        this.preShareGain = this.masterGain.gain.value;
      }
      this.masterGain.gain.setValueAtTime(0, this.audioContext.currentTime);
      console.log(
        LOG,
        '[share-audio] local playback muted for echo prevention (preShareGain=%f)',
        this.preShareGain,
      );
      if (DEBUG_SHARE_AUDIO)
        console.log(LOG, '[share-audio] masterGain was %f → 0', this.preShareGain);
    } else if (loopbackExclusionAvailable) {
      if (DEBUG_SHARE_AUDIO)
        console.log(LOG, '[share-audio] echo prevention skipped — loopbackExclusionAvailable=true');
    } else {
      if (DEBUG_SHARE_AUDIO)
        console.log(LOG, '[share-audio] masterGain not available yet — echo prevention skipped');
    }

    // Register Tauri event listeners to feed PCM frames from the Rust capture
    // thread into the AudioWorklet. Stored on the instance for cleanup.
    this.wasapiFrameUnlisten = await listen<string>('wasapi_audio_frame', (event) => {
      this.onWasapiAudioFrame(event.payload);
    });
    this.wasapiStoppedUnlisten = await listen('wasapi_audio_stopped', () => {
      void (async () => {
        console.warn(
          LOG,
          '[wasapi] wasapi_audio_stopped event received — tearing down bridge (framesReceived=%d)',
          this.wasapiFrameCount,
        );
        await this.stopWasapiAudioBridge();
      })();
    });
    console.log(LOG, '[wasapi] Tauri event listeners registered');

    // Watchdog: warn if no frames arrive 5s after bridge start.
    // This fires unconditionally so we can see it without debug flags.
    const frameCountAtStart = this.wasapiFrameCount;
    setTimeout(() => {
      if (this.wasapiWorkletNode && this.wasapiFrameCount === frameCountAtStart) {
        console.warn(
          LOG,
          '[wasapi] WATCHDOG: 0 audio frames received 5s after bridge start — Rust SCK may not be emitting events',
        );
      } else if (this.wasapiWorkletNode) {
        console.log(
          LOG,
          `[wasapi] WATCHDOG: ${this.wasapiFrameCount} frames received in first 5s ✓`,
        );
      }
    }, 5000);
  }

  /**
   * Feed a base64-encoded i16 LE PCM frame into the AudioWorklet.
   * Called for every "wasapi_audio_frame" Tauri event (~50 Hz, 960 samples each).
   */
  onWasapiAudioFrame(b64Data: string): void {
    if (!this.wasapiWorkletNode) return;

    // Decode base64 → Uint8Array → Int16Array → Float32Array.
    const raw = atob(b64Data);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const i16 = new Int16Array(bytes.buffer);
    const f32 = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;

    // Diagnostic: log first frame and every 500th frame (~10s at 50Hz) if debug enabled
    this.wasapiFrameCount++;
    if (DEBUG_WASAPI && (this.wasapiFrameCount === 1 || this.wasapiFrameCount % 500 === 0)) {
      const peak = f32.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
      console.log(
        LOG,
        `[wasapi] frame #${this.wasapiFrameCount} — samples: ${f32.length}, peak: ${peak.toFixed(4)}`,
      );
    }
    if (
      DEBUG_MAC_SHARE_AUDIO &&
      (this.wasapiFrameCount <= 3 || this.wasapiFrameCount % 250 === 0)
    ) {
      const peak = f32.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
      const rms = Math.sqrt(f32.reduce((sum, s) => sum + s * s, 0) / f32.length);
      console.log(
        LOG,
        `[mac-share-audio] worklet frame #${this.wasapiFrameCount} — samples: ${f32.length}, peak: ${peak.toFixed(4)}, rms: ${rms.toFixed(4)}, ctx: ${this.wasapiAudioCtx?.state ?? 'null'}`,
      );
    }

    // Post to the worklet's ring buffer.
    this.wasapiWorkletNode.port.postMessage(f32);
  }

  /**
   * Stop the WASAPI audio bridge: unpublish the track, disconnect nodes,
   * and send a poison pill to the worklet to stop processing.
   */
  async stopWasapiAudioBridge(): Promise<void> {
    // Grab the stored transceiver reference immediately, before any teardown.
    // AudioContext.close() nulls sender.track synchronously, so a stop-time
    // transceiver search is unreliable — we capture it at publish time instead.
    const audioTransceiverToStop = this.wasapiAudioTransceiver;
    this.wasapiAudioTransceiver = null;

    if (DEBUG_MAC_SHARE_AUDIO) {
      const hasWorklet = !!this.wasapiWorkletNode;
      const hasPub = !!this.wasapiAudioPublication;
      console.log(
        LOG,
        '[mac-share-audio] stopWasapiAudioBridge called — hasWorklet=%s hasPub=%s framesReceived=%d',
        hasWorklet,
        hasPub,
        this.wasapiFrameCount,
      );
      if (hasWorklet || hasPub) console.trace('[mac-share-audio] stopWasapiAudioBridge call stack');
    }
    // Unregister Tauri event listeners first to stop feeding frames.
    if (this.wasapiFrameUnlisten) {
      this.wasapiFrameUnlisten();
      this.wasapiFrameUnlisten = null;
    }
    if (this.wasapiStoppedUnlisten) {
      this.wasapiStoppedUnlisten();
      this.wasapiStoppedUnlisten = null;
    }
    const wasapiAudioCtx = this.wasapiAudioCtx;
    this.wasapiAudioCtx = null;
    const closeAudioCtxPromise = wasapiAudioCtx
      ? wasapiAudioCtx.close().catch(() => {})
      : Promise.resolve();
    if (this.room) {
      // Find and unpublish any screen_share_audio track — works even if the
      // stored publication object has a stale/null .track reference.
      const screenAudioPub = [...this.room.localParticipant.trackPublications.values()].find(
        (p) => p.source === Track.Source.ScreenShareAudio,
      );
      if (screenAudioPub?.track) {
        try {
          await this.room.localParticipant.unpublishTrack(screenAudioPub.track);
        } catch {
          /* best-effort */
        }
      }
    }
    // Stop the audio transceiver to free its MID from Chrome's global RTP
    // extension ID namespace. Without this, accumulated active audio transceivers
    // cause ERROR_CONTENT collisions when subsequent video shares try to reuse IDs.
    if (audioTransceiverToStop) {
      try {
        audioTransceiverToStop.stop();
      } catch {
        /* best-effort */
      }
    }
    this.wasapiAudioPublication = null;
    if (this.wasapiWorkletNode) {
      this.wasapiWorkletNode.port.postMessage(null); // poison pill
      this.wasapiWorkletNode.disconnect();
      this.wasapiWorkletNode = null;
    }
    if (this.wasapiDestNode) {
      this.wasapiDestNode.disconnect();
      this.wasapiDestNode = null;
    }
    await closeAudioCtxPromise;

    // ── Restore local LiveKit playback ─────────────────────────────────────
    if (this.preShareGain !== null) {
      if (this.masterGain && this.audioContext) {
        this.masterGain.gain.setValueAtTime(this.preShareGain, this.audioContext.currentTime);
        console.log(LOG, '[share-audio] local playback restored (gain=%f)', this.preShareGain);
        if (DEBUG_SHARE_AUDIO)
          console.log(LOG, '[share-audio] masterGain restored to %f', this.preShareGain);
      } else {
        // masterGain was torn down before stop (e.g. room disconnect) — just clear state.
        if (DEBUG_SHARE_AUDIO)
          console.log(
            LOG,
            '[share-audio] masterGain gone on stop — clearing preShareGain without restore',
          );
      }
      this.preShareGain = null; // always clear, regardless of whether restore succeeded
    }

    console.log(LOG, 'WASAPI audio bridge stopped');
  }

  /**
   * Start native process-exclusion audio capture for screen share
   * (Windows/macOS). Invokes the Rust `audio_share_start` command and starts
   * the JS AudioWorklet bridge.
   */
  private async startWasapiScreenShareAudio(): Promise<void> {
    if (DEBUG_WASAPI)
      console.log(
        LOG,
        '[wasapi] startWasapiScreenShareAudio — invoking audio_share_start sourceId=system',
      );
    // Stop any existing native capture session before starting a new one
    // (handles share switching without the Rust-side "already in progress" guard firing).
    await this.stopWasapiScreenShareAudio().catch(() => {});
    try {
      const result = await invoke<AudioShareStartResult>('audio_share_start', {
        sourceId: 'system',
      });
      emitAudioCaptureSelectionTelemetry(result);
      // Always log loopback_exclusion_available — it determines whether echo prevention is needed.
      console.log(
        LOG,
        '[share-audio] audio_share_start → loopback_exclusion_available=%s',
        result.loopback_exclusion_available,
      );
      if (result.real_output_device_id) {
        console.log(
          LOG,
          '[share-audio] audio_share_start -> real_output_device_id=%s name=%s',
          result.real_output_device_id,
          result.real_output_device_name ?? '(none)',
        );
        await this.pinShareAudioOutputToRealDevice(
          result.real_output_device_id,
          result.real_output_device_name,
        );
      }
      if (DEBUG_SHARE_AUDIO && !result.loopback_exclusion_available && isMac()) {
        console.warn(
          LOG,
          '[share-audio] loopback isolation unavailable on macOS bare-SCK fallback â€” SharePicker echo warning stays active and local playback remains live',
        );
      }
      if (DEBUG_SHARE_AUDIO && !result.loopback_exclusion_available && !isMac()) {
        console.warn(
          LOG,
          '[share-audio] loopback exclusion NOT available (macOS <14.2 or Windows) — ' +
            'masterGain will be zeroed during share to prevent echo',
        );
      }
      await this.startWasapiAudioBridge(result.loopback_exclusion_available);
      console.log(LOG, 'native screen share audio started');
    } catch (err) {
      await this.stopWasapiScreenShareAudio().catch(() => {});
      console.warn(
        LOG,
        '[wasapi] startWasapiScreenShareAudio FAILED:',
        err instanceof Error ? err.message : String(err),
        err,
      );
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  /**
   * Start Linux screen-share audio through the Rust PulseAudio pipeline.
   *
   * Unlike Windows/macOS, Linux publishes the ScreenShareAudio track from the
   * Rust LiveKit connection, so the JS AudioWorklet bridge is not involved.
   */
  private async startLinuxScreenShareAudio(): Promise<void> {
    try {
      const sourceId = await invoke<string>('get_default_audio_monitor_fast');
      const result = await invoke<AudioShareStartResult>('audio_share_start', { sourceId });
      emitAudioCaptureSelectionTelemetry(result);
      console.log(LOG, 'linux screen share audio started');
    } catch (err) {
      await this.stopLinuxScreenShareAudio().catch(() => {});
      console.warn(
        LOG,
        '[linux-share-audio] start failed:',
        err instanceof Error ? err.message : String(err),
        err,
      );
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  /** Stop Linux screen-share audio capture. Idempotent on the Rust side. */
  private async stopLinuxScreenShareAudio(): Promise<void> {
    try {
      await invoke('audio_share_stop');
      if (DEBUG_SHARE_AUDIO) console.log(LOG, '[linux-share-audio] audio_share_stop invoked');
    } catch (e) {
      if (DEBUG_SHARE_AUDIO)
        console.warn(LOG, '[linux-share-audio] audio_share_stop failed (best-effort):', e);
    }
  }

  /**
   * Stop native share-audio capture for screen share (Windows/macOS).
   * Stops the AudioWorklet bridge and invokes the Rust `audio_share_stop`
   * command.
   */
  private async stopWasapiScreenShareAudio(): Promise<void> {
    if (DEBUG_WASAPI) console.log(LOG, '[wasapi] stopWasapiScreenShareAudio');
    await this.stopWasapiAudioBridge();
    try {
      await invoke('audio_share_stop');
      if (DEBUG_WASAPI) console.log(LOG, '[wasapi] audio_share_stop invoked');
    } catch (e) {
      if (DEBUG_WASAPI) console.warn(LOG, '[wasapi] audio_share_stop failed (best-effort):', e);
    } finally {
      await this.restoreAudioOutputDeviceAfterShare().catch((err) => {
        console.warn(
          LOG,
          '[share-audio] failed to restore room audio output after share stop:',
          err instanceof Error ? err.message : String(err),
        );
      });
    }
  }

  private attachAudioTrack(participant: RemoteParticipant, track: RemoteTrack): void {
    const identity = participant.identity;

    // Reuse or create audio element
    let audioEl = this.audioElementMap.get(identity);
    if (audioEl) {
      audioEl.pause();
      audioEl.srcObject = null;
    } else {
      audioEl = document.createElement('audio');
      audioEl.autoplay = true;
      audioEl.muted = true; // playback via Web Audio graph only — muted prevents double-output
      document.body.appendChild(audioEl);
      this.audioElementMap.set(identity, audioEl);
    }

    // Set the track's MediaStream on the element
    const stream = new MediaStream([track.mediaStreamTrack]);
    audioEl.srcObject = stream;

    // Web Audio routing: source → analyser → participantGain → masterGain → destination
    const ctx = this.ensureAudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    const gain = ctx.createGain();
    const desiredVol = this.desiredParticipantVolumes.get(identity) ?? 0;
    gain.gain.setValueAtTime(perceptualGain(desiredVol), ctx.currentTime);
    source.connect(analyser);
    gain.connect(this.masterGain!);
    this.participantSources.set(identity, source);
    this.participantGains.set(identity, gain);
    this.analyserMap.set(identity, analyser);
    this.updateParticipantFilterGraph(identity);

    // Start the shared analyser polling interval if not already running
    this.startAnalyserPolling();
  }

  private attachRemoteScreenShareTrack(
    participant: RemoteParticipant,
    publication: RemoteTrackPublication,
    track: RemoteTrack,
    reason: 'track_subscribed' | 'participant_connected_recovery' | 'signaling_recovery',
  ): void {
    // Keep the main-room subscription but tell the SFU to forward no video.
    // Nothing in this window renders share video: pop-out and Watch All
    // windows each hold their own direct LiveKit subscription
    // (screen-share/viewer-connection.ts). The subscription stays only so the
    // MediaStream entry keeps driving the "share is live" state, the
    // stale-track recovery and the share-audio re-attach triggers — all of
    // which read track readyState/identity, never frames. A disabled track
    // stays readyState 'live'. Forwarding it enabled at HIGH used to send
    // every participant every share at full bitrate into a hidden 1x1 element,
    // which was most of the SFU's egress bill.
    // setSubscribed is declared non-optional in the livekit-client SDK, but this
    // file's own test mocks construct partial publication objects that don't
    // always implement it (confirmed against livekit-media.test.ts) — keep the
    // guard.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    publication.setSubscribed?.(true);
    publication.setEnabled(false);

    const nextTrackSid = track.sid ?? publication.trackSid;
    const existing = this.screenShareElements.get(participant.identity);
    if (existing?.trackSid === nextTrackSid) {
      return;
    }

    if (existing) {
      existing.trackEndedCleanup?.();
    }

    const stream = new MediaStream([track.mediaStreamTrack]);

    this.screenShareElements.set(participant.identity, {
      stream,
      startedAtMs: existing?.startedAtMs ?? Date.now(),
      trackSid: nextTrackSid,
      trackEndedCleanup: this.monitorScreenShareTrack(participant, publication, track),
    });
    if (DEBUG_CAPTURE) {
      console.log(
        LOG,
        `screen share subscribed for ${participant.identity} — trackSid: ${track.sid}, readyState: ${track.mediaStreamTrack.readyState} [${reason}]`,
      );
    }
    this.callbacks.onScreenShareSubscribed(participant.identity, stream);

    // If the track is already muted at subscription time (SFU paused it before
    // we joined), TrackStreamStateChanged never fires a Paused→Active transition.
    // Listen for the native unmute event as a direct fallback: if the SFU ever
    // resumes sending, emit a fresh stream so reference-equality consumers
    // (share-audio re-attach) see the change. With forwarding disabled above
    // this normally never fires.
    if (track.mediaStreamTrack.muted) {
      const mst = track.mediaStreamTrack;
      const onUnmute = () => {
        mst.removeEventListener('unmute', onUnmute);
        const currentEntry = this.screenShareElements.get(participant.identity);
        if (!currentEntry || !currentEntry.stream.getTracks().some((t) => t === mst)) return;
        const freshStream = new MediaStream(currentEntry.stream.getTracks());
        this.screenShareElements.set(participant.identity, {
          ...currentEntry,
          stream: freshStream,
        });
        console.log(
          LOG,
          `screen share track unmuted for ${participant.identity} — emitting fresh stream ${freshStream.id}`,
        );
        this.callbacks.onScreenShareSubscribed(participant.identity, freshStream);
      };
      mst.addEventListener('unmute', onUnmute);
    }

    this.syncScreenShareAudioPolicy(participant.identity);
  }

  /**
   * Linux/WebKit can occasionally surface a share-audio subscription through
   * the generic audio path. If we already attached the participant's primary
   * voice audio and they also have an active screen share, treat that extra
   * audio track as deferred screen-share audio.
   */
  private isDeferredScreenShareAudioTrack(
    participant: RemoteParticipant,
    publication: RemoteTrackPublication,
    track: RemoteTrack,
  ): boolean {
    if (track.kind !== Track.Kind.Audio) return false;
    if (publication.source === Track.Source.ScreenShareAudio) return true;

    const screenShareAudioKey = `${participant.identity}:screen-share`;
    if (
      this.screenShareAudioTracks.has(participant.identity) ||
      this.audioElementMap.has(screenShareAudioKey)
    ) {
      return false;
    }

    if (!this.audioElementMap.has(participant.identity)) return false;

    const trackPublications = participant.trackPublications;
    // Participant.trackPublications is declared as a plain, always-present Map in
    // the livekit-client SDK, but this function (isDeferredScreenShareAudioTrack)
    // exists specifically to handle Linux/WebKit platform quirks — guarding
    // against a non-standard participant object here matches the defensive
    // posture the rest of this function already takes.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!trackPublications || typeof trackPublications.values !== 'function') {
      return false;
    }

    for (const pub of trackPublications.values()) {
      if (pub.source === Track.Source.ScreenShare) {
        return true;
      }
    }

    return false;
  }

  /**
   * Apply suppressLocalAudioPlayback on a MediaStreamTrack post-capture.
   *
   * The LiveKit SDK's screenCaptureToDisplayMediaStreamOptions() strips
   * suppressLocalAudioPlayback before passing options to getDisplayMedia(),
   * so the constraint never reaches the browser. We apply it directly on
   * the track after capture to prevent the sharer from hearing their own
   * captured audio through local speakers.
   *
   * Supported in Chromium 109+ / WebView2. Silently ignored elsewhere.
   */
  private suppressLocalAudioOnTrack(track: MediaStreamTrack | undefined): void {
    if (!track) return;
    try {
      const suppressible = track as MediaStreamTrack & { suppressLocalAudioPlayback?: boolean };
      if (
        'suppressLocalAudioPlayback' in track &&
        typeof suppressible.suppressLocalAudioPlayback !== 'undefined'
      ) {
        suppressible.suppressLocalAudioPlayback = true;
        console.log(LOG, 'suppressLocalAudioPlayback applied on screen share audio track');
      } else {
        // Fallback: try applyConstraints (older Chromium path)
        track
          .applyConstraints({ suppressLocalAudioPlayback: true } as MediaTrackConstraints)
          .then(() => console.log(LOG, 'suppressLocalAudioPlayback applied via applyConstraints'))
          .catch(() =>
            console.log(LOG, 'suppressLocalAudioPlayback not supported by this webview'),
          );
      }
    } catch {
      console.log(LOG, 'suppressLocalAudioPlayback not supported by this webview');
    }
  }

  /**
   * Find and suppress local playback on all local screen share audio tracks.
   * Called after setScreenShareEnabled(true) to work around the LiveKit SDK
   * stripping suppressLocalAudioPlayback from getDisplayMedia() options.
   */
  private suppressLocalScreenShareAudio(): void {
    if (!this.room) return;
    for (const pub of this.room.localParticipant.trackPublications.values()) {
      if (pub.source === Track.Source.ScreenShareAudio && pub.track?.mediaStreamTrack) {
        this.suppressLocalAudioOnTrack(pub.track.mediaStreamTrack);
      }
    }
  }

  private cleanupParticipantAudio(identity: string): void {
    const audioEl = this.audioElementMap.get(identity);
    if (audioEl) {
      audioEl.pause();
      audioEl.srcObject = null;
      audioEl.remove();
      this.audioElementMap.delete(identity);
    }

    const source = this.participantSources.get(identity);
    if (source) {
      source.disconnect();
      this.participantSources.delete(identity);
    }

    const gain = this.participantGains.get(identity);
    if (gain) {
      gain.disconnect();
      this.participantGains.delete(identity);
    }

    const filters = this.participantFilters.get(identity);
    if (filters) {
      filters.highShelf.disconnect();
      filters.lowPass.disconnect();
      this.participantFilters.delete(identity);
    }
    this.participantPassthrough.delete(identity);
    this.analyserMap.delete(identity);
    // Stop polling if no more analysers
    if (this.analyserMap.size === 0 && this.analyserInterval !== null) {
      clearInterval(this.analyserInterval);
      this.analyserInterval = null;
      this.analyserHadSignal = false;
    }
  }

  private cleanupAllParticipantAudio(): void {
    const identities = new Set([
      ...this.audioElementMap.keys(),
      ...this.participantSources.keys(),
      ...this.participantGains.keys(),
      ...this.participantFilters.keys(),
    ]);
    for (const identity of identities) {
      this.cleanupParticipantAudio(identity);
    }
  }

  private updateParticipantFilterGraph(identity: string): void {
    const analyser = this.analyserMap.get(identity);
    const gain = this.participantGains.get(identity);
    const ctx = this.audioContext;
    if (!analyser || !gain || !ctx) return;

    try {
      analyser.disconnect();
    } catch {}
    const existing = this.participantFilters.get(identity);
    if (existing) {
      try {
        existing.highShelf.disconnect();
      } catch {}
      try {
        existing.lowPass.disconnect();
      } catch {}
    }

    const active =
      this.participantPassthrough.has(identity) &&
      this.passthroughFilterSettings.enabled &&
      this.passthroughFilterSettings.strength > 0;
    if (!active) {
      this.participantFilters.delete(identity);
      analyser.connect(gain);
      return;
    }

    const filters = existing ?? {
      highShelf: ctx.createBiquadFilter(),
      lowPass: ctx.createBiquadFilter(),
    };
    filters.highShelf.type = 'highshelf';
    filters.lowPass.type = 'lowpass';
    const params = mapPassthroughFilterParams(this.passthroughFilterSettings.strength);
    filters.highShelf.frequency.setTargetAtTime(
      3_000,
      ctx.currentTime,
      PASSTHROUGH_FILTER_RAMP_SECONDS,
    );
    filters.highShelf.gain.setTargetAtTime(
      params.highShelfDb,
      ctx.currentTime,
      PASSTHROUGH_FILTER_RAMP_SECONDS,
    );
    filters.lowPass.frequency.setTargetAtTime(
      params.cutoffHz,
      ctx.currentTime,
      PASSTHROUGH_FILTER_RAMP_SECONDS,
    );
    filters.lowPass.Q.setTargetAtTime(0.707, ctx.currentTime, PASSTHROUGH_FILTER_RAMP_SECONDS);
    analyser.connect(filters.highShelf);
    filters.highShelf.connect(filters.lowPass);
    filters.lowPass.connect(gain);
    this.participantFilters.set(identity, filters);
  }

  /**
   * Attach deferred screen share audio for a participant.
   * Called when the user opens the screen share viewer window.
   */
  attachScreenShareAudio(participantIdentity: string): void {
    this.screenShareAudioViewerOwners.add(participantIdentity);
    this.syncScreenShareAudioPolicy(participantIdentity);
  }

  private syncRemoteParticipantPublications(participant: RemoteParticipant, reason: string): void {
    const screenShareAudioPub = participant.getTrackPublication(Track.Source.ScreenShareAudio);
    const screenShareVideoPub = participant.getTrackPublication(Track.Source.ScreenShare);

    if (screenShareVideoPub && this.remoteShareTypes.get(participant.identity) === 'audio_only') {
      if (DEBUG_SHARE_AUDIO) {
        console.log(
          LOG,
          '[audio-only-diag] clearing inferred audio_only: ScreenShare video present during sync',
          { identity: participant.identity, reason },
        );
      }
      this.setRemoteShareType(participant.identity, undefined);
    }

    if (screenShareAudioPub) {
      this.screenShareAudioPublications.set(participant.identity, screenShareAudioPub);
      if (
        !screenShareVideoPub &&
        this.remoteShareTypes.get(participant.identity) !== 'audio_only'
      ) {
        if (DEBUG_SHARE_AUDIO) {
          console.log(
            LOG,
            '[audio-only-diag] inferred audio_only during participant sync: no ScreenShare video',
            { identity: participant.identity, reason },
          );
        }
        this.setRemoteShareType(participant.identity, 'audio_only');
      }
      screenShareAudioPub.setSubscribed(this.shouldPlayScreenShareAudio(participant.identity));

      const screenShareAudioTrack = screenShareAudioPub.track;
      if (screenShareAudioTrack && screenShareAudioTrack.kind === Track.Kind.Audio) {
        this.screenShareAudioTracks.set(participant.identity, {
          track: screenShareAudioTrack,
          participant,
        });
        if (this.shouldPlayScreenShareAudio(participant.identity)) {
          this.syncScreenShareAudioPolicy(participant.identity);
        }
      }
    }

    const screenShareVideoTrack = screenShareVideoPub?.track;
    if (
      screenShareVideoPub &&
      screenShareVideoTrack &&
      screenShareVideoTrack.kind === Track.Kind.Video
    ) {
      this.attachRemoteScreenShareTrack(
        participant,
        screenShareVideoPub,
        screenShareVideoTrack,
        'participant_connected_recovery',
      );
    }
  }

  /** Update the server-authoritative remote share type for audio policy decisions. */
  setRemoteShareType(participantIdentity: string, shareType?: RemoteShareType): void {
    this.remoteShareTypes.set(participantIdentity, shareType);
    const isAudioOnly = shareType === 'audio_only';
    if (isAudioOnly && !this.audioOnlySharers.has(participantIdentity)) {
      this.audioOnlySharers.add(participantIdentity);
      this.callbacks.onAudioOnlySharerAdded?.(participantIdentity);
    } else if (!isAudioOnly && this.audioOnlySharers.delete(participantIdentity)) {
      this.callbacks.onAudioOnlySharerRemoved?.(participantIdentity);
    }
    if (isAudioOnly && !this.screenShareAudioViewerOwners.has(participantIdentity)) {
      const publication = this.screenShareAudioPublications.get(participantIdentity);
      if (publication && typeof publication.setSubscribed === 'function') {
        publication.setSubscribed(false);
      }
      return;
    }
    this.syncScreenShareAudioPolicy(participantIdentity);
  }

  /** Remove stale authoritative metadata when a remote share stops. */
  clearRemoteShareType(participantIdentity: string): void {
    this.remoteShareTypes.delete(participantIdentity);
    if (this.audioOnlySharers.delete(participantIdentity)) {
      this.callbacks.onAudioOnlySharerRemoved?.(participantIdentity);
    }
    this.syncScreenShareAudioPolicy(participantIdentity);
  }

  private shouldPlayScreenShareAudio(participantIdentity: string): boolean {
    return this.screenShareAudioViewerOwners.has(participantIdentity);
  }

  private syncScreenShareAudioPolicy(participantIdentity: string): void {
    if (this.shouldPlayScreenShareAudio(participantIdentity)) {
      this.attachDesiredScreenShareAudio(participantIdentity);
    } else {
      this.detachDesiredScreenShareAudio(participantIdentity);
    }
  }

  private attachDesiredScreenShareAudio(participantIdentity: string): void {
    // Mark as pending immediately so any TrackSubscribed that fires after the
    // in-flight setSubscribed(false) (from initial deferral) sees isPending=true
    // and does not call setSubscribed(false) again, which would permanently
    // silence the audio even after the viewer is open.
    this.screenShareAudioPending.add(participantIdentity);
    const publication = this.screenShareAudioPublications.get(participantIdentity);
    if (publication && typeof publication.setSubscribed === 'function') {
      publication.setSubscribed(true);
    }
    if (DEBUG_SHARE_TRACK_SUB) {
      console.log(
        LOG,
        `[screen-share-audio] attachScreenShareAudio called for ${participantIdentity}, cached: ${this.screenShareAudioTracks.has(participantIdentity)}, pending: ${this.screenShareAudioPending.has(participantIdentity)}`,
      );
    }
    let entry = this.screenShareAudioTracks.get(participantIdentity);
    if (!entry) {
      // Not in our cache — scan the room directly in case TrackSubscribed was
      // dropped during the LiveKit "participant not present" race on join.
      const participant = this.room?.remoteParticipants.get(participantIdentity);
      if (participant) {
        for (const pub of participant.trackPublications.values()) {
          if (pub.source === Track.Source.ScreenShareAudio && pub.track) {
            entry = { track: pub.track, participant };
            this.screenShareAudioTracks.set(participantIdentity, entry);
            console.log(
              LOG,
              `[screen-share-audio] recovered track for ${participantIdentity} via room scan`,
            );
            break;
          }
        }
      }
    }
    if (!entry) {
      // Track not yet available — remember to attach when it arrives.
      // If publication is also missing the sharer likely did not enable audio capture.
      console.log(
        LOG,
        `[screen-share-audio] no track for ${participantIdentity} — publication: ${publication ? 'found (setSubscribed(true) called)' : 'missing (sharer may have no audio)'}, pending until TrackSubscribed fires`,
      );
      this.screenShareAudioPending.add(participantIdentity);
      return;
    }

    const audioKey = `${participantIdentity}:screen-share`;
    // Avoid double-attach
    if (this.audioElementMap.has(audioKey)) {
      console.log(
        LOG,
        `[screen-share-audio] already attached for ${participantIdentity}, skipping`,
      );
      return;
    }

    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.muted = true; // playback via Web Audio graph only
    document.body.appendChild(audioEl);
    this.audioElementMap.set(audioKey, audioEl);

    const stream = new MediaStream([entry.track.mediaStreamTrack]);
    audioEl.srcObject = stream;

    const ctx = this.ensureAudioContext();
    if (DEBUG_SHARE_TRACK_SUB || DEBUG_SHARE_AUDIO) {
      const mst = entry.track.mediaStreamTrack;
      const settings = typeof mst.getSettings === 'function' ? mst.getSettings() : undefined;
      const constraints =
        typeof mst.getConstraints === 'function' ? mst.getConstraints() : undefined;
      console.log(LOG, '[screen-share-audio] receiver attach diagnostics', {
        participantIdentity,
        trackId: mst.id,
        trackLabel: mst.label,
        trackKind: mst.kind,
        trackReadyState: mst.readyState,
        trackMuted: mst.muted,
        audioContextSampleRate: ctx.sampleRate,
        audioContextState: ctx.state,
        settings,
        constraints,
      });
    }
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    const desiredVol = this.desiredParticipantVolumes.get(audioKey) ?? 70;
    gain.gain.setValueAtTime(perceptualGain(desiredVol), ctx.currentTime);
    source.connect(gain);
    gain.connect(this.masterGain!);
    this.participantSources.set(audioKey, source);
    this.participantGains.set(audioKey, gain);

    console.log(
      LOG,
      `[mac-share-audio] attached screen share audio — identity=${participantIdentity} trackReadyState=${entry.track.mediaStreamTrack.readyState} trackMuted=${entry.track.isMuted} gainValue=${gain.gain.value.toFixed(3)} masterGainValue=${this.masterGain?.gain.value.toFixed(3) ?? 'null'} audioCtxState=${this.audioContext?.state ?? 'null'}`,
    );
  }

  /**
   * Detach screen share audio for a participant.
   * Called when the user closes the screen share viewer window.
   */
  detachScreenShareAudio(participantIdentity: string): void {
    this.screenShareAudioViewerOwners.delete(participantIdentity);
    this.syncScreenShareAudioPolicy(participantIdentity);
  }

  private detachDesiredScreenShareAudio(participantIdentity: string): void {
    this.screenShareAudioPending.delete(participantIdentity);
    const publication = this.screenShareAudioPublications.get(participantIdentity);
    if (publication && typeof publication.setSubscribed === 'function') {
      publication.setSubscribed(false);
    }
    // Delete synchronously so that a follow-up attachScreenShareAudio always
    // goes through the pending path (fresh track from TrackSubscribed) rather
    // than reusing a stale entry that TrackUnsubscribed will tear down later.
    this.screenShareAudioTracks.delete(participantIdentity);
    this.cleanupParticipantAudio(`${participantIdentity}:screen-share`);
    if (DEBUG_SHARE_AUDIO)
      console.log(LOG, `[screen-share-audio] detached for ${participantIdentity}`);
  }

  /* ─── Native Capture Bridge (Windows custom share picker) ────── */

  /** No-op marker — set to a dummy function when prepareNativeCapture has run. */
  private nativeCaptureUnlisten: (() => void) | null = null;
  /** The published LocalTrackPublication for the native capture track. */
  private nativeCapturePublication: LocalTrackPublication | null = null;
  /** Local screen share being carried across a full LiveKit reconnect. */
  private screenShareRecovery: {
    track: MediaStreamTrack;
    phase: 'pending' | 'cancelled' | 'discarding';
  } | null = null;
  /** DOM-attached canvas used by the captureStream fallback (removed on stop). */
  private nativeCaptureCanvas: HTMLCanvasElement | null = null;
  /**
   * WritableStreamDefaultWriter for the active MediaStreamTrackGenerator.
   * Stored so replaceNativeCaptureSource() can feed new frames from the new
   * Rust source into the SAME generator — no replaceTrack needed, which means
   * the encoder naturally sends a keyframe when the content changes and
   * subscribers never see a TrackUnpublished/TrackPublished cycle.
   */
  private nativeCaptureTrackWriter: WritableStreamDefaultWriter<VideoFrame> | null = null;
  /** Buffered frames received between prepareNativeCapture and startNativeCapture. */
  private nativeCaptureEarlyFrames: NativeJpegBridgeFrame[] = [];
  /**
   * Mutable frame handler ref. prepareNativeCapture installs a buffering
   * function, startNativeCapture upgrades it to the real processing function.
   * The polling loop calls feedNativeFrame() which delegates here.
   */
  private nativeCaptureFrameHandler: ((payload: NativeJpegBridgeFrame) => void) | null = null;
  /** Polling timer ID for screen_share_poll_frame (Windows JS SDK path). */
  private nativeCapturePollInterval: ReturnType<typeof setTimeout> | null = null;
  private nativeCaptureStreamAbort: AbortController | null = null;
  /** Low-cadence repaint timer that keeps generated tracks alive while Rust emits sparse static frames. */
  private nativeCaptureKeepaliveInterval: ReturnType<typeof setInterval> | null = null;
  /** Listener for definitive Rust-side WGC readback failures. */
  private nativeCaptureFailureUnlisten: (() => void) | null = null;
  private nativeCaptureFailureListenerPromise: Promise<void> | null = null;
  private nativeCaptureFailureReason: string | null = null;
  private nativeCaptureFailureReject: ((error: Error) => void) | null = null;
  /** Last seen sequence number from poll — used to skip duplicate frames. */
  private nativeCapturePollLastSeq = 0;
  private nativeBridgeCadenceStats: NativeBridgeCadenceStats | null = null;
  private nativeBridgeReportBaseline: {
    atMs: number;
    newSeqCount: number;
    writes: number;
    streamBytes: number;
    pollSkippedForWork: number;
    keepaliveWrites: number;
  } | null = null;
  private nativeCaptureDecodedBitmap: ImageBitmap | null = null;
  private nativeCaptureDecodedWidth = 0;
  private nativeCaptureDecodedHeight = 0;
  private nativeCaptureI420Unavailable = false;
  /**
   * Transceiver used by the most recent screen share session, preserved after
   * unpublish so that the next session's livekit-fix can reuse the same MID.
   * Reusing the MID avoids adding a new m-section to the SDP bundle while the
   * old section is still "active" in Chrome's extension ID namespace (which
   * causes: "RTP extension ID reassignment not supported, collision on active MID X").
   * Cleared right after stopAllInactiveVideoTransceivers() in startNativeCapture
   * so the livekit-fix can still claim it.
   */
  private screenShareTransceiverForReuse: RTCRtpTransceiver | null = null;

  private ensureNativeCaptureFailureListener(): Promise<void> {
    if (this.nativeCaptureFailureListenerPromise) {
      return this.nativeCaptureFailureListenerPromise;
    }
    this.nativeCaptureFailureListenerPromise = listen<{ reason: string }>(
      'windows-native-capture-failed',
      ({ payload }) => {
        this.nativeCaptureFailureReason = payload.reason;
        this.nativeCaptureFailureReject?.(new Error(payload.reason));
      },
    )
      .then((unlisten) => {
        if (this.nativeCaptureUnlisten) {
          this.nativeCaptureFailureUnlisten = unlisten;
        } else {
          unlisten();
        }
      })
      .catch((err) => {
        console.warn(LOG, 'native capture: failed to register native failure listener:', err);
      });
    return this.nativeCaptureFailureListenerPromise;
  }

  async prepareNativeCaptureFailureListener(): Promise<void> {
    await this.ensureNativeCaptureFailureListener();
  }

  /**
   * Pre-register the frame buffering handler so that frames arriving via
   * direct calls to `feedNativeFrame()` can be captured immediately.
   *
   * Must be called BEFORE `invoke('screen_share_start_source')` to
   * eliminate the race where Rust sends frames before the JS handler
   * exists. Buffered frames are drained by `startNativeCapture()`.
   *
   * This is now synchronous — no Tauri event listener needed because
   * frames are polled from Rust's latest-frame buffer, not pushed as events.
   *
   * Safe to call multiple times — subsequent calls are no-ops.
   */
  prepareNativeCapture(): void {
    if (this.nativeCaptureUnlisten) return;

    this.nativeCaptureEarlyFrames = [];
    if (this.nativeCaptureLeakSession) {
      this.nativeCaptureLeakSession.summary.counters.earlyFrameBufferPeak = 0;
    }

    // Install the buffering handler — will be upgraded by startNativeCapture.
    this.nativeCaptureFrameHandler = (payload) => {
      // Buffer frames until startNativeCapture upgrades the handler.
      // Cap at 30 frames (~1s) to bound memory.
      if (this.nativeCaptureEarlyFrames.length < 30) {
        this.nativeCaptureEarlyFrames.push(payload);
        if (this.nativeCaptureLeakSession) {
          this.nativeCaptureLeakSession.summary.counters.earlyFrameBufferPeak = Math.max(
            this.nativeCaptureLeakSession.summary.counters.earlyFrameBufferPeak,
            this.nativeCaptureEarlyFrames.length,
          );
        }
      }
      if (this.nativeCaptureEarlyFrames.length === 1) {
        console.log(
          LOG,
          `native capture: first early frame buffered (${payload.width}x${payload.height})`,
        );
      }
    };

    // Set a no-op marker so subsequent calls are no-ops and
    // startNativeCapture knows preparation has happened.
    this.nativeCaptureUnlisten = () => {
      /* no-op: latest-frame polling has no listener */
    };

    void this.ensureNativeCaptureFailureListener();

    console.log(LOG, 'native capture: prepared frame handler for latest-frame polling');
    if (DEBUG_CAPTURE)
      console.log(LOG, 'native capture: pre-registration complete, timestamp:', performance.now());
  }

  /**
   * Feed a single frame into the frame handler.
   * Used internally by the polling loop and available for external callers.
   */
  feedNativeFrame(payload: NativeJpegBridgeFrame): void {
    if (this.nativeCaptureFrameHandler) {
      this.nativeCaptureFrameHandler(payload);
    }
  }

  private async captureWindowsNativeDiagnosticsSnapshot(): Promise<WindowsNativeCaptureDiagnostics | null> {
    try {
      return await invoke<WindowsNativeCaptureDiagnostics | null>(
        'screen_share_get_capture_diagnostics',
      );
    } catch {
      return null;
    }
  }

  private nativeI420Bytes(frame: NativeI420PollFrame): Uint8Array<ArrayBufferLike> {
    if (frame.frame instanceof Uint8Array) return frame.frame;
    if (ArrayBuffer.isView(frame.frame)) {
      return new Uint8Array(frame.frame.buffer, frame.frame.byteOffset, frame.frame.byteLength);
    }
    if (frame.frame instanceof ArrayBuffer) return new Uint8Array(frame.frame);
    return new Uint8Array(frame.frame);
  }

  private async enableNativeJpegFallback(): Promise<void> {
    try {
      await invoke('screen_share_set_jpeg_fallback_enabled', { enabled: true });
    } catch {
      // Older builds may not expose the toggle. The JPEG poll path remains the
      // compatibility fallback and will either work or surface its own error.
    }
  }

  private async pollNativeCaptureFrame(
    preferI420: boolean,
  ): Promise<NativeI420PollFrame | NativeJpegPollFrame | null> {
    if (!preferI420) {
      await this.enableNativeJpegFallback();
      return invoke<NativeJpegPollFrame | null>('screen_share_poll_frame');
    }
    if (!this.nativeCaptureI420Unavailable) {
      try {
        const raw = await invoke<NativeI420PollFrame | null>('screen_share_poll_i420_frame');
        if (raw) return raw;
      } catch (error) {
        this.nativeCaptureI420Unavailable = true;
        await this.enableNativeJpegFallback();
        console.warn(
          LOG,
          'native capture: raw I420 polling unavailable, falling back to JPEG:',
          error,
        );
      }
    }
    if (this.nativeCaptureI420Unavailable) {
      await this.enableNativeJpegFallback();
    }
    return invoke<NativeJpegPollFrame | null>('screen_share_poll_frame');
  }

  private async getNativeI420StreamUrl(): Promise<string | null> {
    try {
      const url = await invoke<string | null>('screen_share_get_i420_stream_url');
      return typeof url === 'string' && url.length > 0 ? url : null;
    } catch {
      return null;
    }
  }

  private async readExactNativeStreamBytes(
    reader: ReadableStreamDefaultReader<Uint8Array<ArrayBufferLike>>,
    byteCount: number,
    carry: Uint8Array<ArrayBufferLike>,
  ): Promise<{ bytes: Uint8Array<ArrayBufferLike>; carry: Uint8Array<ArrayBufferLike> } | null> {
    let buffer = carry;
    while (buffer.byteLength < byteCount) {
      const chunk = await reader.read();
      if (chunk.done) return null;
      if (chunk.value.byteLength === 0) continue;
      const merged = new Uint8Array(buffer.byteLength + chunk.value.byteLength);
      merged.set(buffer, 0);
      merged.set(chunk.value, buffer.byteLength);
      buffer = merged;
    }
    return {
      bytes: buffer.slice(0, byteCount),
      carry: buffer.slice(byteCount),
    };
  }

  private createNativeBridgeCadenceStats(
    rustTargetFps: number,
    jsBridgeFps: number,
    track: MediaStreamTrack,
  ): NativeBridgeCadenceStats {
    return {
      rustTargetFps,
      jsBridgeFps,
      pollTicks: 0,
      pollHits: 0,
      pollSkippedForWork: 0,
      streamReads: 0,
      streamBytes: 0,
      streamBytesPerSec: 0,
      streamReadAvgMs: 0,
      writerBackpressureSkips: 0,
      staleFrameDrops: 0,
      writerFps: 0,
      duplicateSeqSkips: 0,
      newSeqCount: 0,
      jsDecodedFrames: 0,
      generatorWrites: 0,
      canvasPaints: 0,
      keepaliveWrites: 0,
      decodeFailures: 0,
      avgDecodeMs: 0,
      avgWriteMs: 0,
      jsObservedRustSeqFps: 0,
      duplicatePollRatio: 0,
      keepaliveFps: 0,
      latestSeqAgeMs: null,
      realDecodeAvgMs: 0,
      realWriteAvgMs: 0,
      keepaliveWriteAvgMs: 0,
      base64FetchAvgMs: 0,
      jpegDecodeAvgMs: 0,
      videoFrameCreateAvgMs: 0,
      writerAvgMs: 0,
      rawI420Frames: 0,
      jpegFallbackFrames: 0,
      pollSkippedForWorkFps: 0,
      trackReadyState: track.readyState,
      trackMuted: track.muted,
      windowsNativeCapture: null,
    };
  }

  private recordNativeBridgeDecode(durationMs: number): void {
    const stats = this.nativeBridgeCadenceStats;
    if (!stats) return;
    stats.jsDecodedFrames++;
    stats.avgDecodeMs =
      (stats.avgDecodeMs * (stats.jsDecodedFrames - 1) + durationMs) / stats.jsDecodedFrames;
    stats.realDecodeAvgMs = stats.avgDecodeMs;
  }

  private recordNativeBridgeDecodeParts(parts: {
    base64FetchMs?: number;
    jpegDecodeMs?: number;
    videoFrameCreateMs?: number;
    rawI420?: boolean;
  }): void {
    const stats = this.nativeBridgeCadenceStats;
    if (!stats) return;
    if (parts.rawI420) {
      stats.rawI420Frames++;
    } else {
      stats.jpegFallbackFrames++;
    }
    const update = (
      field: 'base64FetchAvgMs' | 'jpegDecodeAvgMs' | 'videoFrameCreateAvgMs',
      value?: number,
    ) => {
      if (value === undefined) return;
      const n = Math.max(1, stats.jsDecodedFrames);
      stats[field] = (stats[field] * (n - 1) + value) / n;
    };
    update('base64FetchAvgMs', parts.base64FetchMs);
    update('jpegDecodeAvgMs', parts.jpegDecodeMs);
    update('videoFrameCreateAvgMs', parts.videoFrameCreateMs);
  }

  private recordNativeBridgeWrite(
    durationMs: number,
    kind: 'generator' | 'canvas' | 'keepalive',
  ): void {
    const stats = this.nativeBridgeCadenceStats;
    if (!stats) return;
    if (kind === 'generator') stats.generatorWrites++;
    if (kind === 'canvas') stats.canvasPaints++;
    if (kind === 'keepalive') {
      stats.keepaliveWrites++;
      if (this.nativeCaptureLeakSession) {
        this.nativeCaptureLeakSession.summary.counters.keepaliveWrites++;
      }
      stats.keepaliveWriteAvgMs =
        (stats.keepaliveWriteAvgMs * (stats.keepaliveWrites - 1) + durationMs) /
        stats.keepaliveWrites;
    } else {
      const realWrites = stats.generatorWrites + stats.canvasPaints;
      stats.realWriteAvgMs = (stats.realWriteAvgMs * (realWrites - 1) + durationMs) / realWrites;
    }
    const totalWrites = stats.generatorWrites + stats.canvasPaints + stats.keepaliveWrites;
    stats.avgWriteMs = (stats.avgWriteMs * (totalWrites - 1) + durationMs) / totalWrites;
    stats.writerAvgMs = stats.avgWriteMs;
  }

  private recordNativeBridgePollSkippedForWork(): void {
    const stats = this.nativeBridgeCadenceStats;
    if (!stats) return;
    stats.pollSkippedForWork++;
  }

  private recordNativeBridgeStreamRead(bytes: number, durationMs: number): void {
    const stats = this.nativeBridgeCadenceStats;
    if (!stats) return;
    stats.streamReads++;
    stats.streamBytes += bytes;
    stats.streamReadAvgMs =
      (stats.streamReadAvgMs * (stats.streamReads - 1) + durationMs) / stats.streamReads;
  }

  private refreshNativeBridgeIntervalStats(startedAtMs: number, lastRustSeqAtMs: number): void {
    const stats = this.nativeBridgeCadenceStats;
    if (!stats) return;
    const elapsedSeconds = Math.max(0.001, (performance.now() - startedAtMs) / 1000);
    stats.jsObservedRustSeqFps = stats.newSeqCount / elapsedSeconds;
    stats.streamBytesPerSec = stats.streamBytes / elapsedSeconds;
    stats.writerFps = (stats.generatorWrites + stats.canvasPaints) / elapsedSeconds;
    stats.duplicatePollRatio = stats.pollHits > 0 ? stats.duplicateSeqSkips / stats.pollHits : 0;
    stats.keepaliveFps = stats.keepaliveWrites / elapsedSeconds;
    stats.pollSkippedForWorkFps = stats.pollSkippedForWork / elapsedSeconds;
    stats.latestSeqAgeMs = lastRustSeqAtMs > 0 ? performance.now() - lastRustSeqAtMs : null;
  }

  private refreshNativeBridgeTrackState(track: MediaStreamTrack): void {
    const stats = this.nativeBridgeCadenceStats;
    if (!stats) return;
    stats.trackReadyState = track.readyState;
    stats.trackMuted = track.muted;
  }

  private emitNativeBridgeShareStatsFallback(): void {
    if (!this.nativeBridgeCadenceStats) return;
    const nativeBridge = this.snapshotNativeBridgeStatsForReport();
    this.callbacks.onShareStats?.({
      bitrateKbps: 0,
      fps: nativeBridge.writerFps,
      qualityLimitationReason: 'none',
      packetLossPercent: 0,
      frameWidth: 0,
      frameHeight: 0,
      pliCount: 0,
      nackCount: 0,
      availableBandwidthKbps: 0,
      nativeBridge,
    });
  }

  private snapshotNativeBridgeStatsForReport(): NativeBridgeCadenceStats {
    const stats = this.nativeBridgeCadenceStats;
    if (!stats) {
      throw new Error('native bridge stats unavailable');
    }
    const now = performance.now();
    const writes = stats.generatorWrites + stats.canvasPaints;
    const baseline = this.nativeBridgeReportBaseline ?? {
      atMs: now,
      newSeqCount: stats.newSeqCount,
      writes,
      streamBytes: stats.streamBytes,
      pollSkippedForWork: stats.pollSkippedForWork,
      keepaliveWrites: stats.keepaliveWrites,
    };
    const elapsedSeconds = Math.max(0.001, (now - baseline.atMs) / 1000);
    const snapshot = { ...stats };
    snapshot.jsObservedRustSeqFps = Math.max(
      0,
      (stats.newSeqCount - baseline.newSeqCount) / elapsedSeconds,
    );
    snapshot.writerFps = Math.max(0, (writes - baseline.writes) / elapsedSeconds);
    snapshot.streamBytesPerSec = Math.max(
      0,
      (stats.streamBytes - baseline.streamBytes) / elapsedSeconds,
    );
    snapshot.pollSkippedForWorkFps = Math.max(
      0,
      (stats.pollSkippedForWork - baseline.pollSkippedForWork) / elapsedSeconds,
    );
    snapshot.keepaliveFps = Math.max(
      0,
      (stats.keepaliveWrites - baseline.keepaliveWrites) / elapsedSeconds,
    );
    this.nativeBridgeReportBaseline = {
      atMs: now,
      newSeqCount: stats.newSeqCount,
      writes,
      streamBytes: stats.streamBytes,
      pollSkippedForWork: stats.pollSkippedForWork,
      keepaliveWrites: stats.keepaliveWrites,
    };
    return snapshot;
  }

  private async refreshWindowsNativeCaptureDiagnosticsForStats(): Promise<void> {
    if (!this.nativeBridgeCadenceStats) return;
    const diagnostics = await this.captureWindowsNativeDiagnosticsSnapshot();
    this.nativeBridgeCadenceStats.windowsNativeCapture = diagnostics;
    if (diagnostics) {
      this.attachWindowsNativeCaptureDiagnostics(diagnostics);
    }
  }

  private replaceNativeCaptureDecodedCache(
    bitmap: ImageBitmap,
    width: number,
    height: number,
  ): void {
    const previous = this.nativeCaptureDecodedBitmap;
    this.nativeCaptureDecodedBitmap = bitmap;
    this.nativeCaptureDecodedWidth = width;
    this.nativeCaptureDecodedHeight = height;
    previous?.close();
  }

  private releaseNativeCaptureDecodedCache(): void {
    this.nativeCaptureDecodedBitmap?.close();
    this.nativeCaptureDecodedBitmap = null;
    this.nativeCaptureDecodedWidth = 0;
    this.nativeCaptureDecodedHeight = 0;
  }

  /**
   * Start receiving frames from the Rust native capture pipeline and publish
   * them as a screen share track via the LiveKit JS SDK.
   *
   * On Windows, the custom share picker captures frames via the Graphics
   * Capture API (Rust) and writes them to a shared buffer. This method
   * polls that buffer via `invoke('screen_share_poll_frame')` which uses
   * the `ipc://` custom protocol (HTTP-like request/response), completely
   * bypassing PostMessage and the Windows message queue. This makes it
   * immune to HWND corruption when child windows (SharePicker) open/close.
   *
   * If `prepareNativeCapture()` was called first, the handler is already
   * active and buffered frames are drained immediately — no frames lost.
   */
  async startNativeCapture(
    options: {
      firstFrameTimeoutMs?: number;
      lowJsBridgeFpsRetry?: { thresholdFps: number; durationMs: number; reason: string };
    } = {},
  ): Promise<void> {
    if (!this.room) throw new Error('not connected to a room');
    // If already fully active (not just prepared), skip.
    if (this.nativeCapturePublication) return;
    if (!this.nativeCaptureUnlisten) {
      this.nativeCaptureUnlisten = () => {
        /* no-op */
      };
    }
    await this.ensureNativeCaptureFailureListener();
    this.releaseNativeCaptureDecodedCache();
    this.nativeCaptureI420Unavailable = false;

    const pubOpts = await this.prepareWindowsNativeCapturePublishOptions();
    this.markNativeCaptureLeakStage('quality_sync_done');
    const targetFps = pubOpts.screenShareEncoding.maxFramerate || 30;
    const bridgeTransportFps = targetFps;

    // ── Strategy: MediaStreamTrackGenerator (preferred) or canvas fallback ──
    // MediaStreamTrackGenerator (WebCodecs API, Chromium 94+) writes
    // VideoFrames directly into a MediaStreamTrack without canvas quirks.
    // Falls back to a DOM-attached canvas + captureStream if unavailable.

    const hasTrackGenerator = typeof MediaStreamTrackGenerator === 'function';

    let videoTrack: MediaStreamTrack;
    let trackWriter: WritableStreamDefaultWriter<VideoFrame> | null = null;
    let canvas: HTMLCanvasElement | null = null;
    let ctx: CanvasRenderingContext2D | null = null;
    let canvasStream: MediaStream;

    if (hasTrackGenerator) {
      // ── Primary path: MediaStreamTrackGenerator ──
      const generator = new MediaStreamTrackGenerator({ kind: 'video' });
      trackWriter = generator.writable.getWriter();
      this.nativeCaptureTrackWriter = trackWriter; // retained for replaceNativeCaptureSource()
      videoTrack = generator;
      console.log(LOG, 'native capture: using MediaStreamTrackGenerator');
    } else {
      // ── Fallback: canvas.captureStream ──
      // The canvas MUST be in the DOM for WebView2's compositor to process
      // it — a detached canvas produces a permanently muted track.
      canvas = document.createElement('canvas');
      canvas.width = 1920;
      canvas.height = 1080;
      canvas.style.cssText =
        'position:fixed;top:-9999px;left:-9999px;pointer-events:none;opacity:0;';
      document.body.appendChild(canvas);
      this.nativeCaptureCanvas = canvas;
      ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('failed to create canvas 2d context');

      // Paint a non-transparent frame before captureStream to prime the track
      ctx.fillStyle = '#000001';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Use fps-driven captureStream instead of manual requestFrame() —
      // captureStream(0) + requestFrame() has known Chromium bugs in WebView2.
      canvasStream = canvas.captureStream(bridgeTransportFps);
      videoTrack = canvasStream.getVideoTracks()[0];
      // Without noUncheckedIndexedAccess, TS types getVideoTracks()[0] as always
      // defined even though an empty track array is a real captureStream edge case.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (!videoTrack) throw new Error('canvas captureStream produced no video track');
      console.log(
        LOG,
        `native capture: using canvas.captureStream(${bridgeTransportFps}) fallback (DOM-attached)`,
      );
    }
    this.nativeBridgeCadenceStats = this.createNativeBridgeCadenceStats(
      targetFps,
      bridgeTransportFps,
      videoTrack,
    );
    this.nativeBridgeReportBaseline = null;
    const nativeBridgeStatsStartedAtMs = performance.now();
    this.emitNativeBridgeShareStatsFallback();

    // Fast base64 → ArrayBuffer via fetch (avoids slow atob + char-by-char copy)
    const decodeBase64 = async (b64: string): Promise<ArrayBuffer> => {
      const resp = await fetch(`data:application/octet-stream;base64,${b64}`);
      return resp.arrayBuffer();
    };

    // ── Frame handler shared by both early-frame drain and live listener ──
    let frameCount = 0;
    let firstJsFrameSeen = false;
    let firstFrameResolved = false;
    let frameWorkInFlight = false;
    let pendingFrame: NativeBridgeFrame | null = null;
    let lastRustSeqAtMs = 0;
    let firstFrameResolve: (() => void) | null = null;
    const firstFramePromise = new Promise<void>((resolve) => {
      firstFrameResolve = resolve;
    });

    const resolveFirstFrame = () => {
      if (firstFrameResolve) {
        firstFrameResolved = true;
        firstFrameResolve();
        firstFrameResolve = null;
      }
    };

    const processNextPendingFrame = () => {
      const next = pendingFrame;
      pendingFrame = null;
      if (next) {
        handleFrame(next);
      }
    };

    const writeCachedKeepaliveFrame = () => {
      if (frameWorkInFlight) return;
      const bitmap = this.nativeCaptureDecodedBitmap;
      if (!bitmap) return;
      frameWorkInFlight = true;
      const writeStartedAt = performance.now();
      if (trackWriter) {
        const vf = new VideoFrame(bitmap, {
          timestamp: performance.now() * 1000,
        });
        let writePromise: Promise<void>;
        try {
          writePromise = Promise.resolve(trackWriter.write(vf));
        } catch {
          vf.close();
          frameWorkInFlight = false;
          processNextPendingFrame();
          return;
        }
        writePromise
          .then(() => {
            vf.close();
            this.recordNativeBridgeWrite(performance.now() - writeStartedAt, 'keepalive');
            this.refreshNativeBridgeTrackState(videoTrack);
            frameWorkInFlight = false;
            processNextPendingFrame();
          })
          .catch(() => {
            vf.close();
            frameWorkInFlight = false;
            processNextPendingFrame();
          });
        return;
      }
      if (canvas && ctx) {
        const width = this.nativeCaptureDecodedWidth;
        const height = this.nativeCaptureDecodedHeight;
        if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
          canvas.width = width;
          canvas.height = height;
          const newCtx = canvas.getContext('2d');
          if (newCtx) ctx = newCtx;
        }
        ctx.drawImage(bitmap, 0, 0);
        this.recordNativeBridgeWrite(performance.now() - writeStartedAt, 'keepalive');
        this.refreshNativeBridgeTrackState(videoTrack);
      }
      frameWorkInFlight = false;
      processNextPendingFrame();
    };

    const handleFrame = (payload: NativeBridgeFrame) => {
      if (frameWorkInFlight) {
        if (this.nativeCaptureLeakSession) {
          this.nativeCaptureLeakSession.summary.counters.coalescedFrames++;
        }
        pendingFrame = payload;
        return;
      }
      frameWorkInFlight = true;
      const { frame, width, height } = payload;
      const isI420Frame = typeof frame !== 'string';
      if (DEBUG_CAPTURE)
        console.log(LOG, 'native capture: frame received #' + frameCount, width + 'x' + height);
      if (!firstJsFrameSeen) {
        firstJsFrameSeen = true;
        this.markNativeCaptureLeakStage('first_js_frame_seen');
        const payloadLength =
          typeof frame === 'string'
            ? frame.length
            : this.nativeI420Bytes(payload as NativeI420PollFrame).byteLength;
        console.log(
          LOG,
          `native capture: first event received (${width}x${height}, payload_len=${payloadLength})`,
        );
      }

      if (trackWriter && isI420Frame) {
        if (frameCount === 0) {
          this.markNativeCaptureLeakStage('first_js_decode_start');
          console.log(LOG, 'native capture: first raw I420 VideoFrame started');
        }
        const raw = payload as NativeI420PollFrame;
        const bytes = this.nativeI420Bytes(raw);
        const decodeStartedAt = performance.now();
        let vf: VideoFrame | undefined;
        const videoFrameCreateStartedAt = performance.now();
        try {
          // Runtime absence of WebCodecs VideoFrame lands in the catch below.
          vf = new VideoFrame(bytes, {
            format: 'I420',
            codedWidth: width,
            codedHeight: height,
            timestamp: raw.timestampUs || performance.now() * 1000,
          });
        } catch {
          this.nativeCaptureI420Unavailable = true;
          void this.enableNativeJpegFallback();
          if (this.nativeBridgeCadenceStats) {
            this.nativeBridgeCadenceStats.decodeFailures++;
          }
          frameWorkInFlight = false;
          processNextPendingFrame();
          return;
        }
        const videoFrameCreateMs = performance.now() - videoFrameCreateStartedAt;
        this.recordNativeBridgeDecode(performance.now() - decodeStartedAt);
        this.recordNativeBridgeDecodeParts({ videoFrameCreateMs, rawI420: true });
        let writePromise: Promise<void>;
        const writeStartedAt = performance.now();
        try {
          writePromise = Promise.resolve(trackWriter.write(vf));
        } catch {
          vf.close();
          frameWorkInFlight = false;
          processNextPendingFrame();
          return;
        }
        frameCount++;
        if (frameCount === 1) {
          this.markNativeCaptureLeakStage('first_js_frame_decoded');
          this.markNativeCaptureLeakStage('first_generator_write_queued');
          if (DEBUG_CAPTURE)
            console.log(LOG, 'native capture: first raw I420 VideoFrame queued to generator');
          resolveFirstFrame();
        }
        if (frameCount === 1 || frameCount % 60 === 0) {
          console.log(
            LOG,
            `native capture: queued raw I420 VideoFrame #${frameCount} (${width}x${height})`,
          );
        }
        writePromise
          .then(() => {
            vf.close();
            this.recordNativeBridgeWrite(performance.now() - writeStartedAt, 'generator');
            this.refreshNativeBridgeTrackState(videoTrack);
            frameWorkInFlight = false;
            processNextPendingFrame();
          })
          .catch(() => {
            vf.close();
            frameWorkInFlight = false;
            processNextPendingFrame();
          });
      } else if (trackWriter && typeof frame === 'string') {
        if (frameCount === 0) {
          this.markNativeCaptureLeakStage('first_js_decode_start');
          console.log(LOG, 'native capture: first decode started');
        }
        // ── MediaStreamTrackGenerator path: decode → VideoFrame → write ──
        const decodeStartedAt = performance.now();
        let base64FetchMs = 0;
        let jpegDecodeMs = 0;
        decodeBase64(frame)
          .then((buf) => {
            base64FetchMs = performance.now() - decodeStartedAt;
            const blob = new Blob([buf], { type: 'image/jpeg' });
            return createImageBitmap(blob, { resizeWidth: width, resizeHeight: height });
          })
          .then((bitmap) => {
            jpegDecodeMs = performance.now() - decodeStartedAt - base64FetchMs;
            this.recordNativeBridgeDecode(performance.now() - decodeStartedAt);
            this.replaceNativeCaptureDecodedCache(bitmap, width, height);

            const videoFrameCreateStartedAt = performance.now();
            const vf = new VideoFrame(bitmap, {
              timestamp: performance.now() * 1000, // microseconds
            });
            this.recordNativeBridgeDecodeParts({
              base64FetchMs,
              jpegDecodeMs,
              videoFrameCreateMs: performance.now() - videoFrameCreateStartedAt,
              rawI420: false,
            });
            let writePromise: Promise<void>;
            const writeStartedAt = performance.now();
            try {
              writePromise = Promise.resolve(trackWriter.write(vf));
            } catch (err) {
              vf.close();
              throw err;
            }
            frameCount++;
            if (frameCount === 1) {
              this.markNativeCaptureLeakStage('first_js_frame_decoded');
              this.markNativeCaptureLeakStage('first_generator_write_queued');
              if (DEBUG_CAPTURE)
                console.log(LOG, 'native capture: first VideoFrame queued to generator');
              resolveFirstFrame();
            }
            if (frameCount === 1 || frameCount % 60 === 0) {
              console.log(
                LOG,
                `native capture: queued VideoFrame #${frameCount} (${width}x${height})`,
              );
            }
            writePromise
              .then(() => {
                vf.close();
                this.recordNativeBridgeWrite(performance.now() - writeStartedAt, 'generator');
                this.refreshNativeBridgeTrackState(videoTrack);
                frameWorkInFlight = false;
                processNextPendingFrame();
              })
              .catch(() => {
                vf.close();
                frameWorkInFlight = false;
                processNextPendingFrame();
              });
          })
          .catch((err) => {
            if (this.nativeCaptureLeakSession) {
              this.nativeCaptureLeakSession.summary.counters.decodeFailures++;
            }
            if (this.nativeBridgeCadenceStats) {
              this.nativeBridgeCadenceStats.decodeFailures++;
            }
            if (frameCount === 0) {
              console.warn(LOG, 'native capture: first frame decode failed:', err);
            }
            frameWorkInFlight = false;
            processNextPendingFrame();
          });
      } else if (canvas && ctx && typeof frame === 'string') {
        if (frameCount === 0) {
          this.markNativeCaptureLeakStage('first_js_decode_start');
          console.log(LOG, 'native capture: first decode started');
        }
        // ── Canvas fallback path ──
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
          const newCtx = canvas.getContext('2d');
          if (newCtx) ctx = newCtx;
        }

        const img = new Image();
        const decodeStartedAt = performance.now();
        img.onload = () => {
          const jpegDecodeMs = performance.now() - decodeStartedAt;
          this.recordNativeBridgeDecode(jpegDecodeMs);
          this.recordNativeBridgeDecodeParts({ jpegDecodeMs, rawI420: false });
          createImageBitmap(img, { resizeWidth: width, resizeHeight: height })
            .then((bitmap) => {
              this.replaceNativeCaptureDecodedCache(bitmap, width, height);
            })
            .catch(() => {
              // The canvas path can still paint from the decoded HTMLImageElement.
              // Keepalive simply waits for the next cacheable frame.
            });
          this.markNativeCaptureLeakStage('first_js_frame_decoded');
          const writeStartedAt = performance.now();
          ctx!.drawImage(img, 0, 0);
          this.recordNativeBridgeWrite(performance.now() - writeStartedAt, 'canvas');
          this.refreshNativeBridgeTrackState(videoTrack);
          frameCount++;
          if (DEBUG_CAPTURE && frameCount === 1) {
            console.log(
              LOG,
              'native capture: first canvas frame painted, timestamp:',
              performance.now(),
            );
          }
          if (frameCount === 1) {
            resolveFirstFrame();
          }
          if (frameCount === 1 || frameCount % 60 === 0) {
            console.log(LOG, `native capture: painted frame #${frameCount} (${width}x${height})`);
          }
          frameWorkInFlight = false;
          processNextPendingFrame();
        };
        img.onerror = () => {
          if (this.nativeCaptureLeakSession) {
            this.nativeCaptureLeakSession.summary.counters.decodeFailures++;
          }
          if (this.nativeBridgeCadenceStats) {
            this.nativeBridgeCadenceStats.decodeFailures++;
          }
          console.warn(LOG, 'native capture: failed to decode JPEG frame');
          frameWorkInFlight = false;
          processNextPendingFrame();
        };
        img.src = `data:image/jpeg;base64,${frame}`;
      }
    };

    // ── Start polling loop: fetch frames from Rust via invoke ──────────
    // Uses the ipc:// custom protocol (HTTP request/response), which does
    // NOT use PostMessage or the Windows message queue. Completely immune
    // to HWND corruption from child windows (SharePicker).
    this.nativeCaptureFrameHandler = handleFrame;
    this.nativeCapturePollLastSeq = 0;

    // Drain any early-buffered frames first (from prepareNativeCapture).
    const earlyFrames = this.nativeCaptureEarlyFrames;
    this.nativeCaptureEarlyFrames = [];
    if (earlyFrames.length > 0) {
      console.log(LOG, `native capture: draining ${earlyFrames.length} buffered early frame(s)`);
      for (const ef of earlyFrames) {
        handleFrame(ef);
      }
    }

    // Mark as prepared if not already.
    // nativeCaptureUnlisten is a session-active sentinel that stopNativeCapture()/
    // disconnectOrdered() can null on a separate call path while this function is
    // mid-flight — a real concurrent-stop race, not dead code.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!this.nativeCaptureUnlisten) {
      this.nativeCaptureUnlisten = () => {
        /* no-op */
      };
    }

    // Poll the Windows native bridge at a capped transport FPS. If decode/write
    // falls behind, pause polling and let Rust keep only the latest frame.
    const POLL_INTERVAL_MS = Math.max(16, Math.round(1000 / Math.max(1, bridgeTransportFps)));
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
    const preferI420Polling = Boolean(trackWriter);
    const noteNewRustFrame = (result: NativeI420PollFrame | NativeJpegPollFrame) => {
      lastRustSeqAtMs = performance.now();
      if (this.nativeBridgeCadenceStats) {
        this.nativeBridgeCadenceStats.pollHits++;
        this.nativeBridgeCadenceStats.newSeqCount++;
      }
      this.nativeCapturePollLastSeq = result.seq;
      if (this.nativeCaptureLeakSession) {
        this.nativeCaptureLeakSession.summary.counters.newFrames++;
      }
      this.refreshNativeBridgeIntervalStats(nativeBridgeStatsStartedAtMs, lastRustSeqAtMs);
      handleFrame(result);
    };
    const noteDuplicateRustFrame = () => {
      if (this.nativeBridgeCadenceStats) {
        this.nativeBridgeCadenceStats.pollHits++;
        this.nativeBridgeCadenceStats.duplicateSeqSkips++;
      }
      if (this.nativeCaptureLeakSession) {
        this.nativeCaptureLeakSession.summary.counters.duplicateFrameSkips++;
      }
      this.refreshNativeBridgeIntervalStats(nativeBridgeStatsStartedAtMs, lastRustSeqAtMs);
    };
    const startNativeKeepalive = () => {
      if (this.nativeCaptureKeepaliveInterval !== null) {
        clearInterval(this.nativeCaptureKeepaliveInterval);
      }
      this.nativeCaptureKeepaliveInterval = setInterval(() => {
        if (!this.nativeCaptureUnlisten || !this.nativeCaptureDecodedBitmap) return;
        if (performance.now() - lastRustSeqAtMs < 500) return;
        writeCachedKeepaliveFrame();
      }, 200);
    };
    let latestStreamFrame: NativeI420PollFrame | null = null;
    let lastStreamWriterSeq = 0;
    const startNativeI420StreamReader = async (url: string): Promise<void> => {
      this.nativeCaptureStreamAbort?.abort();
      const abort = new AbortController();
      this.nativeCaptureStreamAbort = abort;
      console.log(LOG, `native capture: I420 stream reader connecting to ${url}`);
      const response = await fetch(url, { signal: abort.signal });
      if (!response.ok || !response.body) {
        throw new Error(`native capture: I420 stream failed (${response.status})`);
      }
      const reader = response.body.getReader();
      let carry: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
      try {
        while (this.nativeCaptureUnlisten && !abort.signal.aborted) {
          const readStartedAt = performance.now();
          const headerRead = await this.readExactNativeStreamBytes(reader, 28, carry);
          if (!headerRead) break;
          carry = headerRead.carry;
          const header = new DataView(
            headerRead.bytes.buffer,
            headerRead.bytes.byteOffset,
            headerRead.bytes.byteLength,
          );
          const width = header.getUint32(0, true);
          const height = header.getUint32(4, true);
          const seq = Number(header.getBigUint64(8, true));
          const timestampUs = Number(header.getBigUint64(16, true));
          const byteLen = header.getUint32(24, true);
          const payloadRead = await this.readExactNativeStreamBytes(reader, byteLen, carry);
          if (!payloadRead) break;
          carry = payloadRead.carry;
          this.recordNativeBridgeStreamRead(28 + byteLen, performance.now() - readStartedAt);
          if (seq <= this.nativeCapturePollLastSeq) {
            noteDuplicateRustFrame();
            continue;
          }
          lastRustSeqAtMs = performance.now();
          this.nativeCapturePollLastSeq = seq;
          latestStreamFrame = {
            frame: payloadRead.bytes,
            width,
            height,
            timestampUs,
            seq,
          };
          if (this.nativeBridgeCadenceStats) {
            this.nativeBridgeCadenceStats.pollHits++;
            this.nativeBridgeCadenceStats.newSeqCount++;
          }
          if (this.nativeCaptureLeakSession) {
            this.nativeCaptureLeakSession.summary.counters.newFrames++;
            if (!this.nativeCaptureLeakSession.summary.stages.first_rust_frame) {
              this.markNativeCaptureLeakStage('first_rust_frame');
            }
            if (!this.nativeCaptureLeakSession.summary.stages.first_poll_frame) {
              this.markNativeCaptureLeakStage('first_poll_frame');
            }
          }
          this.refreshNativeBridgeIntervalStats(nativeBridgeStatsStartedAtMs, lastRustSeqAtMs);
        }
      } finally {
        reader.releaseLock();
      }
    };
    const startNativeI420StreamWriter = () => {
      const scheduleNextWrite = () => {
        if (!this.nativeCaptureUnlisten || this.nativeCapturePollInterval !== null) return;
        this.nativeCapturePollInterval = setTimeout(() => {
          this.nativeCapturePollInterval = null;
          const frame = latestStreamFrame;
          if (!frame || frame.seq <= lastStreamWriterSeq) {
            scheduleNextWrite();
            return;
          }
          if (frameWorkInFlight) {
            if (this.nativeBridgeCadenceStats) {
              this.nativeBridgeCadenceStats.writerBackpressureSkips++;
            }
            this.refreshNativeBridgeIntervalStats(nativeBridgeStatsStartedAtMs, lastRustSeqAtMs);
            scheduleNextWrite();
            return;
          }
          if (
            lastStreamWriterSeq > 0 &&
            frame.seq > lastStreamWriterSeq + 1 &&
            this.nativeBridgeCadenceStats
          ) {
            this.nativeBridgeCadenceStats.staleFrameDrops += frame.seq - lastStreamWriterSeq - 1;
          }
          lastStreamWriterSeq = frame.seq;
          handleFrame(frame);
          scheduleNextWrite();
        }, POLL_INTERVAL_MS);
      };
      scheduleNextWrite();
    };
    const pollNativeFrameForStartup = async (): Promise<void> => {
      this.markNativeCaptureLeakStage('poll_started');
      console.log(LOG, 'native capture: startup poll started');
      while (!firstFrameResolved && this.nativeCaptureUnlisten) {
        if (frameWorkInFlight) {
          if (this.nativeCaptureLeakSession) {
            this.nativeCaptureLeakSession.summary.counters.skippedPollsFrameWorkInFlight++;
          }
          this.recordNativeBridgePollSkippedForWork();
          this.refreshNativeBridgeIntervalStats(nativeBridgeStatsStartedAtMs, lastRustSeqAtMs);
          await sleep(POLL_INTERVAL_MS);
          continue;
        }
        if (this.nativeCaptureLeakSession) {
          this.nativeCaptureLeakSession.summary.counters.pollTicks++;
        }
        if (this.nativeBridgeCadenceStats) {
          this.nativeBridgeCadenceStats.pollTicks++;
        }
        try {
          const result = await this.pollNativeCaptureFrame(preferI420Polling);
          if (result && result.seq > this.nativeCapturePollLastSeq) {
            if (
              this.nativeCaptureLeakSession &&
              !this.nativeCaptureLeakSession.summary.stages.first_poll_frame
            ) {
              this.markNativeCaptureLeakStage('first_poll_frame');
              console.log(LOG, `native capture: first poll hit seq=${result.seq}`);
            }
            if (
              this.nativeCaptureLeakSession &&
              !this.nativeCaptureLeakSession.summary.stages.first_rust_frame
            ) {
              this.markNativeCaptureLeakStage('first_rust_frame');
            }
            noteNewRustFrame(result);
          } else if (result) {
            noteDuplicateRustFrame();
          }
        } catch (error) {
          if (this.nativeCaptureLeakSession) {
            this.nativeCaptureLeakSession.summary.counters.pollErrors++;
            if (!this.nativeCaptureLeakSession.summary.stages.poll_error) {
              this.markNativeCaptureLeakStage('poll_error');
            }
          }
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(
            `native capture: screen_share_poll_frame failed during startup: ${message}`,
            { cause: error },
          );
        }
        // firstFrameResolved is set by resolveFirstFrame(), called synchronously
        // from noteNewRustFrame() a few lines above in this same loop iteration —
        // a nested-function mutation this lint rule's local narrowing can't see.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!firstFrameResolved) {
          await sleep(POLL_INTERVAL_MS);
        }
      }
    };
    const startSteadyNativePoll = () => {
      let pollInFlight = false;
      const scheduleNextPoll = () => {
        if (!this.nativeCaptureUnlisten || this.nativeCapturePollInterval !== null) return;
        this.nativeCapturePollInterval = setTimeout(() => {
          this.nativeCapturePollInterval = null;
          void pollOnce();
        }, POLL_INTERVAL_MS);
      };
      const pollOnce = async () => {
        if (!this.nativeCaptureUnlisten) return;
        if (pollInFlight) {
          if (this.nativeCaptureLeakSession) {
            this.nativeCaptureLeakSession.summary.counters.overlappingPollSkips++;
          }
          scheduleNextPoll();
          return;
        }
        if (frameWorkInFlight) {
          if (this.nativeCaptureLeakSession) {
            this.nativeCaptureLeakSession.summary.counters.skippedPollsFrameWorkInFlight++;
          }
          this.recordNativeBridgePollSkippedForWork();
          this.refreshNativeBridgeIntervalStats(nativeBridgeStatsStartedAtMs, lastRustSeqAtMs);
          scheduleNextPoll();
          return;
        }
        pollInFlight = true;
        if (this.nativeCaptureLeakSession) {
          this.nativeCaptureLeakSession.summary.counters.pollTicks++;
        }
        if (this.nativeBridgeCadenceStats) {
          this.nativeBridgeCadenceStats.pollTicks++;
        }
        try {
          const result = await this.pollNativeCaptureFrame(preferI420Polling);
          if (result && result.seq > this.nativeCapturePollLastSeq) {
            if (
              this.nativeCaptureLeakSession &&
              !this.nativeCaptureLeakSession.summary.stages.first_rust_frame
            ) {
              this.markNativeCaptureLeakStage('first_rust_frame');
            }
            noteNewRustFrame(result);
          } else if (result) {
            noteDuplicateRustFrame();
          }
        } catch {
          // invoke failed - capture may have stopped, ignore
        } finally {
          pollInFlight = false;
          scheduleNextPoll();
        }
      };
      scheduleNextPoll();
    };
    const measureStartupJsObservedCadenceForRetry = async (): Promise<void> => {
      const retry = options.lowJsBridgeFpsRetry;
      if (!retry || !this.nativeCaptureUnlisten) return;
      const startedAt = performance.now();
      const startingNewSeq = this.nativeBridgeCadenceStats?.newSeqCount ?? 0;
      const isNativeCaptureActive = () => this.nativeCaptureUnlisten !== null;
      while (isNativeCaptureActive() && performance.now() - startedAt < retry.durationMs) {
        if (nativeI420StreamUrl) {
          this.refreshNativeBridgeIntervalStats(nativeBridgeStatsStartedAtMs, lastRustSeqAtMs);
          await sleep(POLL_INTERVAL_MS);
          continue;
        }
        if (frameWorkInFlight) {
          this.recordNativeBridgePollSkippedForWork();
          this.refreshNativeBridgeIntervalStats(nativeBridgeStatsStartedAtMs, lastRustSeqAtMs);
          await sleep(POLL_INTERVAL_MS);
          continue;
        }
        if (this.nativeCaptureLeakSession) {
          this.nativeCaptureLeakSession.summary.counters.pollTicks++;
        }
        if (this.nativeBridgeCadenceStats) {
          this.nativeBridgeCadenceStats.pollTicks++;
        }
        try {
          const result = await this.pollNativeCaptureFrame(preferI420Polling);
          if (result && result.seq > this.nativeCapturePollLastSeq) {
            noteNewRustFrame(result);
          } else if (result) {
            noteDuplicateRustFrame();
          }
        } catch {
          break;
        }
        await sleep(POLL_INTERVAL_MS);
      }
      const elapsedSeconds = Math.max(0.001, (performance.now() - startedAt) / 1000);
      const newSeqDelta = (this.nativeBridgeCadenceStats?.newSeqCount ?? 0) - startingNewSeq;
      const rustFps = newSeqDelta / elapsedSeconds;
      this.refreshNativeBridgeIntervalStats(nativeBridgeStatsStartedAtMs, lastRustSeqAtMs);
      if (rustFps < retry.thresholdFps) {
        throw new Error(
          `native capture: low JS-observed WGC new-sequence FPS (${rustFps.toFixed(1)} < ${retry.thresholdFps}) after ${Math.round(elapsedSeconds * 1000)}ms; retryReason=${retry.reason}`,
        );
      }
    };

    const nativeI420StreamUrl = preferI420Polling ? await this.getNativeI420StreamUrl() : null;
    let nativeStreamReaderPromise: Promise<void> | null = null;
    if (nativeI420StreamUrl) {
      nativeStreamReaderPromise = startNativeI420StreamReader(nativeI420StreamUrl);
      nativeStreamReaderPromise.catch((err) => {
        if (this.nativeCaptureUnlisten) {
          console.warn(LOG, 'native capture: I420 stream reader stopped:', err);
        }
      });
      startNativeI420StreamWriter();
      console.log(LOG, 'native capture: binary I420 stream reader/writer started');
    }

    if (DEBUG_CAPTURE)
      console.log(
        LOG,
        'native capture: startup transport started, timestamp:',
        performance.now(),
        'interval_ms:',
        POLL_INTERVAL_MS,
        'stream:',
        Boolean(nativeI420StreamUrl),
      );

    // ── Wait for first frame with timeout ──
    // If early frames already resolved the gate, this resolves immediately.
    const FIRST_FRAME_TIMEOUT_MS = options.firstFrameTimeoutMs ?? 2000;
    const nativeFailurePromise = new Promise<void>((_, reject) => {
      this.nativeCaptureFailureReject = reject;
      if (this.nativeCaptureFailureReason) {
        reject(new Error(this.nativeCaptureFailureReason));
      }
    });
    const nativeStartupDiagnostics = () => {
      const summary = this.nativeCaptureLeakSession?.summary;
      return JSON.stringify({
        counters: summary?.counters ?? null,
        stages: summary?.stages ?? null,
        rust: summary?.windowsNativeCaptureDiagnostics ?? null,
      });
    };
    await Promise.race([
      firstFramePromise,
      nativeFailurePromise,
      nativeI420StreamUrl
        ? (nativeStreamReaderPromise ?? firstFramePromise)
        : pollNativeFrameForStartup(),
      new Promise<void>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `native capture: first frame timeout (${FIRST_FRAME_TIMEOUT_MS}ms); diagnostics=${nativeStartupDiagnostics()}`,
              ),
            ),
          FIRST_FRAME_TIMEOUT_MS,
        ),
      ),
    ]).catch(async (err) => {
      const diagnostics = await this.captureWindowsNativeDiagnosticsSnapshot();
      if (diagnostics) {
        this.attachWindowsNativeCaptureDiagnostics(diagnostics);
      }
      const message = err instanceof Error ? err.message : String(err);
      const enrichedError = message.includes('diagnostics=')
        ? new Error(`${message}; rust=${JSON.stringify(diagnostics ?? null)}`)
        : err;
      this.markNativeCaptureFailure(
        enrichedError instanceof Error ? enrichedError.message : String(enrichedError),
      );
      // Clean up the polling interval, canvas, and any state we set up before the
      // first-frame gate. Without this, a first-frame timeout (or a concurrent
      // stopNativeCapture() that races with this startup) leaves the poll
      // setInterval running and the canvas attached to document.body.
      await this.stopNativeCapture();
      throw enrichedError;
    });

    // Check if stopNativeCapture() was called during the first-frame await
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!this.nativeCaptureUnlisten) {
      console.log(LOG, 'native capture: aborted — stopNativeCapture called during startup');
      return;
    }

    // ── Publish track AFTER first frame confirms pipeline is live ──
    // Wrap in try/catch: if publishTrack throws, the polling interval is already
    // running and must be stopped to avoid an orphaned 60Hz IPC loop.
    try {
      await measureStartupJsObservedCadenceForRetry();
    } catch (err) {
      const diagnostics = await this.captureWindowsNativeDiagnosticsSnapshot();
      if (diagnostics) {
        this.attachWindowsNativeCaptureDiagnostics(diagnostics);
      }
      this.markNativeCaptureFailure(err instanceof Error ? err.message : String(err));
      await this.stopNativeCapture();
      throw err;
    }

    if (!nativeI420StreamUrl) {
      startSteadyNativePoll();
    }
    startNativeKeepalive();
    if (DEBUG_CAPTURE)
      console.log(
        LOG,
        'native capture: steady transport loop started, timestamp:',
        performance.now(),
        'interval_ms:',
        POLL_INTERVAL_MS,
        'stream:',
        Boolean(nativeI420StreamUrl),
      );
    if (DEBUG_CAPTURE)
      console.log(LOG, 'native capture: about to call publishTrack, timestamp:', performance.now());
    let publication;
    try {
      this.stopAllInactiveVideoTransceivers();
      // Release the preserved transceiver reference so livekit-fix can find
      // and reuse it via getTransceivers() inside publishTrack below.
      this.screenShareTransceiverForReuse = null;
      this.markNativeCaptureLeakStage('publish_track_start');
      this.noteShareLeakPublishStart();
      publication = await this.room.localParticipant.publishTrack(videoTrack, {
        ...buildNativeScreenSharePublishOptions(pubOpts),
        name: 'native-screen-share',
        source: Track.Source.ScreenShare,
        stream: Track.Source.ScreenShare,
      });
    } catch (err) {
      this.markNativeCaptureFailure(err instanceof Error ? err.message : String(err));
      await this.stopNativeCapture();
      throw err;
    }
    if (DEBUG_CAPTURE)
      console.log(LOG, 'native capture: publishTrack completed, timestamp:', performance.now());
    this.nativeCapturePublication = publication;
    this.captureShareLeakPublishDiagnostics();
    if (this.nativeCaptureLeakSession) {
      this.nativeCaptureLeakSession.activeRaw = await this.captureRawShareLeakMemorySnapshot();
    }
    this.markNativeCaptureLeakStage('publish_track_done');
    this.adaptiveState = {
      currentTier: 'full',
      consecutiveLossPolls: 0,
      consecutiveRecoveryPolls: 0,
      consecutiveBandwidthPolls: 0,
      basePreset: this.currentQuality,
    };
    this.postPublishRetryTimeout = setTimeout(() => {
      this.postPublishRetryTimeout = null;
      this.applyPostPublishTuning();
    }, 100);
    this.startScreenShareStatsPolling();
    this.markNativeCaptureLeakStage('stats_polling_start');

    console.log(
      LOG,
      `native capture bridge started (publish_fps=${targetFps}, bridge_fps=${bridgeTransportFps})`,
    );
  }

  /**
   * Switch the Rust capture source without touching the LiveKit publication.
   *
   * Instead of creating a new generator and calling replaceTrack (which doesn't
   * trigger a keyframe on remote decoders), we write new frames directly into
   * the SAME MediaStreamTrackGenerator that startNativeCapture created.  The
   * encoder sees new content on the same track, naturally emits a keyframe when
   * the content / resolution changes, and all subscribers (including native Rust
   * viewers on Linux) decode the new source without any TrackUnpublished /
   * TrackPublished cycle.
   *
   * Caller must call screen_share_stop + screen_share_start_source before this.
   */
  async replaceNativeCaptureSource(): Promise<void> {
    if (!this.room) throw new Error('not connected to a room');
    if (!this.nativeCapturePublication)
      throw new Error('replaceNativeCaptureSource: no active publication');
    const tw = this.nativeCaptureTrackWriter;
    if (!tw)
      throw new Error('replaceNativeCaptureSource: no active track writer — generator path only');

    console.log(LOG, '[replace-source] reusing existing generator — swapping Rust capture source');

    // Stop old polling loop (keeps publication + generator alive).
    if (this.nativeCapturePollInterval !== null) {
      clearTimeout(this.nativeCapturePollInterval);
      this.nativeCapturePollInterval = null;
    }
    this.nativeCaptureEarlyFrames = [];
    this.nativeCapturePollLastSeq = 0;
    this.nativeCaptureUnlisten = () => {
      /* no-op */
    };
    this.releaseNativeCaptureDecodedCache();

    // Build a new frame handler that writes into the SAME writer.
    let frameCount = 0;
    let frameWorkInFlight = false;
    let pendingFrame: { frame: string; width: number; height: number } | null = null;
    let firstFrameResolve: (() => void) | null = null;
    const firstFramePromise = new Promise<void>((resolve) => {
      firstFrameResolve = resolve;
    });

    const decodeBase64 = async (b64: string): Promise<ArrayBuffer> => {
      const resp = await fetch(`data:application/octet-stream;base64,${b64}`);
      return resp.arrayBuffer();
    };

    const resolveFirstFrame = () => {
      if (firstFrameResolve) {
        firstFrameResolve();
        firstFrameResolve = null;
      }
    };

    const processNextPendingFrame = () => {
      const next = pendingFrame;
      pendingFrame = null;
      if (next) {
        handleFrame(next);
      }
    };

    const handleFrame = (payload: { frame: string; width: number; height: number }) => {
      if (frameWorkInFlight) {
        if (this.nativeCaptureLeakSession) {
          this.nativeCaptureLeakSession.summary.counters.coalescedFrames++;
        }
        pendingFrame = payload;
        return;
      }
      frameWorkInFlight = true;
      const { frame, width, height } = payload;
      const decodeStartedAt = performance.now();
      decodeBase64(frame)
        .then((buf) => {
          const blob = new Blob([buf], { type: 'image/jpeg' });
          return createImageBitmap(blob, { resizeWidth: width, resizeHeight: height });
        })
        .then((bitmap) => {
          this.recordNativeBridgeDecode(performance.now() - decodeStartedAt);
          this.replaceNativeCaptureDecodedCache(bitmap, width, height);
          const vf = new VideoFrame(bitmap, {
            timestamp: performance.now() * 1000,
          });
          let writePromise: Promise<void>;
          const writeStartedAt = performance.now();
          try {
            writePromise = Promise.resolve(tw.write(vf));
          } catch (err) {
            vf.close();
            throw err;
          }
          frameCount++;
          if (frameCount === 1) {
            console.log(
              LOG,
              `[replace-source] first frame queued to existing generator (${width}x${height})`,
            );
            resolveFirstFrame();
          }
          if (DEBUG_CAPTURE && (frameCount === 1 || frameCount % 60 === 0)) {
            console.log(
              LOG,
              `[replace-source] queued VideoFrame #${frameCount} (${width}x${height})`,
            );
          }
          writePromise
            .then(() => {
              vf.close();
              this.recordNativeBridgeWrite(performance.now() - writeStartedAt, 'generator');
              frameWorkInFlight = false;
              processNextPendingFrame();
            })
            .catch(() => {
              vf.close();
              frameWorkInFlight = false;
              processNextPendingFrame();
            });
        })
        .catch((err) => {
          if (frameCount === 0)
            console.warn(LOG, '[replace-source] first frame decode failed:', err);
          frameWorkInFlight = false;
          processNextPendingFrame();
        });
    };

    this.nativeCaptureFrameHandler = handleFrame;

    // ── Start new polling loop for the new Rust source ──
    await this.prepareWindowsNativeCapturePublishOptions();
    const targetFps =
      this.currentPublishOptions.screenShareEncoding.maxFramerate ||
      windowsNativeCapturePreset(this.currentQuality).maxFramerate ||
      30;
    const bridgeTransportFps = targetFps;
    const POLL_INTERVAL_MS = Math.max(16, Math.round(1000 / Math.max(1, bridgeTransportFps)));
    let pollInFlight = false;
    const scheduleNextPoll = () => {
      if (!this.nativeCaptureUnlisten || this.nativeCapturePollInterval !== null) return;
      this.nativeCapturePollInterval = setTimeout(() => {
        this.nativeCapturePollInterval = null;
        void pollOnce();
      }, POLL_INTERVAL_MS);
    };
    const pollOnce = async () => {
      if (!this.nativeCaptureUnlisten) return;
      if (pollInFlight) {
        if (this.nativeCaptureLeakSession) {
          this.nativeCaptureLeakSession.summary.counters.overlappingPollSkips++;
        }
        scheduleNextPoll();
        return;
      }
      if (frameWorkInFlight) {
        if (this.nativeCaptureLeakSession) {
          this.nativeCaptureLeakSession.summary.counters.skippedPollsFrameWorkInFlight++;
        }
        scheduleNextPoll();
        return;
      }
      pollInFlight = true;
      try {
        const result = await invoke<{
          frame: string;
          width: number;
          height: number;
          seq: number;
        } | null>('screen_share_poll_frame');
        if (result && result.seq > this.nativeCapturePollLastSeq) {
          this.nativeCapturePollLastSeq = result.seq;
          handleFrame({ frame: result.frame, width: result.width, height: result.height });
        }
      } catch {
        /* capture may have stopped */
      } finally {
        pollInFlight = false;
        scheduleNextPoll();
      }
    };
    scheduleNextPoll();

    // ── Wait for first frame (5s timeout) ──
    const FIRST_FRAME_TIMEOUT_MS = 2000;
    await Promise.race([
      firstFramePromise,
      new Promise<void>((_, reject) =>
        setTimeout(
          () => reject(new Error('[replace-source] first frame timeout (2s)')),
          FIRST_FRAME_TIMEOUT_MS,
        ),
      ),
    ]).catch((err) => {
      if (this.nativeCapturePollInterval !== null) {
        clearTimeout(this.nativeCapturePollInterval);
        this.nativeCapturePollInterval = null;
      }
      this.releaseNativeCaptureDecodedCache();
      this.nativeCaptureFrameHandler = null;
      this.nativeCaptureUnlisten = null;
      console.warn(
        LOG,
        '[replace-source] aborting:',
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    });

    console.log(
      LOG,
      '[replace-source] source replaced — new frames flowing through existing generator',
    );
  }

  /**
   * Stop the native capture bridge: unpublish the screen share track,
   * stop listening for Tauri events, and clean up the canvas.
   */
  async stopNativeCapture(): Promise<void> {
    this.cancelScreenShareRecovery();
    const leakSession = this.nativeCaptureLeakSession;
    if (leakSession && leakSession.stopRequestedAtMs === null) {
      leakSession.stopRequestedAtMs = Date.now();
      leakSession.activeRaw = await this.captureRawShareLeakMemorySnapshot();
      this.markNativeCaptureLeakStage('share_stop_requested');
    }

    // Stop the polling loop
    if (this.nativeCapturePollInterval !== null) {
      clearTimeout(this.nativeCapturePollInterval);
      this.nativeCapturePollInterval = null;
    }
    if (this.nativeCaptureKeepaliveInterval !== null) {
      clearInterval(this.nativeCaptureKeepaliveInterval);
      this.nativeCaptureKeepaliveInterval = null;
    }
    if (this.nativeCaptureFailureUnlisten) {
      this.nativeCaptureFailureUnlisten();
      this.nativeCaptureFailureUnlisten = null;
    }
    this.nativeCaptureFailureReason = null;
    this.nativeCaptureFailureReject = null;
    this.nativeCaptureFailureListenerPromise = null;
    if (leakSession) {
      // Self-verification, not dead code: cleanupFlags exists so the share-leak
      // diagnostic reflects what actually happened, not an assumption. This reads
      // as always-true today, but stays live so a future edit to the cleanup
      // logic above (an early return, a reordered step) can't silently make the
      // diagnostic lie.
      leakSession.summary.cleanupFlags.pollIntervalCleared =
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        this.nativeCapturePollInterval === null;
    }

    // Clear the no-op marker
    this.nativeCaptureUnlisten = null;

    // Clear handler ref, buffered frames, and track writer
    this.nativeCaptureFrameHandler = null;
    this.nativeCaptureEarlyFrames = [];
    this.nativeCapturePollLastSeq = 0;
    this.nativeCaptureTrackWriter = null;
    this.nativeCaptureI420Unavailable = false;
    this.releaseNativeCaptureDecodedCache();
    this.nativeBridgeCadenceStats = null;
    this.nativeBridgeReportBaseline = null;
    if (leakSession) {
      // Self-verification, not dead code — see the pollIntervalCleared comment above.
      leakSession.summary.cleanupFlags.frameHandlerCleared =
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        this.nativeCaptureFrameHandler === null;
      leakSession.summary.cleanupFlags.earlyFramesCleared =
        this.nativeCaptureEarlyFrames.length === 0;
    }

    // Unpublish the track from LiveKit. Null the reference eagerly (before the
    // async unpublish) so a concurrent stop call sees null and skips double-unpublish.
    const pub = this.nativeCapturePublication;
    this.nativeCapturePublication = null;
    if (leakSession) {
      // Self-verification, not dead code — see the pollIntervalCleared comment above.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      leakSession.summary.cleanupFlags.publicationCleared = this.nativeCapturePublication === null;
    }
    if (pub && this.room) {
      const track = pub.track?.mediaStreamTrack;
      // Capture the transceiver BEFORE unpublishing. After unpublish the sender's
      // track is detached, making the transceiver hard to identify. We need to stop
      // it explicitly afterwards to clear its MID from Chrome's active RTP extension
      // ID namespace — without this the next publish collides (ERROR_CONTENT:
      // "RTP extension ID reassignment not supported").
      const peerConnection = this.getPublisherPeerConnection();
      const screenShareTransceiver =
        track && peerConnection
          ? (peerConnection.getTransceivers().find((t) => t.sender.track === track) ?? null)
          : null;

      if (track) {
        if (leakSession) {
          leakSession.summary.cleanupFlags.unpublishAttempted = true;
        }
        try {
          await this.room.localParticipant.unpublishTrack(track);
          if (leakSession) {
            leakSession.summary.cleanupFlags.unpublishSucceeded = true;
          }
        } catch {
          /* best-effort */
        }
        this.markNativeCaptureLeakStage('unpublish_done');
        track.stop();
        if (leakSession) {
          leakSession.summary.cleanupFlags.trackStopped = true;
        }
        this.markNativeCaptureLeakStage('track_stopped');
      }

      // Preserve the inactive transceiver for the next session to reuse (same
      // MID). Do NOT call .stop() here: stopping requires a completed SDP
      // renegotiation before Chrome frees the MID from its extension ID map.
      // If a new m-section is added before that renegotiation completes, Chrome
      // throws "RTP extension ID reassignment not supported". By keeping the
      // transceiver at direction='inactive', livekit-fix can reuse the same MID
      // in the next publish, completely sidestepping the collision.
      if (screenShareTransceiver) {
        this.screenShareTransceiverForReuse = screenShareTransceiver;
      }
    }

    // Remove DOM-attached canvas (captureStream fallback)
    if (this.nativeCaptureCanvas) {
      this.nativeCaptureCanvas.remove();
      this.nativeCaptureCanvas = null;
    }
    if (leakSession) {
      // Self-verification, not dead code — see the pollIntervalCleared comment above.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      leakSession.summary.cleanupFlags.canvasRemoved = this.nativeCaptureCanvas === null;
    }

    console.log(LOG, 'native capture bridge stopped');
    await this.finalizeNativeCaptureLeakSession();
  }

  /** Whether the module is currently connected. */
  get isConnected(): boolean {
    return this.room !== null && !this.disposed;
  }
}
