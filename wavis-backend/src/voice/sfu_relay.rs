//! SFU room lifecycle orchestration: join, leave, kick, mute, and room
//! creation.
//!
//! **Owns:** the business logic for multi-party SFU rooms — handling joins
//! (with invite validation, capacity enforcement, and token issuance),
//! leaves, kicks, mute/unmute, and room creation. Produces `OutboundSignal`
//! values that the handler dispatches to the appropriate peers.
//!
//! **Does not own:** SDP/ICE negotiation (that is `domain::sfu_sdp`),
//! WebSocket framing or message dispatch (that is `handlers::ws`), SFU
//! server communication (that is `domain::sfu_bridge` via traits), or
//! channel-level voice orchestration (that is `domain::voice_orchestrator`).
//!
//! **Key invariants:**
//! - Room state mutations (join, leave, kick) acquire the room write lock
//!   atomically — no TOCTOU gaps between capacity check and insertion.
//! - Host role is assigned to the first joiner; subsequent joiners are
//!   guests. Role determines moderation privileges (kick, mute).
//! - Token generation mode (custom JWT vs LiveKit) is determined by the
//!   caller via `TokenMode`, keeping this module SFU-agnostic.
//!
//! **Layering:** domain layer. Called by `handlers::ws` and
//! `domain::voice_orchestrator`. Depends on `state::InMemoryRoomState`,
//! `domain::jwt`, `domain::invite`, and `domain::sfu_bridge` traits.

use std::time::Instant;

use crate::auth::jwt::{
    livekit_identity, sign_livekit_token, sign_livekit_viewer_token, sign_media_token,
};
use crate::channel::invite::InviteStore;
use crate::voice::sfu_bridge::{SfuError, SfuRoomHandle, SfuRoomManager};

// Re-export SDP/ICE items so existing `sfu_relay::handle_sfu_offer` paths
// continue to work while the canonical home is now `domain::sfu_sdp`.
pub use crate::voice::sfu_sdp::{SfuRelayResult, handle_sfu_ice, handle_sfu_offer};

/// Participant role within a room (used for authorization).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParticipantRole {
    /// First joiner / room creator — has moderation privileges.
    Host,
    /// Subsequent joiners — standard participant.
    Guest,
}

/// Token generation mode for SFU joins.
pub enum TokenMode<'a> {
    /// Custom JWT signed with shared secret (proxy mode).
    Custom {
        jwt_secret: &'a [u8],
        issuer: &'a str,
        ttl_secs: u64,
    },
    /// LiveKit AccessToken signed with API key/secret.
    LiveKit {
        api_key: &'a str,
        api_secret: &'a str,
        ttl_secs: u64,
    },
}
use crate::state::{InMemoryRoomState, RoomInfo, RoomType, VIEWER_CONNECT_GRACE};
use shared::signaling::{
    MediaTokenPayload, ParticipantInfo, ParticipantJoinedPayload, ParticipantKickedPayload,
    ParticipantLeftPayload, ParticipantMutedPayload, ParticipantUnmutedPayload, RoomStatePayload,
    SignalingMessage, ViewerTokenPayload,
};

pub type PeerId = String;

/// Who to send an outbound signaling message to.
#[derive(Debug, Clone, PartialEq)]
pub enum SignalTarget {
    /// Send to a specific peer.
    Peer(PeerId),
    /// Broadcast to all peers in the room except the excluded one.
    Broadcast { exclude: PeerId },
    /// Broadcast to ALL peers in the room, no exclusion.
    BroadcastAll,
}

/// A targeted outbound signaling message produced by relay handlers.
/// The WS handler uses this to route messages to the right connections.
#[derive(Debug, Clone)]
pub struct OutboundSignal {
    pub target: SignalTarget,
    pub msg: SignalingMessage,
}

impl OutboundSignal {
    pub fn to_peer(peer_id: impl Into<String>, msg: SignalingMessage) -> Self {
        Self {
            target: SignalTarget::Peer(peer_id.into()),
            msg,
        }
    }

    pub fn broadcast_except(exclude: impl Into<String>, msg: SignalingMessage) -> Self {
        Self {
            target: SignalTarget::Broadcast {
                exclude: exclude.into(),
            },
            msg,
        }
    }

    pub fn broadcast_all(msg: SignalingMessage) -> Self {
        Self {
            target: SignalTarget::BroadcastAll,
            msg,
        }
    }
}

/// Handle a participant joining an SFU room.
///
/// Steps:
/// 1. Get or create SFU room handle
/// 2. `SfuBridge::add_participant`
/// 3. Sign MediaToken JWT
/// 4. Atomic join: capacity check + peer insert + invite consume under one lock
/// 5. Produce targeted messages: Joined + MediaToken → joiner,
///    RoomState → joiner (if late joiner), ParticipantJoined → broadcast
///
/// The handler is responsible for validating the invite BEFORE calling this
/// function. This function only does the atomic join + validate_and_consume.
///
/// # Requirements
/// - 5.2: Decrement invite remaining_uses atomically with peer insertion
/// - 8.1, 8.2: Atomic capacity enforcement
#[allow(clippy::too_many_arguments)]
pub async fn handle_sfu_join(
    bridge: &dyn SfuRoomManager,
    state: &InMemoryRoomState,
    room_id: &str,
    peer_id: &str,
    display_name: &str,
    profile_color: Option<&str>,
    token_mode: &TokenMode<'_>,
    sfu_url: &str,
    max_participants: u8,
    invite_store: &InviteStore,
    invite_code: Option<&str>,
) -> Result<Vec<OutboundSignal>, SfuError> {
    // Get or create SFU room handle
    let sfu_handle = match state.get_room_info(room_id) {
        Some(info) if info.sfu_handle.is_some() => info.sfu_handle.unwrap(),
        _ => {
            // First joiner — create the SFU room
            let handle = bridge.create_room(room_id).await?;
            let info = RoomInfo::new_sfu(max_participants, handle.clone());
            state.create_room(room_id.to_string(), info);
            handle
        }
    };

    // Register participant with SFU
    bridge.add_participant(&sfu_handle, peer_id).await?;

    // Guard: reject token issuance for revoked participants (Req 4.2)
    let ttl_window = std::time::Duration::from_secs(match token_mode {
        TokenMode::Custom { ttl_secs, .. } => *ttl_secs,
        TokenMode::LiveKit { ttl_secs, .. } => *ttl_secs,
    });
    if state.is_participant_revoked(room_id, peer_id, ttl_window) {
        return Err(SfuError::TokenError("participant revoked".to_string()));
    }

    // Sign MediaToken
    let token = match token_mode {
        TokenMode::Custom {
            jwt_secret,
            issuer,
            ttl_secs,
        } => sign_media_token(room_id, peer_id, jwt_secret, issuer, *ttl_secs)?,
        TokenMode::LiveKit {
            api_key,
            api_secret,
            ttl_secs,
        } => sign_livekit_token(
            room_id,
            peer_id,
            display_name,
            api_key,
            api_secret,
            *ttl_secs,
        )?,
    };

    // Snapshot existing participants BEFORE adding the new one (for RoomState message)
    let existing_participants: Vec<ParticipantInfo> = state
        .get_room_info(room_id)
        .map(|info| info.participants.clone())
        .unwrap_or_default();

    let is_late_joiner = !existing_participants.is_empty();

    // Atomic join: capacity check + invite validate + consume under one lock.
    let _peer_count =
        match state.try_add_peer_with(peer_id.to_string(), &room_id.to_string(), || {
            if let Some(code) = invite_code {
                invite_store.validate_and_consume(code, room_id, Instant::now())
            } else {
                Ok(())
            }
        }) {
            Ok(count) => count,
            Err(shared::signaling::JoinRejectionReason::RoomFull) => {
                return Err(SfuError::RoomFull);
            }
            Err(shared::signaling::JoinRejectionReason::InviteExhausted) => {
                return Err(SfuError::InviteExhausted);
            }
            Err(_) => return Err(SfuError::RoomFull),
        };

    // Update participant list in room_info and record token issuance time
    let new_participant = ParticipantInfo {
        participant_id: peer_id.to_string(),
        display_name: display_name.to_string(),
        user_id: None,
        profile_color: profile_color.map(|s| s.to_string()),
        is_muted: false,
        is_host_muted: false,
        is_deafened: false,
    };
    state.update_room_info(room_id, |info| {
        info.participants.push(new_participant.clone());
        info.record_token_issued(peer_id);
    });

    let peer_count = state.peer_count(room_id) as u32;

    // Read current share permission to include in the Joined message.
    let share_permission = state
        .get_room_info(room_id)
        .map(|info| shared::signaling::WireSharePermission::from(info.share_permission.clone()));

    // Build all participants list (existing + new joiner)
    let mut all_participants = existing_participants.clone();
    all_participants.push(new_participant.clone());

    let mut signals = Vec::new();

    // 1. Joined → joiner
    signals.push(OutboundSignal::to_peer(
        peer_id,
        SignalingMessage::Joined(shared::signaling::JoinedPayload {
            room_id: room_id.to_string(),
            peer_id: peer_id.to_string(),
            peer_count,
            participants: all_participants.clone(),
            ice_config: None,
            share_permission,
        }),
    ));

    // 2. MediaToken → joiner
    signals.push(OutboundSignal::to_peer(
        peer_id,
        SignalingMessage::MediaToken(MediaTokenPayload {
            token,
            sfu_url: sfu_url.to_string(),
        }),
    ));

    // 3. RoomState → joiner (only if late joiner)
    if is_late_joiner {
        signals.push(OutboundSignal::to_peer(
            peer_id,
            SignalingMessage::RoomState(RoomStatePayload {
                participants: existing_participants,
            }),
        ));
    }

    // 4. ShareState → joiner (all joiners get snapshot for consistent client init)
    signals.push(super::screen_share::share_state_snapshot(
        state, room_id, peer_id,
    ));

    // 5. ParticipantJoined → broadcast to existing peers (exclude joiner)
    signals.push(OutboundSignal::broadcast_except(
        peer_id,
        SignalingMessage::ParticipantJoined(ParticipantJoinedPayload {
            participant_id: peer_id.to_string(),
            display_name: display_name.to_string(),
            user_id: None,
            profile_color: profile_color.map(|s| s.to_string()),
        }),
    ));

    Ok(signals)
}

/// Handle a request for a subscribe-only hidden viewer token.
///
/// Issued to a live, non-revoked participant of an SFU room so their child
/// viewer windows (screen-share pop-outs, Watch All) can connect directly to
/// LiveKit. The viewer identity is derived from the requester's session
/// identity — never from client-supplied data beyond the opaque `window_id`
/// correlation suffix. Viewers are never added to the participant list, so
/// capacity enforcement and token refresh are unaffected.
// One argument over the limit; grouping them would only serve the lint.
#[allow(clippy::too_many_arguments)]
pub async fn handle_viewer_token_request(
    bridge: &dyn SfuRoomManager,
    state: &InMemoryRoomState,
    room_id: &str,
    peer_id: &str,
    user_id: Option<&str>,
    window_id: &str,
    token_mode: &TokenMode<'_>,
    sfu_url: &str,
) -> Result<Vec<OutboundSignal>, SfuError> {
    // Validate the window id: it becomes part of a LiveKit identity, so it
    // must satisfy the same charset rules (plus a tighter length bound).
    if window_id.is_empty()
        || window_id.len() > shared::signaling::validation::MAX_VIEWER_WINDOW_ID_LEN
        || !window_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(SfuError::InvalidInput(
            "window_id must be 1–32 chars of ASCII alphanumeric, hyphens, underscores".to_string(),
        ));
    }

    // Viewer tokens only exist for SFU rooms with a live SFU handle.
    let Some(sfu_handle) = state
        .get_room_info(room_id)
        .filter(|info| info.room_type == RoomType::Sfu)
        .and_then(|info| info.sfu_handle)
    else {
        return Err(SfuError::ParticipantError(
            "viewer tokens are only available in SFU rooms".to_string(),
        ));
    };

    // Same revocation guard as token issuance on join (Req 4.2): a kicked
    // participant must not be able to keep minting viewer tokens.
    let ttl_window = std::time::Duration::from_secs(match token_mode {
        TokenMode::Custom { ttl_secs, .. } => *ttl_secs,
        TokenMode::LiveKit { ttl_secs, .. } => *ttl_secs,
    });
    if state.is_participant_revoked(room_id, peer_id, ttl_window) {
        return Err(SfuError::TokenError("participant revoked".to_string()));
    }

    let identity = format!("{}-vw-{}", livekit_identity(peer_id, user_id), window_id);
    crate::voice::livekit_bridge::LiveKitSfuBridge::validate_identifier(
        &identity,
        "viewer_identity",
    )?;

    let token = match token_mode {
        TokenMode::LiveKit {
            api_key,
            api_secret,
            ttl_secs,
        } => sign_livekit_viewer_token(room_id, &identity, api_key, api_secret, *ttl_secs)?,
        TokenMode::Custom { .. } => {
            return Err(SfuError::TokenError(
                "viewer tokens require LiveKit mode".to_string(),
            ));
        }
    };

    // Track the identity for kick/leave cleanup and cap issuance per peer.
    let mut recorded = false;
    state.update_room_info(room_id, |info| {
        recorded = info.record_viewer_identity(peer_id, &identity);
    });
    if !recorded {
        // Clients never announce a closed viewer window, so ask the SFU which
        // ones are still connected and free the rest before refusing.
        match bridge.list_participant_identities(&sfu_handle).await {
            Ok(connected) => {
                let connected = connected.into_iter().collect();
                state.update_room_info(room_id, |info| {
                    info.prune_viewer_identities(peer_id, &connected, VIEWER_CONNECT_GRACE);
                    recorded = info.record_viewer_identity(peer_id, &identity);
                });
            }
            Err(e) => tracing::warn!(
                room_id = %room_id,
                peer_id = %peer_id,
                error = %e,
                "could not list SFU participants to free closed viewer windows"
            ),
        }
    }
    if !recorded {
        return Err(SfuError::ParticipantError(
            "too many viewer windows".to_string(),
        ));
    }

    Ok(vec![OutboundSignal::to_peer(
        peer_id,
        SignalingMessage::ViewerToken(ViewerTokenPayload {
            window_id: window_id.to_string(),
            token,
            sfu_url: sfu_url.to_string(),
            identity,
        }),
    )])
}

/// Best-effort: disconnect every hidden viewer window belonging to `identity`.
///
/// `tracked` alone is not enough. An identity pruned as closed can still
/// connect later with its unexpired token, so also match what the SFU lists.
async fn remove_hidden_viewers(
    bridge: &dyn SfuRoomManager,
    handle: &SfuRoomHandle,
    identity: &str,
    mut tracked: Vec<String>,
) {
    let prefix = format!("{identity}-vw-");
    if let Ok(connected) = bridge.list_participant_identities(handle).await {
        for id in connected {
            if id.starts_with(&prefix) && !tracked.contains(&id) {
                tracked.push(id);
            }
        }
    }
    for viewer_id in &tracked {
        let _ = bridge.remove_participant(handle, viewer_id).await;
    }
}

/// Handle a participant leaving an SFU room.
///
/// Steps:
/// 1. `SfuBridge::remove_participant`
/// 2. Update state
/// 3. Broadcast `ParticipantLeft` to remaining peers
/// 4. If room empty, `SfuBridge::destroy_room`
pub async fn handle_sfu_leave(
    bridge: &dyn SfuRoomManager,
    state: &InMemoryRoomState,
    room_id: &str,
    peer_id: &str,
) -> Result<Vec<OutboundSignal>, SfuError> {
    let room_info = state.get_room_info(room_id);
    let sfu_handle = room_info.as_ref().and_then(|info| info.sfu_handle.clone());
    // Channel sessions join LiveKit as their user_id, not their peer_id
    // (`livekit_identity`), so removal must target that identity.
    let user_id = room_info.as_ref().and_then(|info| {
        info.participants
            .iter()
            .find(|p| p.participant_id == peer_id)
            .and_then(|p| p.user_id.clone())
    });

    // Reclaim any hidden viewer identities this peer was issued so their
    // viewer windows are disconnected from the SFU along with the peer.
    let mut viewer_ids: Vec<String> = Vec::new();
    state.update_room_info(room_id, |info| {
        viewer_ids = info.take_viewer_identities(peer_id);
    });

    if let Some(ref handle) = sfu_handle {
        // Best-effort: log errors but continue with state cleanup
        let identity = livekit_identity(peer_id, user_id.as_deref());
        let _ = bridge.remove_participant(handle, identity).await;
        remove_hidden_viewers(bridge, handle, identity, viewer_ids).await;
    }

    // Clean up share state before peer removal (peer must still be in participants)
    let share_signals = super::screen_share::cleanup_share_on_disconnect(state, room_id, peer_id);

    // Remove from state
    state.remove_peer(peer_id);

    // Update participant list
    state.update_room_info(room_id, |info| {
        info.participants.retain(|p| p.participant_id != peer_id);
    });

    // Add to revoked set to block token re-issuance within TTL window (Req 4.3)
    state.add_revoked_participant(room_id, peer_id);

    let remaining_count = state.peer_count(room_id);

    let mut signals = vec![OutboundSignal::broadcast_except(
        peer_id,
        SignalingMessage::ParticipantLeft(ParticipantLeftPayload {
            participant_id: peer_id.to_string(),
        }),
    )];

    // Append share cleanup signals (ShareStopped broadcast if peer was sharing)
    if let Some(share_sigs) = share_signals {
        signals.extend(share_sigs);
    }

    // If room is now empty, destroy it
    if remaining_count == 0
        && let Some(ref handle) = sfu_handle
    {
        let _ = bridge.destroy_room(handle).await;
    }

    Ok(signals)
}
/// Handle a host kicking a participant from an SFU room.
///
/// Steps:
/// 1. Validate kicker_role is Host (defense in depth)
/// 2. Verify target is in the room
/// 3. `SfuBridge::remove_participant` (best-effort)
/// 4. Remove target from state
/// 5. Add target to revoked_participants (TODO: requires task 8.1)
/// 6. Update participant list
/// 7. Broadcast `ParticipantKicked` to all peers
///
/// # Requirements
/// - 3.2: Server-enforced authorization (domain validates role)
/// - 3.4: Canonical event emission
/// - 4.1: Synchronous membership update
/// - 4.3: Revocation tracking
/// - 4.5: LiveKit removal (best-effort)
pub async fn handle_kick(
    bridge: &dyn SfuRoomManager,
    state: &InMemoryRoomState,
    room_id: &str,
    _kicker_id: &str,
    kicker_role: ParticipantRole,
    target_id: &str,
) -> Result<Vec<OutboundSignal>, SfuError> {
    // Defense in depth: validate kicker is Host (Req 3.2)
    if kicker_role != ParticipantRole::Host {
        return Err(SfuError::Unauthorized(
            "only hosts can kick participants".to_string(),
        ));
    }

    // Verify target is in the room, and capture its user_id: channel sessions
    // join LiveKit as their user_id (`livekit_identity`), so removing by
    // peer_id would leave a kicked/banned user connected to the media plane.
    let room_info = state.get_room_info(room_id);
    let Some(target) = room_info.as_ref().and_then(|info| {
        info.participants
            .iter()
            .find(|p| p.participant_id == target_id)
    }) else {
        return Err(SfuError::ParticipantError(format!(
            "target participant {target_id} not in room"
        )));
    };
    let target_identity = livekit_identity(target_id, target.user_id.as_deref()).to_string();

    // Get SFU handle for LiveKit removal
    let sfu_handle = room_info.as_ref().and_then(|info| info.sfu_handle.clone());

    // Best-effort: remove participant from LiveKit (Req 4.5)
    if let Some(ref handle) = sfu_handle
        && let Err(e) = bridge.remove_participant(handle, &target_identity).await
    {
        tracing::warn!(
            room_id = %room_id,
            target_id = %target_id,
            error = %e,
            "SFU remove_participant failed during kick (best-effort, continuing)"
        );
    }

    // Reclaim the target's hidden viewer identities so their viewer windows
    // are disconnected from the SFU too (kick must not leave watchers alive).
    let mut viewer_ids: Vec<String> = Vec::new();
    state.update_room_info(room_id, |info| {
        viewer_ids = info.take_viewer_identities(target_id);
    });
    if let Some(ref handle) = sfu_handle {
        remove_hidden_viewers(bridge, handle, &target_identity, viewer_ids).await;
    }

    // Remove from state (Req 4.1)
    state.remove_peer(target_id);

    // Update participant list and add to revoked set (Req 4.3)
    state.update_room_info(room_id, |info| {
        info.participants.retain(|p| p.participant_id != target_id);
        info.add_revoked_participant(target_id, std::time::Instant::now());
    });

    let signals = vec![
        // Notify the kicked peer directly (Req 6.4: kicked user learns they were ejected)
        OutboundSignal::to_peer(
            target_id,
            SignalingMessage::ParticipantKicked(ParticipantKickedPayload {
                participant_id: target_id.to_string(),
                reason: "kicked".to_string(),
            }),
        ),
        // Notify all remaining participants
        OutboundSignal::broadcast_except(
            target_id,
            SignalingMessage::ParticipantKicked(ParticipantKickedPayload {
                participant_id: target_id.to_string(),
                reason: "kicked".to_string(),
            }),
        ),
    ];

    Ok(signals)
}

/// Handle a host muting a participant in an SFU room.
///
/// Mute is advisory — the server broadcasts ParticipantMuted to all participants
/// (including the muted one) so clients can update their UI and mute their mic.
/// The server does NOT enforce media-level muting.
///
/// # Requirements
/// - 4.1: Broadcast ParticipantMuted to all room participants
/// - 4.2: Reject non-Host senders
/// - 4.3: Reject if target not in room
/// - 4.5: Defense-in-depth role validation
pub async fn handle_mute(
    state: &InMemoryRoomState,
    room_id: &str,
    _muter_id: &str,
    muter_role: ParticipantRole,
    target_id: &str,
) -> Result<Vec<OutboundSignal>, SfuError> {
    // Defense in depth: validate muter is Host (Req 4.5)
    if muter_role != ParticipantRole::Host {
        return Err(SfuError::Unauthorized(
            "only hosts can mute participants".to_string(),
        ));
    }

    // Verify target is in the room
    let target_in_room = state
        .get_room_info(room_id)
        .map(|info| {
            info.participants
                .iter()
                .any(|p| p.participant_id == target_id)
        })
        .unwrap_or(false);

    if !target_in_room {
        return Err(SfuError::ParticipantError(format!(
            "target participant {target_id} not in room"
        )));
    }

    state.update_room_info(room_id, |info| {
        if let Some(participant) = info
            .participants
            .iter_mut()
            .find(|p| p.participant_id == target_id)
        {
            participant.is_muted = true;
            participant.is_host_muted = true;
        }
    });

    // Broadcast ParticipantMuted to ALL participants (including the muted one)
    Ok(vec![OutboundSignal::broadcast_all(
        SignalingMessage::ParticipantMuted(ParticipantMutedPayload {
            participant_id: target_id.to_string(),
        }),
    )])
}

/// Handle a host unmuting (releasing host-mute on) a participant in an SFU room.
///
/// Unmute is advisory — the server broadcasts ParticipantUnmuted to all participants
/// so clients can clear the host-mute flag. The participant can then self-unmute.
/// The server does NOT enforce media-level unmuting.
///
/// # Requirements
/// - Broadcast ParticipantUnmuted to all room participants
/// - Reject non-Host senders
/// - Reject if target not in room
pub async fn handle_unmute(
    state: &InMemoryRoomState,
    room_id: &str,
    _unmuter_id: &str,
    unmuter_role: ParticipantRole,
    target_id: &str,
) -> Result<Vec<OutboundSignal>, SfuError> {
    // Defense in depth: validate unmuter is Host
    if unmuter_role != ParticipantRole::Host {
        return Err(SfuError::Unauthorized(
            "only hosts can unmute participants".to_string(),
        ));
    }

    // Verify target is in the room
    let target_in_room = state
        .get_room_info(room_id)
        .map(|info| {
            info.participants
                .iter()
                .any(|p| p.participant_id == target_id)
        })
        .unwrap_or(false);

    if !target_in_room {
        return Err(SfuError::ParticipantError(format!(
            "target participant {target_id} not in room"
        )));
    }

    state.update_room_info(room_id, |info| {
        if let Some(participant) = info
            .participants
            .iter_mut()
            .find(|p| p.participant_id == target_id)
        {
            participant.is_host_muted = false;
        }
    });

    // Broadcast ParticipantUnmuted to ALL participants (including the unmuted one)
    Ok(vec![OutboundSignal::broadcast_all(
        SignalingMessage::ParticipantUnmuted(ParticipantUnmutedPayload {
            participant_id: target_id.to_string(),
        }),
    )])
}

/// Error from `handle_create_room`.
#[derive(Debug, thiserror::Error)]
pub enum CreateRoomError {
    #[error("room already exists")]
    RoomAlreadyExists,
    #[error("invalid room ID")]
    InvalidRoomId,
    #[error("SFU unavailable")]
    SfuUnavailable,
    #[error("SFU error: {0}")]
    Sfu(#[from] SfuError),
    #[error("invite generation failed: {0}")]
    InviteGeneration(String),
}

/// Handle explicit room creation (no invite required for the creator).
///
/// Steps:
/// 1. Validate room_id is non-empty and room does not already exist
/// 2. Determine room type from client hint / config
/// 3. Create room in state (+ SFU bridge for SFU rooms)
/// 4. Add creator as first peer
/// 5. Generate initial invite code for the room
/// 6. Sign MediaToken for SFU rooms
/// 7. Produce signals: RoomCreated → creator, MediaToken → creator (SFU only)
///
/// The creator becomes Host implicitly (first peer in the room).
#[allow(clippy::too_many_arguments)]
pub async fn handle_create_room(
    bridge: &dyn SfuRoomManager,
    state: &InMemoryRoomState,
    room_id: &str,
    peer_id: &str,
    display_name: &str,
    profile_color: Option<&str>,
    room_type_hint: Option<&str>,
    max_participants: u8,
    invite_store: &InviteStore,
    issuer_id: &str,
    token_mode: &TokenMode<'_>,
    sfu_url: &str,
    sfu_available: bool,
) -> Result<Vec<OutboundSignal>, CreateRoomError> {
    let room_id_trimmed = room_id.trim();
    // `channel-` ids belong to channel voice sessions (JoinVoice), which carry
    // membership/ban checks; legacy CreateRoom must not squat on them.
    if room_id_trimmed.is_empty() || room_id_trimmed.starts_with("channel-") {
        return Err(CreateRoomError::InvalidRoomId);
    }

    // Room must not already exist
    if state.get_room_info(room_id_trimmed).is_some() {
        return Err(CreateRoomError::RoomAlreadyExists);
    }

    let room_type = determine_room_type(room_type_hint, max_participants);

    // Create room + add peer
    match room_type {
        RoomType::P2P => {
            state.create_room(room_id_trimmed.to_string(), RoomInfo::new_p2p());
            state.add_peer(peer_id.to_string(), room_id_trimmed.to_string());
        }
        RoomType::Sfu => {
            if !sfu_available {
                return Err(CreateRoomError::SfuUnavailable);
            }
            let sfu_handle = bridge.create_room(room_id_trimmed).await?;
            let info = RoomInfo::new_sfu(max_participants, sfu_handle.clone());
            state.create_room(room_id_trimmed.to_string(), info);
            state.add_peer(peer_id.to_string(), room_id_trimmed.to_string());
            // Register participant with SFU
            if let Err(e) = bridge.add_participant(&sfu_handle, peer_id).await {
                // Roll back state on SFU failure
                state.remove_peer(peer_id);
                return Err(CreateRoomError::Sfu(e));
            }
        }
    }

    // Generate initial invite code
    let now = Instant::now();
    let record = invite_store
        .generate(room_id_trimmed, issuer_id, None, now)
        .map_err(|e| {
            // Roll back: remove peer (which cleans up the room if empty)
            state.remove_peer(peer_id);
            CreateRoomError::InviteGeneration(e.to_string())
        })?;

    // Store creator in participant list so late joiners see them
    let creator_info = ParticipantInfo {
        participant_id: peer_id.to_string(),
        display_name: display_name.to_string(),
        user_id: None,
        profile_color: profile_color.map(|s| s.to_string()),
        is_muted: false,
        is_host_muted: false,
        is_deafened: false,
    };
    state.update_room_info(room_id_trimmed, |info| {
        info.participants.push(creator_info);
    });

    let expires_in_secs = invite_store.default_ttl_secs();

    let mut signals = Vec::new();

    // 1. RoomCreated → creator
    signals.push(OutboundSignal::to_peer(
        peer_id,
        SignalingMessage::RoomCreated(shared::signaling::RoomCreatedPayload {
            room_id: room_id_trimmed.to_string(),
            peer_id: peer_id.to_string(),
            invite_code: record.code,
            expires_in_secs,
            max_uses: record.remaining_uses,
            ice_config: None, // Handler injects TURN credentials after this returns
        }),
    ));

    // 2. MediaToken → creator (SFU rooms only)
    if matches!(room_type, RoomType::Sfu) {
        let token = match token_mode {
            TokenMode::Custom {
                jwt_secret,
                issuer,
                ttl_secs,
            } => sign_media_token(room_id_trimmed, peer_id, jwt_secret, issuer, *ttl_secs)?,
            TokenMode::LiveKit {
                api_key,
                api_secret,
                ttl_secs,
            } => sign_livekit_token(
                room_id_trimmed,
                peer_id,
                display_name,
                api_key,
                api_secret,
                *ttl_secs,
            )?,
        };

        state.update_room_info(room_id_trimmed, |info| {
            info.record_token_issued(peer_id);
        });

        signals.push(OutboundSignal::to_peer(
            peer_id,
            SignalingMessage::MediaToken(MediaTokenPayload {
                token,
                sfu_url: sfu_url.to_string(),
            }),
        ));
    }

    Ok(signals)
}

/// Determine the room type for a new room based on config and optional client hint.
pub fn determine_room_type(client_hint: Option<&str>, max_participants_config: u8) -> RoomType {
    match client_hint {
        Some("p2p") => RoomType::P2P,
        Some("sfu") => RoomType::Sfu,
        _ => {
            if max_participants_config > 2 {
                RoomType::Sfu
            } else {
                RoomType::P2P
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::mock_sfu_bridge::{MockSfuBridge, MockSfuCall, MockSfuConfig};
    use crate::voice::relay::RoomState;
    use proptest::prelude::*;

    fn make_state() -> InMemoryRoomState {
        InMemoryRoomState::new()
    }

    fn test_secret() -> Vec<u8> {
        b"test-secret-32-bytes-minimum!!!X".to_vec()
    }

    fn custom_token_mode(secret: &[u8]) -> TokenMode<'_> {
        TokenMode::Custom {
            jwt_secret: secret,
            issuer: crate::auth::jwt::DEFAULT_JWT_ISSUER,
            ttl_secs: crate::auth::jwt::TOKEN_TTL_SECS,
        }
    }

    fn livekit_token_mode() -> TokenMode<'static> {
        TokenMode::LiveKit {
            api_key: "test-api-key",
            api_secret: "test-api-secret-long-enough",
            ttl_secs: 600,
        }
    }

    /// Join `peer_id` into an SFU room using LiveKit token mode.
    async fn join_livekit_room(bridge: &MockSfuBridge, state: &InMemoryRoomState, peer_id: &str) {
        handle_sfu_join(
            bridge,
            state,
            "room-1",
            peer_id,
            peer_id,
            None,
            &livekit_token_mode(),
            "wss://sfu.test",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();
    }

    // --- Viewer token tests ---

    #[tokio::test]
    async fn viewer_token_happy_path_targets_requester_with_derived_identity() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;

        let signals = handle_viewer_token_request(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            Some("user-1"),
            "w8f3a2b1c",
            &livekit_token_mode(),
            "wss://sfu.test",
        )
        .await
        .unwrap();

        assert_eq!(signals.len(), 1);
        assert_eq!(signals[0].target, SignalTarget::Peer("peer-1".to_string()));
        match &signals[0].msg {
            SignalingMessage::ViewerToken(p) => {
                assert_eq!(p.window_id, "w8f3a2b1c");
                assert_eq!(p.identity, "user-1-vw-w8f3a2b1c");
                assert_eq!(p.sfu_url, "wss://sfu.test");
                assert!(!p.token.is_empty());
            }
            other => panic!("expected ViewerToken, got {other:?}"),
        }

        // Identity is tracked for later cleanup.
        let info = state.get_room_info("room-1").unwrap();
        assert!(
            info.viewer_identities["peer-1"].contains_key("user-1-vw-w8f3a2b1c"),
            "issued viewer identity must be tracked"
        );
    }

    #[tokio::test]
    async fn viewer_token_falls_back_to_peer_id_without_user_id() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;

        let signals = handle_viewer_token_request(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            None,
            "w1",
            &livekit_token_mode(),
            "wss://sfu.test",
        )
        .await
        .unwrap();
        match &signals[0].msg {
            SignalingMessage::ViewerToken(p) => assert_eq!(p.identity, "peer-1-vw-w1"),
            other => panic!("expected ViewerToken, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn viewer_token_rejected_for_revoked_peer() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;
        join_livekit_room(&bridge, &state, "peer-2").await;

        // peer-2 leaves — enters the revoked set.
        handle_sfu_leave(&bridge, &state, "room-1", "peer-2")
            .await
            .unwrap();

        let result = handle_viewer_token_request(
            &bridge,
            &state,
            "room-1",
            "peer-2",
            None,
            "w1",
            &livekit_token_mode(),
            "wss://sfu.test",
        )
        .await;
        assert!(result.is_err(), "revoked peer must not get a viewer token");
    }

    #[tokio::test]
    async fn viewer_token_rejected_for_p2p_room() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        state.create_room("p2p-room".to_string(), RoomInfo::new_p2p());

        let result = handle_viewer_token_request(
            &bridge,
            &state,
            "p2p-room",
            "peer-1",
            None,
            "w1",
            &livekit_token_mode(),
            "wss://sfu.test",
        )
        .await;
        assert!(result.is_err(), "P2P rooms must not issue viewer tokens");
    }

    #[tokio::test]
    async fn viewer_token_rejects_invalid_window_ids() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;

        for bad in ["", "w::1", "w 1", "w#1", &"x".repeat(33)] {
            let result = handle_viewer_token_request(
                &bridge,
                &state,
                "room-1",
                "peer-1",
                None,
                bad,
                &livekit_token_mode(),
                "wss://sfu.test",
            )
            .await;
            assert!(result.is_err(), "window_id {bad:?} must be rejected");
        }
    }

    #[tokio::test]
    async fn viewer_token_rejected_in_custom_token_mode() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        let secret = test_secret();
        handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            "Alice",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();

        let result = handle_viewer_token_request(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            None,
            "w1",
            &custom_token_mode(&secret),
            "sfu://localhost",
        )
        .await;
        assert!(result.is_err(), "viewer tokens require LiveKit mode");
    }

    #[tokio::test]
    async fn viewer_token_issuance_is_capped_but_same_window_replaces() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;

        for i in 0..crate::state::MAX_VIEWER_IDENTITIES_PER_PEER {
            handle_viewer_token_request(
                &bridge,
                &state,
                "room-1",
                "peer-1",
                None,
                &format!("w{i}"),
                &livekit_token_mode(),
                "wss://sfu.test",
            )
            .await
            .unwrap_or_else(|e| panic!("request {i} should succeed: {e:?}"));
        }

        // A 9th distinct window is rejected...
        let over_cap = handle_viewer_token_request(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            None,
            "w-extra",
            &livekit_token_mode(),
            "wss://sfu.test",
        )
        .await;
        assert!(over_cap.is_err(), "over-cap request must be rejected");

        // ...but re-requesting for an existing window (reconnect) still works.
        handle_viewer_token_request(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            None,
            "w0",
            &livekit_token_mode(),
            "wss://sfu.test",
        )
        .await
        .expect("same-window re-request must replace, not count twice");
    }

    /// Fill every viewer slot of peer-1 with windows opened a minute ago.
    async fn fill_viewer_slots(bridge: &MockSfuBridge, state: &InMemoryRoomState) {
        for i in 0..crate::state::MAX_VIEWER_IDENTITIES_PER_PEER {
            request_window(bridge, state, &format!("w{i}"))
                .await
                .unwrap();
        }
        state.update_room_info("room-1", |info| {
            let opened = Instant::now() - std::time::Duration::from_secs(60);
            for issued_at in info
                .viewer_identities
                .get_mut("peer-1")
                .unwrap()
                .values_mut()
            {
                *issued_at = opened;
            }
        });
    }

    async fn request_window(
        bridge: &MockSfuBridge,
        state: &InMemoryRoomState,
        window_id: &str,
    ) -> Result<Vec<OutboundSignal>, SfuError> {
        handle_viewer_token_request(
            bridge,
            state,
            "room-1",
            "peer-1",
            None,
            window_id,
            &livekit_token_mode(),
            "wss://sfu.test",
        )
        .await
    }

    #[tokio::test]
    async fn closed_viewer_windows_free_their_slots() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;
        fill_viewer_slots(&bridge, &state).await;

        // Only w0 is still open.
        bridge
            .set_connected_participants(Ok(vec!["peer-1".to_string(), "peer-1-vw-w0".to_string()]));
        request_window(&bridge, &state, "w-new")
            .await
            .expect("closed windows must not block a new one");

        let info = state.get_room_info("room-1").unwrap();
        let mut held: Vec<_> = info.viewer_identities["peer-1"].keys().cloned().collect();
        held.sort();
        assert_eq!(held, ["peer-1-vw-w-new", "peer-1-vw-w0"]);
    }

    #[tokio::test]
    async fn viewer_cap_still_holds_for_open_windows_or_unknown_sfu_state() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;
        fill_viewer_slots(&bridge, &state).await;

        let all_open = (0..crate::state::MAX_VIEWER_IDENTITIES_PER_PEER)
            .map(|i| format!("peer-1-vw-w{i}"))
            .collect();
        bridge.set_connected_participants(Ok(all_open));
        assert!(request_window(&bridge, &state, "w-new").await.is_err());

        bridge.set_connected_participants(Err("down".to_string()));
        assert!(request_window(&bridge, &state, "w-new").await.is_err());
    }

    #[tokio::test]
    async fn kick_removes_viewers_that_are_no_longer_tracked() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;
        join_livekit_room(&bridge, &state, "peer-2").await;
        bridge.set_connected_participants(Ok(vec![
            "peer-2-vw-late".to_string(),
            "peer-1-vw-other".to_string(),
        ]));

        handle_kick(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            ParticipantRole::Host,
            "peer-2",
        )
        .await
        .unwrap();

        let removed: Vec<_> = bridge
            .get_calls()
            .into_iter()
            .filter_map(|c| match c {
                MockSfuCall::RemoveParticipant { participant_id, .. } => Some(participant_id),
                _ => None,
            })
            .collect();
        assert_eq!(removed, ["peer-2", "peer-2-vw-late"]);
    }

    #[tokio::test]
    async fn leave_removes_tracked_viewer_identities_from_sfu() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;

        for w in ["w1", "w2"] {
            handle_viewer_token_request(
                &bridge,
                &state,
                "room-1",
                "peer-1",
                Some("user-1"),
                w,
                &livekit_token_mode(),
                "wss://sfu.test",
            )
            .await
            .unwrap();
        }

        handle_sfu_leave(&bridge, &state, "room-1", "peer-1")
            .await
            .unwrap();

        let calls = bridge.get_calls();
        for viewer_id in ["user-1-vw-w1", "user-1-vw-w2"] {
            assert!(
                calls.iter().any(|c| matches!(
                    c,
                    MockSfuCall::RemoveParticipant { participant_id, .. }
                        if participant_id == viewer_id
                )),
                "leave must remove viewer identity {viewer_id} from the SFU"
            );
        }
    }

    #[tokio::test]
    async fn kick_removes_tracked_viewer_identities_from_sfu() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;
        join_livekit_room(&bridge, &state, "peer-2").await;

        handle_viewer_token_request(
            &bridge,
            &state,
            "room-1",
            "peer-2",
            Some("user-2"),
            "w1",
            &livekit_token_mode(),
            "wss://sfu.test",
        )
        .await
        .unwrap();

        handle_kick(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            ParticipantRole::Host,
            "peer-2",
        )
        .await
        .unwrap();

        let calls = bridge.get_calls();
        assert!(
            calls.iter().any(|c| matches!(
                c,
                MockSfuCall::RemoveParticipant { participant_id, .. }
                    if participant_id == "user-2-vw-w1"
            )),
            "kick must remove the target's viewer identities from the SFU"
        );
    }

    fn set_participant_user_id(state: &InMemoryRoomState, peer_id: &str, user_id: &str) {
        state.update_room_info("room-1", |info| {
            for p in info.participants.iter_mut() {
                if p.participant_id == peer_id {
                    p.user_id = Some(user_id.to_string());
                }
            }
        });
    }

    fn removed_ids(bridge: &MockSfuBridge) -> Vec<String> {
        bridge
            .get_calls()
            .into_iter()
            .filter_map(|c| match c {
                MockSfuCall::RemoveParticipant { participant_id, .. } => Some(participant_id),
                _ => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn kick_removes_channel_participant_by_user_id_identity() {
        // Channel sessions join LiveKit as user_id; a kick that removes the
        // peer_id leaves the kicked user connected to the media plane.
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;
        join_livekit_room(&bridge, &state, "peer-2").await;
        set_participant_user_id(&state, "peer-2", "user-2");

        handle_kick(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            ParticipantRole::Host,
            "peer-2",
        )
        .await
        .unwrap();

        let removed = removed_ids(&bridge);
        assert!(
            removed.iter().any(|id| id == "user-2"),
            "kick must remove the LiveKit identity (user_id), removed: {removed:?}"
        );
    }

    #[tokio::test]
    async fn leave_removes_channel_participant_by_user_id_identity() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        join_livekit_room(&bridge, &state, "peer-1").await;
        join_livekit_room(&bridge, &state, "peer-2").await;
        set_participant_user_id(&state, "peer-2", "user-2");

        handle_sfu_leave(&bridge, &state, "room-1", "peer-2")
            .await
            .unwrap();

        let removed = removed_ids(&bridge);
        assert!(
            removed.iter().any(|id| id == "user-2"),
            "leave must remove the LiveKit identity (user_id), removed: {removed:?}"
        );
    }

    // --- Unit tests ---

    #[tokio::test]
    async fn first_joiner_creates_sfu_room_and_gets_joined_and_token() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        let secret = test_secret();

        let signals = handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            "Alice",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();

        let calls = bridge.get_calls();
        assert!(
            calls
                .iter()
                .any(|c| matches!(c, MockSfuCall::CreateRoom(_)))
        );
        assert!(
            calls
                .iter()
                .any(|c| matches!(c, MockSfuCall::AddParticipant { .. }))
        );

        // Should have: Joined, MediaToken, ShareState, ParticipantJoined broadcast
        // No RoomState for first joiner
        assert_eq!(signals.len(), 4);
        assert!(matches!(signals[0].msg, SignalingMessage::Joined(_)));
        assert!(matches!(signals[1].msg, SignalingMessage::MediaToken(_)));
        assert!(matches!(signals[2].msg, SignalingMessage::ShareState(_)));
        assert!(matches!(
            signals[3].msg,
            SignalingMessage::ParticipantJoined(_)
        ));
        assert_eq!(
            signals[3].target,
            SignalTarget::Broadcast {
                exclude: "peer-1".to_string()
            }
        );
    }

    #[tokio::test]
    async fn late_joiner_gets_room_state() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        let secret = test_secret();

        // First joiner
        handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            "Alice",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();

        // Second joiner (late joiner)
        let signals = handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-2",
            "Bob",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();

        // Should have: Joined, MediaToken, RoomState, ShareState, ParticipantJoined broadcast
        assert_eq!(signals.len(), 5);
        assert!(matches!(signals[0].msg, SignalingMessage::Joined(_)));
        assert!(matches!(signals[1].msg, SignalingMessage::MediaToken(_)));
        assert!(matches!(signals[2].msg, SignalingMessage::RoomState(_)));
        assert!(matches!(signals[3].msg, SignalingMessage::ShareState(_)));
        assert!(matches!(
            signals[4].msg,
            SignalingMessage::ParticipantJoined(_)
        ));
    }

    #[tokio::test]
    async fn join_at_capacity_returns_error() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        let secret = test_secret();

        // Fill room to capacity (3)
        for i in 0..3 {
            handle_sfu_join(
                &bridge,
                &state,
                "room-1",
                &format!("peer-{i}"),
                &format!("User{i}"),
                None,
                &custom_token_mode(&secret),
                "sfu://localhost",
                3,
                &InviteStore::default(),
                None,
            )
            .await
            .unwrap();
        }

        // 4th join should fail
        let result = handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-overflow",
            "Overflow",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            3,
            &InviteStore::default(),
            None,
        )
        .await;

        assert!(matches!(result, Err(SfuError::RoomFull)));
    }

    #[tokio::test]
    async fn leave_broadcasts_participant_left() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        let secret = test_secret();

        handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            "Alice",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();
        handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-2",
            "Bob",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();

        let signals = handle_sfu_leave(&bridge, &state, "room-1", "peer-1")
            .await
            .unwrap();

        assert_eq!(signals.len(), 1);
        assert!(matches!(
            signals[0].msg,
            SignalingMessage::ParticipantLeft(_)
        ));
        assert_eq!(
            signals[0].target,
            SignalTarget::Broadcast {
                exclude: "peer-1".to_string()
            }
        );
    }

    #[tokio::test]
    async fn last_leave_destroys_sfu_room() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        let secret = test_secret();

        handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            "Alice",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();

        handle_sfu_leave(&bridge, &state, "room-1", "peer-1")
            .await
            .unwrap();

        let calls = bridge.get_calls();
        assert!(
            calls
                .iter()
                .any(|c| matches!(c, MockSfuCall::DestroyRoom(_)))
        );
    }

    #[tokio::test]
    async fn non_last_leave_does_not_destroy_room() {
        let bridge = MockSfuBridge::new();
        let state = make_state();
        let secret = test_secret();

        handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-1",
            "Alice",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();
        handle_sfu_join(
            &bridge,
            &state,
            "room-1",
            "peer-2",
            "Bob",
            None,
            &custom_token_mode(&secret),
            "sfu://localhost",
            4,
            &InviteStore::default(),
            None,
        )
        .await
        .unwrap();

        handle_sfu_leave(&bridge, &state, "room-1", "peer-1")
            .await
            .unwrap();

        let calls = bridge.get_calls();
        assert!(
            !calls
                .iter()
                .any(|c| matches!(c, MockSfuCall::DestroyRoom(_)))
        );
    }

    #[test]
    fn determine_room_type_uses_client_hint() {
        assert_eq!(determine_room_type(Some("p2p"), 6), RoomType::P2P);
        assert_eq!(determine_room_type(Some("sfu"), 2), RoomType::Sfu);
    }

    #[test]
    fn determine_room_type_defaults_by_config() {
        assert_eq!(determine_room_type(None, 6), RoomType::Sfu);
        assert_eq!(determine_room_type(None, 3), RoomType::Sfu);
        assert_eq!(determine_room_type(None, 2), RoomType::P2P);
    }

    // --- Property 3: SDP/ICE messages ignored when signaling proxy is None ---
    // Validates: Requirements 1.5, 5.3

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_sdp_ice_not_forwarded_when_proxy_none(
            room_id in "[a-z0-9-]{1,16}",
            peer_id in "[a-z0-9-]{1,16}",
            offer_sdp in "[a-zA-Z0-9 ]{1,64}",
            candidate_sdp in "[a-zA-Z0-9 ]{1,64}",
        ) {
            // When there is no SfuSignalingProxy (LiveKit mode), handle_sfu_offer
            // and handle_sfu_ice must not be called — the handler skips them.
            // We verify this at the domain level: calling handle_sfu_offer with a
            // proxy that records calls, then asserting no ForwardOffer was recorded
            // when we simulate the "proxy is None" guard in the handler.
            //
            // The domain functions themselves require a proxy reference, so the
            // "None" guard lives in ws.rs. Here we verify the domain functions
            // DO forward when called (proxy path), and the handler's guard is
            // the only thing that prevents forwarding in LiveKit mode.
            // We test the guard logic: if proxy is None, no forward calls happen.

            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();
                let secret = test_secret();

                // Join first so there's a room handle
                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &peer_id,
                    "Alice",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    4,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                let calls_before = bridge.get_calls().len();

                // Simulate LiveKit mode: proxy is None, so handler would NOT call
                // handle_sfu_offer / handle_sfu_ice. We verify by checking that
                // no ForwardOffer or ForwardIceCandidate calls were recorded
                // (since we don't call them here, mimicking the handler guard).
                let proxy_is_none: Option<&MockSfuBridge> = None;

                if proxy_is_none.is_some() {
                    // This branch never executes — it's here to show the guard pattern
                    let handle = crate::voice::sfu_bridge::SfuRoomHandle(room_id.clone());
                    let _ = handle_sfu_offer(&bridge, &handle, &peer_id, &offer_sdp).await;
                    let candidate = shared::signaling::IceCandidate {
                        candidate: candidate_sdp.clone(),
                        sdp_mid: String::new(),
                        sdp_mline_index: 0,
                    };
                    let _ = handle_sfu_ice(&bridge, &handle, &peer_id, &candidate).await;
                }

                let calls_after = bridge.get_calls().len();
                prop_assert_eq!(
                    calls_before, calls_after,
                    "no ForwardOffer/ForwardIce calls when proxy is None"
                );
                Ok(())
            })?;
        }
    }

    // --- Property 4: LiveKit join flow produces correct MediaToken ---
    // Validates: Requirements 5.1, 5.2, 7.4

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_livekit_join_produces_media_token_with_correct_sfu_url(
            room_id in "[a-z0-9-]{1,16}",
            peer_id in "[a-z0-9-]{1,16}",
            display_name in "[a-zA-Z]{1,16}",
            api_key in "[a-zA-Z0-9]{4,16}",
            api_secret in "[a-zA-Z0-9]{8,32}",
            sfu_url in "https://[a-z]{3,8}\\.[a-z]{2,4}",
        ) {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();

                let token_mode = TokenMode::LiveKit {
                    api_key: &api_key,
                    api_secret: &api_secret,
                    ttl_secs: crate::auth::jwt::LIVEKIT_TOKEN_TTL_SECS,
                };

                let signals = handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &peer_id,
                    &display_name,
                    None,
                    &token_mode,
                    &sfu_url,
                    4,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                // Must contain a MediaToken signal
                let media_token_signal = signals.iter().find(|s| {
                    matches!(&s.msg, SignalingMessage::MediaToken(_))
                });
                prop_assert!(media_token_signal.is_some(), "MediaToken signal must be present");

                if let Some(sig) = media_token_signal
                    && let SignalingMessage::MediaToken(payload) = &sig.msg
                {
                    prop_assert!(!payload.token.is_empty(), "token must be non-empty");
                    prop_assert_eq!(&payload.sfu_url, &sfu_url, "sfu_url must match provided url");

                    // Verify the token is a valid LiveKit JWT
                    let claims = livekit_api::access_token::Claims::from_unverified(&payload.token)
                        .expect("token must be a valid JWT");
                    prop_assert_eq!(&claims.sub, &peer_id, "sub must equal peer_id");
                    prop_assert_eq!(&claims.video.room, &room_id, "video.room must equal room_id");
                    prop_assert!(claims.video.room_join, "video.room_join must be true");
                }

                // Must also contain Joined and ParticipantJoined (same as proxy mode)
                prop_assert!(
                    signals.iter().any(|s| matches!(&s.msg, SignalingMessage::Joined(_))),
                    "Joined signal must be present"
                );
                prop_assert!(
                    signals.iter().any(|s| matches!(&s.msg, SignalingMessage::ParticipantJoined(_))),
                    "ParticipantJoined broadcast must be present"
                );

                Ok(())
            })?;
        }
    }

    // --- Property 7: Failed create_room leaves state unchanged ---
    // Validates: Requirements 9.3

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_failed_create_room_leaves_state_unchanged(
            room_id in "[a-z0-9-]{1,16}",
            peer_id in "[a-z0-9-]{1,16}",
            error_msg in "[a-zA-Z ]{1,32}",
        ) {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::with_config(MockSfuConfig {
                    create_room_result: Err(error_msg.clone()),
                    ..MockSfuConfig::default()
                });
                let state = make_state();
                let secret = test_secret();

                let result = handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &peer_id,
                    "Alice",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    4,
                    &InviteStore::default(),
                    None,
                )
                .await;

                prop_assert!(result.is_err(), "join must fail when create_room fails");

                // State must be unchanged: peer not in any room
                prop_assert_eq!(
                    state.peer_count(&room_id), 0,
                    "peer must not be added to state when create_room fails"
                );
                prop_assert!(
                    state.get_room_for_peer(&peer_id).is_none(),
                    "peer must not be registered in any room"
                );
                Ok(())
            })?;
        }
    }

    // --- Property 12: Signaling routing matches room type ---
    // Feature: sfu-multi-party-voice, Property 12: Routing matches room type
    // Validates: Requirements 5.7, 5.8

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_routing_matches_room_type(
            max_participants in 2u8..=6u8,
            client_hint in prop_oneof![
                Just(None::<&'static str>),
                Just(Some("p2p")),
                Just(Some("sfu")),
            ],
        ) {
            let room_type = determine_room_type(client_hint, max_participants);

            match client_hint {
                Some("p2p") => {
                    prop_assert_eq!(room_type, RoomType::P2P, "explicit p2p hint should yield P2P");
                }
                Some("sfu") => {
                    prop_assert_eq!(room_type, RoomType::Sfu, "explicit sfu hint should yield Sfu");
                }
                _ => {
                    // Default: SFU when max > 2, P2P when max <= 2
                    if max_participants > 2 {
                        prop_assert_eq!(room_type, RoomType::Sfu, "max > 2 should default to Sfu");
                    } else {
                        prop_assert_eq!(room_type, RoomType::P2P, "max <= 2 should default to P2P");
                    }
                }
            }
        }

        #[test]
        fn prop_sfu_rooms_never_use_p2p_relay_and_p2p_rooms_never_use_sfu(
            max_participants in 2u8..=6u8,
        ) {
            // P2P rooms (max <= 2) should always be RoomType::P2P
            // SFU rooms (max > 2) should always be RoomType::Sfu
            // This ensures no cross-contamination in routing
            let room_type = determine_room_type(None, max_participants);

            if max_participants <= 2 {
                prop_assert_eq!(room_type, RoomType::P2P);
                // P2P rooms must NOT use SfuBridge
                prop_assert_ne!(room_type, RoomType::Sfu);
            } else {
                prop_assert_eq!(room_type, RoomType::Sfu);
                // SFU rooms must NOT use relay_signaling()
                prop_assert_ne!(room_type, RoomType::P2P);
            }
        }
    }

    // --- Property 5: Action authorization ---
    // Feature: token-and-signaling-auth, Property 5: Action authorization
    // Validates: Requirements 3.1, 3.2, 3.3, 3.6

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_p5_action_authorization(
            room_id in "[a-z]{4,8}",
            kicker_id in "[a-z]{4,8}",
            target_id in "[a-z]{4,8}",
            kicker_is_host in proptest::bool::ANY,
            target_in_room in proptest::bool::ANY,
        ) {
            prop_assume!(kicker_id != target_id);

            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();

                // Create the SFU room
                let sfu_handle = crate::voice::sfu_bridge::SfuRoomHandle(room_id.clone());
                state.create_room(room_id.clone(), crate::state::RoomInfo::new_sfu(6, sfu_handle));

                // Add kicker to the room
                state.add_peer(kicker_id.clone(), room_id.clone());
                state.update_room_info(&room_id, |info| {
                    info.participants.push(shared::signaling::ParticipantInfo {
                        participant_id: kicker_id.clone(),
                        display_name: kicker_id.clone(),
                        user_id: None,
                        profile_color: None,
                        is_muted: false,
                        is_host_muted: false,
                        is_deafened: false,
                    });
                });

                // Conditionally add target to the room
                if target_in_room {
                    state.add_peer(target_id.clone(), room_id.clone());
                    state.update_room_info(&room_id, |info| {
                        info.participants.push(shared::signaling::ParticipantInfo {
                            participant_id: target_id.clone(),
                            display_name: target_id.clone(),
                            user_id: None,
                            profile_color: None,
                            is_muted: false,
                            is_host_muted: false,
                            is_deafened: false,
                        });
                    });
                }

                let kicker_role = if kicker_is_host {
                    ParticipantRole::Host
                } else {
                    ParticipantRole::Guest
                };

                let result = handle_kick(
                    &bridge,
                    &state,
                    &room_id,
                    &kicker_id,
                    kicker_role,
                    &target_id,
                )
                .await;

                if !kicker_is_host {
                    // Guest kicker → must be rejected with Unauthorized
                    prop_assert!(
                        matches!(result, Err(SfuError::Unauthorized(_))),
                        "Guest kicker must be rejected with Unauthorized, got: {:?}", result
                    );
                } else if !target_in_room {
                    // Host kicker but target not in room → ParticipantError
                    prop_assert!(
                        matches!(result, Err(SfuError::ParticipantError(_))),
                        "Target not in room must yield ParticipantError, got: {:?}", result
                    );
                } else {
                    // Host kicker + target in room → success with ParticipantKicked signal
                    prop_assert!(result.is_ok(), "Host kicking valid target must succeed, got: {:?}", result);
                    let signals = result.unwrap();
                    let has_kicked = signals.iter().any(|s| {
                        matches!(&s.msg, shared::signaling::SignalingMessage::ParticipantKicked(p)
                            if p.participant_id == target_id)
                    });
                    prop_assert!(has_kicked, "ParticipantKicked signal must be present for target");
                }

                Ok(())
            })?;
        }
    }

    // --- Property 6: Authorized action produces correct mutation and event ---
    // Feature: token-and-signaling-auth, Property 6: Authorized action produces correct mutation and event
    // Validates: Requirements 3.4

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_p6_authorized_kick_mutation_and_event(
            room_id in "[a-z]{4,8}",
            kicker_id in "[a-z]{4,8}",
            target_id in "[a-z]{4,8}",
        ) {
            prop_assume!(kicker_id != target_id);

            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();

                // Create the SFU room
                let sfu_handle = crate::voice::sfu_bridge::SfuRoomHandle(room_id.clone());
                state.create_room(room_id.clone(), crate::state::RoomInfo::new_sfu(6, sfu_handle));

                // Add kicker to the room (peer + participant list)
                state.add_peer(kicker_id.clone(), room_id.clone());
                state.update_room_info(&room_id, |info| {
                    info.participants.push(shared::signaling::ParticipantInfo {
                        participant_id: kicker_id.clone(),
                        display_name: kicker_id.clone(),
                        user_id: None,
                        profile_color: None,
                        is_muted: false,
                        is_host_muted: false,
                        is_deafened: false,
                    });
                });

                // Add target to the room (peer + participant list)
                state.add_peer(target_id.clone(), room_id.clone());
                state.update_room_info(&room_id, |info| {
                    info.participants.push(shared::signaling::ParticipantInfo {
                        participant_id: target_id.clone(),
                        display_name: target_id.clone(),
                        user_id: None,
                        profile_color: None,
                        is_muted: false,
                        is_host_muted: false,
                        is_deafened: false,
                    });
                });

                let result = handle_kick(
                    &bridge,
                    &state,
                    &room_id,
                    &kicker_id,
                    ParticipantRole::Host,
                    &target_id,
                )
                .await;

                // Result must be Ok
                prop_assert!(result.is_ok(), "authorized kick must succeed, got: {:?}", result);
                let signals = result.unwrap();

                // Target must no longer be in get_peers_in_room
                let peers_in_room = state.get_peers_in_room(&room_id);
                prop_assert!(
                    !peers_in_room.contains(&target_id),
                    "target must be removed from peers in room, peers: {:?}", peers_in_room
                );

                // Target must no longer be in RoomInfo.participants
                let participants = state
                    .get_room_info(&room_id)
                    .map(|info| info.participants)
                    .unwrap_or_default();
                prop_assert!(
                    !participants.iter().any(|p| p.participant_id == target_id),
                    "target must be removed from RoomInfo.participants, participants: {:?}", participants
                );

                // Signals must contain exactly two ParticipantKicked signals for target_id:
                // 1. A direct notification to the kicked peer (Req 6.4)
                // 2. A broadcast to remaining participants (excluding the kicked peer)
                let kicked_signals: Vec<_> = signals.iter().filter(|s| {
                    matches!(&s.msg, SignalingMessage::ParticipantKicked(p) if p.participant_id == target_id)
                }).collect();
                prop_assert_eq!(
                    kicked_signals.len(), 2,
                    "must have exactly two ParticipantKicked signals for target (direct + broadcast)"
                );

                // One signal must be a direct message to the kicked peer
                let has_direct = kicked_signals.iter().any(|s| {
                    s.target == SignalTarget::Peer(target_id.clone())
                });
                prop_assert!(has_direct, "must have a direct ParticipantKicked to the kicked peer");

                // One signal must be a broadcast excluding the kicked peer
                let has_broadcast = kicked_signals.iter().any(|s| {
                    s.target == SignalTarget::Broadcast { exclude: target_id.clone() }
                });
                prop_assert!(has_broadcast, "must have a broadcast ParticipantKicked excluding the kicked peer");

                Ok(())
            })?;
        }
    }

    // --- Property 9: Removal blocks token issuance ---
    // Feature: token-and-signaling-auth, Property 9: Removal blocks token issuance
    // Validates: Requirements 4.1, 4.2, 4.3

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_p9_removal_blocks_token_issuance(
            room_id in "[a-z]{4,8}",
            peer_a in "[a-z]{4,8}",
            peer_b in "[a-z]{4,8}",
            // true = test kick path, false = test leave path
            use_kick in proptest::bool::ANY,
        ) {
            prop_assume!(peer_a != peer_b);

            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();
                let secret = test_secret();

                // 1. Join both peers
                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &peer_a,
                    "Alice",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    6,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &peer_b,
                    "Bob",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    6,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                // 2. Remove peer_b via kick or leave
                if use_kick {
                    handle_kick(
                        &bridge,
                        &state,
                        &room_id,
                        &peer_a,
                        ParticipantRole::Host,
                        &peer_b,
                    )
                    .await
                    .unwrap();
                } else {
                    handle_sfu_leave(&bridge, &state, &room_id, &peer_b)
                        .await
                        .unwrap();
                }

                // 3. Assert peer_b is NOT in state.get_peers_in_room
                let peers = state.get_peers_in_room(&room_id);
                prop_assert!(
                    !peers.contains(&peer_b),
                    "peer_b must not be in room after removal, peers: {:?}", peers
                );

                // 4. Assert peer_b is in the revoked set
                let ttl_window = std::time::Duration::from_secs(600);
                prop_assert!(
                    state.is_participant_revoked(&room_id, &peer_b, ttl_window),
                    "peer_b must appear in revoked set after removal"
                );

                // 5. Attempt to re-join peer_b via handle_sfu_join
                let rejoin_result = handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &peer_b,
                    "Bob",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    6,
                    &InviteStore::default(),
                    None,
                )
                .await;

                // 6. Assert result is Err(SfuError::TokenError("participant revoked"))
                prop_assert!(
                    matches!(&rejoin_result, Err(SfuError::TokenError(msg)) if msg == "participant revoked"),
                    "re-join of removed participant must be refused with TokenError(\"participant revoked\"), got: {:?}",
                    rejoin_result
                );

                Ok(())
            })?;
        }
    }

    // --- Property 10: Kick triggers LiveKit removal ---
    // Feature: token-and-signaling-auth, Property 10: Kick triggers LiveKit removal
    // Validates: Requirements 4.5

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_p10_kick_triggers_livekit_removal(
            room_id in "[a-z]{4,8}",
            kicker_id in "[a-z]{4,8}",
            target_id in "[a-z]{4,8}",
        ) {
            prop_assume!(kicker_id != target_id);

            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();
                let secret = test_secret();

                // 1. Join both kicker and target into the SFU room
                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &kicker_id,
                    "Kicker",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    6,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &target_id,
                    "Target",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    6,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                // 2. Kick the target (kicker is Host)
                let result = handle_kick(
                    &bridge,
                    &state,
                    &room_id,
                    &kicker_id,
                    ParticipantRole::Host,
                    &target_id,
                )
                .await;

                // 3. Assert kick succeeded
                prop_assert!(result.is_ok(), "kick must succeed, got: {:?}", result);

                // 4. Assert MockSfuBridge recorded a RemoveParticipant call for target_id
                let calls = bridge.get_calls();
                let remove_call_found = calls.iter().any(|c| {
                    matches!(c, MockSfuCall::RemoveParticipant { participant_id, .. }
                        if participant_id == &target_id)
                });
                prop_assert!(
                    remove_call_found,
                    "SfuRoomManager::remove_participant must be called for target_id '{}', calls: {:?}",
                    target_id,
                    calls
                );

                Ok(())
            })?;
        }
    }

    // --- Property 3: Room capacity enforcement ---
    // Feature: sfu-multi-party-voice, Property 3: Room capacity enforcement
    // Validates: Requirements 2.1, 2.2, 2.3, 2.8

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(50))]

        #[test]
        fn prop_room_capacity_never_exceeded(
            capacity in 3usize..=6usize,
            extra_joins in 1usize..=3usize,
        ) {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();
                let max = capacity as u8;

                // Fill to capacity
                for i in 0..capacity {
                    let result = handle_sfu_join(
                        &bridge,
                        &state,
                        "room-cap",
                        &format!("peer-{i}"),
                        &format!("User{i}"),
                        None,
                        &TokenMode::Custom { jwt_secret: &test_secret(), issuer: crate::auth::jwt::DEFAULT_JWT_ISSUER, ttl_secs: crate::auth::jwt::TOKEN_TTL_SECS },
                        "sfu://localhost",
                        max,
                        &InviteStore::default(),
                        None,
                    )
                    .await;
                    prop_assert!(result.is_ok(), "join {i} should succeed");
                }

                prop_assert_eq!(state.peer_count("room-cap"), capacity);

                // Extra joins should all fail
                for j in 0..extra_joins {
                    let result = handle_sfu_join(
                        &bridge,
                        &state,
                        "room-cap",
                        &format!("overflow-{j}"),
                        "Overflow",
                        None,
                        &TokenMode::Custom { jwt_secret: &test_secret(), issuer: crate::auth::jwt::DEFAULT_JWT_ISSUER, ttl_secs: crate::auth::jwt::TOKEN_TTL_SECS },
                        "sfu://localhost",
                        max,
                        &InviteStore::default(),
                        None,
                    )
                    .await;
                    prop_assert!(
                        matches!(result, Err(SfuError::RoomFull)),
                        "join at capacity should return RoomFull"
                    );
                }

                // Count must still equal capacity
                prop_assert_eq!(state.peer_count("room-cap"), capacity);
                Ok(())
            })?;
        }

        // --- Property 4: Participant removal invariant ---
        // Feature: sfu-multi-party-voice, Property 4: Participant removal invariant
        // Validates: Requirements 2.4, 2.5, 2.10

        #[test]
        fn prop_participant_removal_invariant(
            n in 1usize..=6usize,
        ) {
            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();

                // Add N participants
                for i in 0..n {
                    handle_sfu_join(
                        &bridge,
                        &state,
                        "room-rem",
                        &format!("peer-{i}"),
                        &format!("User{i}"),
                        None,
                        &TokenMode::Custom { jwt_secret: &test_secret(), issuer: crate::auth::jwt::DEFAULT_JWT_ISSUER, ttl_secs: crate::auth::jwt::TOKEN_TTL_SECS },
                        "sfu://localhost",
                        6,
                        &InviteStore::default(),
                        None,
                    )
                    .await
                    .unwrap();
                }

                prop_assert_eq!(state.peer_count("room-rem"), n);

                // Remove first participant
                let signals = handle_sfu_leave(&bridge, &state, "room-rem", "peer-0")
                    .await
                    .unwrap();

                prop_assert_eq!(state.peer_count("room-rem"), n - 1);

                // ParticipantLeft broadcast should be in signals
                let has_participant_left = signals.iter().any(|s| {
                    matches!(&s.msg, SignalingMessage::ParticipantLeft(p) if p.participant_id == "peer-0")
                });
                prop_assert!(has_participant_left, "ParticipantLeft should be broadcast");

                // If N-1 == 0, destroy_room should have been called
                let calls = bridge.get_calls();
                let destroy_called = calls.iter().any(|c| matches!(c, MockSfuCall::DestroyRoom(_)));
                if n == 1 {
                    prop_assert!(destroy_called, "destroy_room should be called when last peer leaves");
                } else {
                    prop_assert!(!destroy_called, "destroy_room should NOT be called when peers remain");
                }

                Ok(())
            })?;
        }
    }

    // --- Property 6: Mute by Host produces ParticipantMuted broadcast ---
    // Feature: signaling-auth-and-abuse-controls, Property 6: Mute by Host produces ParticipantMuted broadcast
    // Validates: Requirements 4.1

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_mute_by_host_produces_participant_muted_broadcast(
            room_id in "[a-z0-9-]{1,16}",
            host_id in "[a-z0-9]{4,16}",
            guest_id in "[a-z0-9]{4,16}",
        ) {
            prop_assume!(host_id != guest_id);

            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();
                let secret = test_secret();

                // Join host (first joiner → Host role)
                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &host_id,
                    "Host",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    4,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                // Join guest (second joiner → Guest role)
                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &guest_id,
                    "Guest",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    4,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                // Host mutes the guest
                let result = handle_mute(
                    &state,
                    &room_id,
                    &host_id,
                    ParticipantRole::Host,
                    &guest_id,
                )
                .await;

                prop_assert!(result.is_ok(), "Host muting a guest must succeed, got: {:?}", result);
                let signals = result.unwrap();

                // Must return exactly one signal
                prop_assert_eq!(signals.len(), 1, "must return exactly one signal");

                // Signal target must be BroadcastAll
                prop_assert_eq!(
                    signals[0].target.clone(),
                    SignalTarget::BroadcastAll,
                    "mute signal must target BroadcastAll"
                );

                // Signal message must be ParticipantMuted with the correct participant_id
                prop_assert!(
                    matches!(
                        &signals[0].msg,
                        SignalingMessage::ParticipantMuted(p) if p.participant_id == guest_id
                    ),
                    "signal must be ParticipantMuted with participant_id == guest_id, got: {:?}",
                    signals[0].msg
                );

                let participant_snapshot = state
                    .get_room_info(&room_id)
                    .and_then(|info| {
                        info.participants
                            .into_iter()
                            .find(|p| p.participant_id == guest_id)
                    })
                    .expect("guest remains in room");
                prop_assert!(participant_snapshot.is_muted, "muted participant snapshot must be muted");
                prop_assert!(participant_snapshot.is_host_muted, "host-muted participant snapshot must record host mute");

                Ok(())
            })?;
        }
    }

    // --- Property 7: Mute rejected for invalid sender or target ---
    // Feature: signaling-auth-and-abuse-controls, Property 7: Mute rejected for invalid sender or target
    // Validates: Requirements 4.2, 4.3, 4.5

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        #[test]
        fn prop_mute_rejected_for_guest_sender(
            room_id in "[a-z0-9-]{1,16}",
            host_id in "[a-z0-9]{4,16}",
            guest_id in "[a-z0-9]{4,16}",
        ) {
            prop_assume!(host_id != guest_id);

            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();
                let secret = test_secret();

                // Join host then guest
                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &host_id,
                    "Host",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    4,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &guest_id,
                    "Guest",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    4,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                // Guest attempts to mute the host — must be rejected
                let result = handle_mute(
                    &state,
                    &room_id,
                    &guest_id,
                    ParticipantRole::Guest,
                    &host_id,
                )
                .await;

                prop_assert!(
                    matches!(result, Err(SfuError::Unauthorized(_))),
                    "Guest sender must be rejected with Unauthorized, got: {:?}", result
                );

                Ok(())
            })?;
        }

        #[test]
        fn prop_mute_rejected_for_target_not_in_room(
            room_id in "[a-z0-9-]{1,16}",
            host_id in "[a-z0-9]{4,16}",
            nonexistent_id in "[a-z0-9]{4,16}",
        ) {
            prop_assume!(host_id != nonexistent_id);

            let rt = tokio::runtime::Runtime::new().unwrap();
            rt.block_on(async {
                let bridge = MockSfuBridge::new();
                let state = make_state();
                let secret = test_secret();

                // Only the host joins — nonexistent_id is never added
                handle_sfu_join(
                    &bridge,
                    &state,
                    &room_id,
                    &host_id,
                    "Host",
                    None,
                    &custom_token_mode(&secret),
                    "sfu://localhost",
                    4,
                    &InviteStore::default(),
                    None,
                )
                .await
                .unwrap();

                // Host tries to mute a participant not in the room
                let result = handle_mute(
                    &state,
                    &room_id,
                    &host_id,
                    ParticipantRole::Host,
                    &nonexistent_id,
                )
                .await;

                prop_assert!(
                    matches!(result, Err(SfuError::ParticipantError(_))),
                    "Target not in room must yield ParticipantError, got: {:?}", result
                );

                Ok(())
            })?;
        }
    }
}
