import {
  collection,
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  arrayUnion,
} from 'firebase/firestore';
import { OperationType, handleFirestoreError } from './firebase.js';

const ICE_SERVERS = [
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun2.l.google.com:19302',
      'stun:stun3.l.google.com:19302',
    ],
  },
];

/**
 * Mobile singer side: opens microphone, creates WebRTC Offer,
 * exchanges SDP/ICE via Firestore micSignals/{signalId}, and streams audio to the Host Stage.
 * NEVER plays local audio back to the phone speaker.
 */
export async function startMobileMic({
  db,
  roomId,
  roomOwnerId,
  user,
  singerName,
  onStateChange,
  onLevel,
}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('เบราว์เซอร์นี้ไม่รองรับไมโครโฟน (ต้องเปิดผ่าน HTTPS)');
  }

  onStateChange?.('requesting');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
    video: false,
  });

  // Local mic level meter on phone (connects ONLY to analyser, NEVER to destination!)
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const meterCtx = new AudioCtx();
  if (meterCtx.state === 'suspended') {
    meterCtx.resume().catch(() => {});
  }
  const meterSrc = meterCtx.createMediaStreamSource(stream);
  const analyser = meterCtx.createAnalyser();
  analyser.fftSize = 256;
  meterSrc.connect(analyser);
  const timeData = new Uint8Array(analyser.frequencyBinCount);
  let rafId = null;

  const tickMeter = () => {
    analyser.getByteTimeDomainData(timeData);
    let sum = 0;
    for (let i = 0; i < timeData.length; i++) {
      const v = (timeData[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.min(1, Math.sqrt(sum / timeData.length) * 3.8);
    onLevel?.(rms);
    rafId = requestAnimationFrame(tickMeter);
  };
  tickMeter();

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  stream.getTracks().forEach((track) => pc.addTrack(track, stream));

  const signalId = `${roomId}_${user.uid}_${Date.now().toString(36)}`;
  const signalRef = doc(db, 'micSignals', signalId);
  const addedCalleeCandidates = new Set();
  const pendingLocalCandidates = [];
  let signalDocCreated = false;
  let unsub = null;
  let stopped = false;

  const sendCandidate = async (serialized) => {
    try {
      await updateDoc(signalRef, {
        callerCandidates: arrayUnion(serialized),
        updatedAt: new Date().toISOString(),
      });
    } catch {
      // Ignore transient ICE update errors after close
    }
  };

  pc.onicecandidate = async (event) => {
    if (stopped || !event.candidate) return;
    const serialized = JSON.stringify(event.candidate.toJSON());
    if (!signalDocCreated) {
      pendingLocalCandidates.push(serialized);
      return;
    }
    await sendCandidate(serialized);
  };

  let reported = '';
  const report = (state) => {
    if (state !== reported) onStateChange?.(state);
    reported = state;
  };
  const reportConnState = () => {
    if (stopped) return;
    const state = pc.connectionState || pc.iceConnectionState;
    if (state === 'connected' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      report('connected');
    } else if (
      state === 'failed' ||
      state === 'disconnected' ||
      pc.iceConnectionState === 'failed'
    ) {
      report('disconnected');
    }
  };
  pc.onconnectionstatechange = reportConnState;
  pc.oniceconnectionstatechange = reportConnState;

  onStateChange?.('connecting');
  const offer = await pc.createOffer({ offerToReceiveAudio: false });
  await pc.setLocalDescription(offer);

  const initialCandidates = pendingLocalCandidates.splice(0, 20);
  const nowIso = new Date().toISOString();
  try {
    await setDoc(signalRef, {
      roomId,
      roomOwnerId,
      senderUid: user.uid,
      senderName: String(singerName || 'Singer').slice(0, 80),
      status: 'offering',
      offerSdp: offer.sdp || '',
      answerSdp: '',
      callerCandidates: initialCandidates,
      calleeCandidates: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    signalDocCreated = true;
    // Flush any candidates gathered while setDoc was in flight
    while (pendingLocalCandidates.length > 0 && !stopped) {
      const nextCand = pendingLocalCandidates.shift();
      if (nextCand) await sendCandidate(nextCand);
    }
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    pc.close();
    cancelAnimationFrame(rafId);
    meterCtx.close().catch(() => {});
    handleFirestoreError(err, OperationType.CREATE, `micSignals/${signalId}`);
  }

  let remoteDescSet = false;
  unsub = onSnapshot(
    signalRef,
    async (snap) => {
      if (stopped || !snap.exists()) return;
      const data = snap.data();
      if (data.status === 'closed') {
        stop();
        return;
      }
      if (!remoteDescSet && data.answerSdp) {
        remoteDescSet = true;
        try {
          await pc.setRemoteDescription({
            type: 'answer',
            sdp: data.answerSdp,
          });
        } catch (err) {
          console.error('Failed setting remote answer:', err);
        }
      }
      if (remoteDescSet && Array.isArray(data.calleeCandidates)) {
        for (const raw of data.calleeCandidates) {
          if (addedCalleeCandidates.has(raw)) continue;
          addedCalleeCandidates.add(raw);
          try {
            await pc.addIceCandidate(JSON.parse(raw));
          } catch {
            // ignore duplicate/late candidate
          }
        }
      }
    },
    (err) => handleFirestoreError(err, OperationType.GET, `micSignals/${signalId}`)
  );

  const setMuted = (muted) => {
    stream.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
  };

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    unsub?.();
    cancelAnimationFrame(rafId);
    meterCtx.close().catch(() => {});
    stream.getTracks().forEach((t) => t.stop());
    pc.close();
    onStateChange?.('idle');
    try {
      await deleteDoc(signalRef);
    } catch {
      // Ignore cleanup errors
    }
  };

  return { stop, setMuted, signalId };
}

/**
 * Host stage side: listens for incoming micSignals for the active room,
 * answers each WebRTC offer, and passes live MediaStreams into StudioAudioEngine.
 */
export function watchRoomMics({
  db,
  roomId,
  hostUid,
  onMicStream,
  onMicRemoved,
}) {
  const peers = new Map(); // signalId -> { pc, addedCallerCandidates }

  const q = query(
    collection(db, 'micSignals'),
    where('roomOwnerId', '==', hostUid)
  );

  const cleanupPeer = (signalId) => {
    const entry = peers.get(signalId);
    if (!entry) return;
    entry.pc.close();
    peers.delete(signalId);
    onMicRemoved?.(signalId);
  };

  const unsub = onSnapshot(
    q,
    async (snapshot) => {
      const activeIds = new Set();

      for (const docSnap of snapshot.docs) {
        const signalId = docSnap.id;
        const data = docSnap.data();

        if (data.roomId !== roomId) continue;

        if (data.status === 'closed') {
          cleanupPeer(signalId);
          continue;
        }

        // Ignore stale offers older than 5 minutes
        const createdMs = Date.parse(data.createdAt || '');
        if (!Number.isNaN(createdMs) && Date.now() - createdMs > 5 * 60 * 1000 && !peers.has(signalId)) {
          continue;
        }

        activeIds.add(signalId);

        let entry = peers.get(signalId);
        if (!entry && data.status === 'offering' && data.offerSdp) {
          const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
          entry = { pc, addedCallerCandidates: new Set(), remoteSet: false };
          peers.set(signalId, entry);

          const signalRef = doc(db, 'micSignals', signalId);

          pc.ontrack = (event) => {
            const remoteStream =
              (event.streams && event.streams[0]) ||
              (event.track ? new MediaStream([event.track]) : null);
            if (remoteStream) {
              onMicStream?.(signalId, remoteStream, data.senderName || 'Singer');
            }
          };

          pc.onicecandidate = async (event) => {
            if (!event.candidate) return;
            try {
              await updateDoc(signalRef, {
                calleeCandidates: arrayUnion(
                  JSON.stringify(event.candidate.toJSON())
                ),
                updatedAt: new Date().toISOString(),
              });
            } catch {
              // ignore if signal removed
            }
          };

          pc.onconnectionstatechange = () => {
            if (
              pc.connectionState === 'failed' ||
              pc.connectionState === 'closed' ||
              pc.connectionState === 'disconnected'
            ) {
              cleanupPeer(signalId);
            }
          };

          try {
            await pc.setRemoteDescription({
              type: 'offer',
              sdp: data.offerSdp,
            });
            entry.remoteSet = true;
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await updateDoc(signalRef, {
              status: 'answered',
              answerSdp: answer.sdp || '',
              updatedAt: new Date().toISOString(),
            });
          } catch (err) {
            console.error('Host failed answering mic offer:', err);
            cleanupPeer(signalId);
            continue;
          }
        }

        if (entry && entry.remoteSet && Array.isArray(data.callerCandidates)) {
          for (const raw of data.callerCandidates) {
            if (entry.addedCallerCandidates.has(raw)) continue;
            entry.addedCallerCandidates.add(raw);
            try {
              await entry.pc.addIceCandidate(JSON.parse(raw));
            } catch {
              // ignore late candidates
            }
          }
        }
      }

      // Remove peers whose signal documents were deleted
      for (const existingId of Array.from(peers.keys())) {
        if (!activeIds.has(existingId)) {
          cleanupPeer(existingId);
        }
      }
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'micSignals')
  );

  return () => {
    unsub();
    for (const signalId of Array.from(peers.keys())) {
      cleanupPeer(signalId);
    }
  };
}
