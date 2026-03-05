const joinScreen = document.getElementById("join-screen");
const callScreen = document.getElementById("call-screen");
const joinForm = document.getElementById("join-form");
const joinBtn = document.getElementById("join-btn");
const leaveBtn = document.getElementById("leave-btn");
const muteBtn = document.getElementById("mute-btn");
const cameraBtn = document.getElementById("camera-btn");
const screenBtn = document.getElementById("screen-btn");
const nameInput = document.getElementById("name-input");
const roomInput = document.getElementById("room-input");
const statusEl = document.getElementById("status");
const roomLabel = document.getElementById("room-label");
const participantLabel = document.getElementById("participant-label");
const localVideo = document.getElementById("local-video");
const remoteGrid = document.getElementById("remote-grid");
const chatForm = document.getElementById("chat-form");
const chatInput = document.getElementById("chat-input");
const chatMessages = document.getElementById("chat-messages");

const rtcConfig = {
  iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }]
};

const peers = new Map();
const peerNames = new Map();

let ws = null;
let localStream = null;
let cameraTrack = null;
let micTrack = null;
let screenTrack = null;
let activeVideoTrack = null;
let myClientId = "";
let myName = "";
let activeRoom = "";
let signalingTransport = "none";
let pollLoopTimer = 0;
let isResetting = false;
let isMicMuted = false;
let isCameraBlocked = false;
let isScreenSharing = false;

nameInput.value = `Guest-${Math.floor(Math.random() * 900 + 100)}`;
roomInput.value = sanitizeRoom(window.location.hash.slice(1)) || makeRoomCode();
updateMediaButtons();

joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void joinCall();
});

leaveBtn.addEventListener("click", () => {
  void resetSession("Left call.");
});

muteBtn.addEventListener("click", () => {
  toggleMic();
});

cameraBtn.addEventListener("click", () => {
  toggleCamera();
});

screenBtn.addEventListener("click", () => {
  void toggleScreenShare();
});

chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void handleChatSubmit();
});

window.addEventListener("beforeunload", () => {
  void resetSession("");
});

async function joinCall() {
  if (ws || localStream || signalingTransport !== "none") {
    return;
  }

  const room = sanitizeRoom(roomInput.value);
  const name = sanitizeName(nameInput.value);

  if (!room) {
    setStatus("Please add a valid room code.");
    return;
  }

  roomInput.value = room;
  nameInput.value = name;
  activeRoom = room;
  myName = name;

  joinBtn.disabled = true;
  joinBtn.textContent = "Joining...";
  setStatus("Requesting camera and microphone...");

  try {
    const media = await navigator.mediaDevices.getUserMedia({
      video: true,
      audio: true
    });

    cameraTrack = media.getVideoTracks()[0] || null;
    micTrack = media.getAudioTracks()[0] || null;
    activeVideoTrack = cameraTrack;

    localStream = new MediaStream();
    if (micTrack) {
      localStream.addTrack(micTrack);
    }
    if (activeVideoTrack) {
      localStream.addTrack(activeVideoTrack);
    }

    isMicMuted = false;
    isCameraBlocked = false;
    isScreenSharing = false;
    applyTrackStates();
    updateMediaButtons();

    localVideo.srcObject = localStream;
  } catch (error) {
    console.error(error);
    setStatus("Camera/mic permission denied.");
    restoreJoinButton();
    activeRoom = "";
    myName = "";
    return;
  }

  roomLabel.textContent = room;
  clearChat();
  window.location.hash = room;

  try {
    await connectSignaling(room, name);
  } catch (error) {
    console.error(error);
    await resetSession("Could not connect to signaling server.");
  }
}

async function connectSignaling(room, name) {
  try {
    await connectViaWebSocket(room, name);
    signalingTransport = "ws";
    setStatus("Connected to signaling server via WebSocket.");
    return;
  } catch (wsError) {
    console.warn("WebSocket signaling failed, using polling fallback.", wsError);
    setStatus("WebSocket blocked by tunnel. Switching to HTTP fallback...");
  }

  signalingTransport = "poll";
  try {
    await connectViaPolling(room, name);
    setStatus("Connected to signaling server via HTTP fallback.");
  } catch (pollError) {
    signalingTransport = "none";
    throw pollError;
  }
}

function connectViaWebSocket(room, name) {
  return new Promise((resolve, reject) => {
    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const wsUrl =
      `${protocol}://${window.location.host}/ws?room=${encodeURIComponent(room)}` +
      `&name=${encodeURIComponent(name)}`;

    let settled = false;
    const earlySocket = new WebSocket(wsUrl);
    const timeout = window.setTimeout(() => {
      fail(new Error("Timed out waiting for WebSocket welcome."));
    }, 4500);

    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      earlySocket.removeEventListener("message", onEarlyMessage);
      earlySocket.removeEventListener("error", onEarlyError);
      earlySocket.removeEventListener("close", onEarlyClose);
      try {
        earlySocket.close();
      } catch {
        // Ignore close errors during fallback.
      }
      reject(error);
    };

    const onEarlyError = () => fail(new Error("WebSocket connection error."));
    const onEarlyClose = () => fail(new Error("WebSocket closed before welcome."));

    const onEarlyMessage = (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }

      if (payload.type !== "welcome") {
        return;
      }

      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);

      ws = earlySocket;
      ws.removeEventListener("message", onEarlyMessage);
      ws.removeEventListener("error", onEarlyError);
      ws.removeEventListener("close", onEarlyClose);
      ws.addEventListener("message", onSocketMessage);
      ws.addEventListener("close", onSocketClose);
      ws.addEventListener("error", onSocketError);

      signalingTransport = "ws";
      void handleServerMessage(payload)
        .then(resolve)
        .catch((error) => {
          signalingTransport = "none";
          ws = null;
          try {
            earlySocket.close();
          } catch {
            // Ignore close errors during failed bootstrap.
          }
          reject(error);
        });
    };

    earlySocket.addEventListener("message", onEarlyMessage);
    earlySocket.addEventListener("error", onEarlyError);
    earlySocket.addEventListener("close", onEarlyClose);
  });
}

async function connectViaPolling(room, name) {
  const res = await fetch("/api/join", {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      roomId: room,
      name
    })
  });

  if (!res.ok) {
    throw new Error(`Polling join failed with status ${res.status}.`);
  }

  const payload = await res.json();
  await handleServerMessage({
    type: "welcome",
    roomId: payload.roomId,
    clientId: payload.clientId,
    peers: payload.peers
  });

  pollLoop();
}

function onSocketClose() {
  if (signalingTransport !== "ws") {
    return;
  }
  void resetSession("Disconnected from signaling server.");
}

function onSocketError() {
  if (signalingTransport !== "ws") {
    return;
  }
  void resetSession("WebSocket signaling error.");
}

async function onSocketMessage(event) {
  let payload;
  try {
    payload = JSON.parse(event.data);
  } catch {
    return;
  }

  await handleServerMessage(payload);
}

async function handleServerMessage(payload) {
  if (payload.type === "welcome") {
    myClientId = payload.clientId;
    toggleCallUi(true);
    setStatus(`Joined room ${payload.roomId}.`);

    for (const peer of payload.peers ?? []) {
      peerNames.set(peer.id, peer.name);
      await startConnection(peer.id, peer.name, true);
    }

    updateParticipantCount();
    updateMediaButtons();
    return;
  }

  if (payload.type === "peer-joined" && payload.peer) {
    peerNames.set(payload.peer.id, payload.peer.name);
    const peer = peers.get(payload.peer.id);
    if (peer) {
      peer.name = payload.peer.name;
      peer.nameTag.textContent = payload.peer.name;
    }
    setStatus(`${payload.peer.name} joined.`);
    updateParticipantCount();
    return;
  }

  if (payload.type === "peer-left" && payload.peerId) {
    peerNames.delete(payload.peerId);
    removePeer(payload.peerId);
    setStatus("A participant left.");
    updateParticipantCount();
    return;
  }

  if (payload.type === "signal" && payload.from && payload.signal) {
    await handleSignal(payload.from, payload.signal);
    return;
  }

  if (payload.type === "chat" && payload.text) {
    const senderName = sanitizeName(payload.name || peerNames.get(payload.from) || "Participant");
    if (payload.from) {
      peerNames.set(payload.from, senderName);
    }
    appendChatMessage({
      name: senderName,
      text: payload.text,
      isMine: false,
      sentAt: payload.sentAt
    });
  }
}

function pollLoop() {
  if (signalingTransport !== "poll") {
    return;
  }

  const url = `/api/poll?room=${encodeURIComponent(activeRoom)}&clientId=${encodeURIComponent(myClientId)}`;

  void fetch(url, { cache: "no-store" })
    .then(async (res) => {
      if (!res.ok) {
        throw new Error(`Polling failed with status ${res.status}.`);
      }
      const payload = await res.json();
      for (const message of payload.messages ?? []) {
        await handleServerMessage(message);
      }
    })
    .catch(async (error) => {
      console.error(error);
      await resetSession("HTTP fallback disconnected.");
    })
    .finally(() => {
      if (signalingTransport !== "poll") {
        return;
      }
      pollLoopTimer = window.setTimeout(pollLoop, 900);
    });
}

async function startConnection(peerId, name, initiator) {
  if (peerId === myClientId) {
    return null;
  }

  const peer = ensurePeer(peerId, name);

  if (!initiator) {
    return peer;
  }

  try {
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    await sendSignal(peerId, { type: "offer", sdp: offer });
  } catch (error) {
    console.error(error);
    setStatus(`Could not create offer for ${peer.name}.`);
  }

  return peer;
}

function ensurePeer(peerId, name = peerNames.get(peerId) || "Participant") {
  const existing = peers.get(peerId);
  if (existing) {
    if (name && existing.name !== name) {
      existing.name = name;
      existing.nameTag.textContent = name;
    }
    return existing;
  }

  const pc = new RTCPeerConnection(rtcConfig);
  const stream = new MediaStream();
  const tile = createRemoteTile(peerId, name, stream);

  const peer = {
    id: peerId,
    name,
    pc,
    stream,
    pendingCandidates: [],
    container: tile.container,
    nameTag: tile.nameTag
  };

  peers.set(peerId, peer);
  remoteGrid.appendChild(tile.container);

  if (localStream) {
    localStream.getTracks().forEach((track) => {
      pc.addTrack(track, localStream);
    });
  }

  pc.ontrack = (event) => {
    const [remoteStream] = event.streams;
    if (!remoteStream) {
      return;
    }
    for (const track of remoteStream.getTracks()) {
      const alreadyAdded = stream.getTracks().some((t) => t.id === track.id);
      if (!alreadyAdded) {
        stream.addTrack(track);
      }
    }
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      void sendSignal(peerId, {
        type: "candidate",
        candidate: event.candidate.toJSON()
      });
    }
  };

  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if (state === "failed" || state === "disconnected" || state === "closed") {
      removePeer(peerId);
      peerNames.delete(peerId);
      updateParticipantCount();
    }
  };

  updateParticipantCount();
  return peer;
}

async function handleSignal(peerId, signal) {
  const peer = ensurePeer(peerId);
  if (!peer) {
    return;
  }

  try {
    if (signal.type === "offer" && signal.sdp) {
      await peer.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      await flushPendingCandidates(peer);

      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      await sendSignal(peerId, { type: "answer", sdp: answer });
      return;
    }

    if (signal.type === "answer" && signal.sdp) {
      await peer.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      await flushPendingCandidates(peer);
      return;
    }

    if (signal.type === "candidate" && signal.candidate) {
      if (peer.pc.remoteDescription) {
        await peer.pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      } else {
        peer.pendingCandidates.push(signal.candidate);
      }
    }
  } catch (error) {
    console.error(error);
    setStatus(`Signal error with ${peer.name}.`);
  }
}

async function flushPendingCandidates(peer) {
  for (const candidate of peer.pendingCandidates) {
    await peer.pc.addIceCandidate(new RTCIceCandidate(candidate));
  }
  peer.pendingCandidates = [];
}

async function sendSignal(target, signal) {
  if (signalingTransport === "ws") {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    ws.send(
      JSON.stringify({
        type: "signal",
        target,
        signal
      })
    );
    return;
  }

  if (signalingTransport === "poll") {
    const res = await fetch("/api/signal", {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        roomId: activeRoom,
        from: myClientId,
        target,
        signal
      })
    });
    if (!res.ok) {
      throw new Error(`Polling signal failed with status ${res.status}.`);
    }
  }
}

async function sendChat(text) {
  if (signalingTransport === "ws") {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not open for chat.");
    }

    ws.send(
      JSON.stringify({
        type: "chat",
        text
      })
    );
    return;
  }

  if (signalingTransport === "poll") {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        roomId: activeRoom,
        from: myClientId,
        text
      })
    });
    if (!res.ok) {
      throw new Error(`Polling chat failed with status ${res.status}.`);
    }
  }
}

async function handleChatSubmit() {
  if (!activeRoom || !myClientId) {
    return;
  }

  const text = sanitizeChatText(chatInput.value);
  if (!text) {
    return;
  }

  chatInput.value = "";

  appendChatMessage({
    name: myName || "You",
    text,
    isMine: true,
    sentAt: Date.now()
  });

  try {
    await sendChat(text);
  } catch (error) {
    console.error(error);
    setStatus("Could not send message.");
  }
}

function appendChatMessage({ name, text, isMine, sentAt }) {
  const container = document.createElement("article");
  container.className = `chat-message ${isMine ? "mine" : "remote"}`;

  const meta = document.createElement("span");
  meta.className = "chat-meta";
  meta.textContent = `${isMine ? "You" : name} • ${formatTime(sentAt)}`;

  const body = document.createElement("p");
  body.textContent = text;

  container.appendChild(meta);
  container.appendChild(body);

  chatMessages.appendChild(container);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function clearChat() {
  chatMessages.textContent = "";
}

function createRemoteTile(peerId, name, stream) {
  const container = document.createElement("div");
  container.className = "remote-tile";
  container.dataset.peerId = peerId;

  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.srcObject = stream;

  const nameTag = document.createElement("span");
  nameTag.textContent = name;

  container.appendChild(video);
  container.appendChild(nameTag);

  return { container, nameTag };
}

function removePeer(peerId) {
  const peer = peers.get(peerId);
  if (!peer) {
    return;
  }

  peer.pc.ontrack = null;
  peer.pc.onicecandidate = null;
  peer.pc.onconnectionstatechange = null;
  peer.pc.close();
  peer.container.remove();
  peers.delete(peerId);
}

function toggleMic() {
  if (!micTrack) {
    return;
  }

  isMicMuted = !isMicMuted;
  micTrack.enabled = !isMicMuted;
  updateMediaButtons();
  setStatus(isMicMuted ? "Microphone muted." : "Microphone unmuted.");
}

function toggleCamera() {
  if (!activeVideoTrack) {
    return;
  }

  isCameraBlocked = !isCameraBlocked;
  activeVideoTrack.enabled = !isCameraBlocked;
  updateMediaButtons();
  setStatus(isCameraBlocked ? "Camera blocked." : "Camera enabled.");
}

async function toggleScreenShare() {
  if (isScreenSharing) {
    await stopScreenShare(true);
    return;
  }

  await startScreenShare();
}

async function startScreenShare() {
  if (!localStream) {
    return;
  }

  if (!navigator.mediaDevices?.getDisplayMedia) {
    setStatus("Screen sharing is not supported in this browser.");
    return;
  }

  try {
    const displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false
    });

    const nextScreenTrack = displayStream.getVideoTracks()[0] || null;
    if (!nextScreenTrack) {
      setStatus("Could not capture screen.");
      return;
    }

    screenTrack = nextScreenTrack;
    screenTrack.onended = () => {
      void stopScreenShare(true);
    };

    isScreenSharing = true;
    await switchOutgoingVideoTrack(screenTrack);
    updateMediaButtons();
    setStatus("Screen sharing started.");
  } catch (error) {
    if (error && error.name === "NotAllowedError") {
      setStatus("Screen sharing was canceled.");
      return;
    }
    console.error(error);
    setStatus("Could not start screen sharing.");
  }
}

async function stopScreenShare(showStatus) {
  if (!screenTrack && !isScreenSharing) {
    return;
  }

  const previousTrack = screenTrack;
  screenTrack = null;
  isScreenSharing = false;

  if (previousTrack) {
    previousTrack.onended = null;
    if (previousTrack.readyState !== "ended") {
      previousTrack.stop();
    }
  }

  await switchOutgoingVideoTrack(cameraTrack);
  updateMediaButtons();

  if (showStatus) {
    setStatus("Screen sharing stopped.");
  }
}

async function switchOutgoingVideoTrack(nextTrack) {
  if (!localStream) {
    return;
  }

  const currentTrack = activeVideoTrack;
  if (currentTrack && currentTrack !== nextTrack) {
    localStream.removeTrack(currentTrack);
  }

  activeVideoTrack = nextTrack || null;

  if (nextTrack) {
    const exists = localStream.getVideoTracks().some((track) => track.id === nextTrack.id);
    if (!exists) {
      localStream.addTrack(nextTrack);
    }
    nextTrack.enabled = !isCameraBlocked;
  }

  const updates = [];
  for (const peer of peers.values()) {
    const videoSender = peer.pc
      .getSenders()
      .find((sender) => sender.track && sender.track.kind === "video");

    if (videoSender) {
      updates.push(videoSender.replaceTrack(nextTrack || null));
      continue;
    }

    if (nextTrack) {
      peer.pc.addTrack(nextTrack, localStream);
    }
  }

  if (updates.length > 0) {
    try {
      await Promise.all(updates);
    } catch (error) {
      console.error(error);
      setStatus("Could not switch video source for all participants.");
    }
  }

  localVideo.srcObject = localStream;
}

function applyTrackStates() {
  if (micTrack) {
    micTrack.enabled = !isMicMuted;
  }

  if (activeVideoTrack) {
    activeVideoTrack.enabled = !isCameraBlocked;
  }
}

function updateMediaButtons() {
  const connected = Boolean(localStream && activeRoom);

  muteBtn.textContent = isMicMuted ? "Unmute mic" : "Mute mic";
  muteBtn.classList.toggle("active", isMicMuted);
  muteBtn.disabled = !connected || !micTrack;

  cameraBtn.textContent = isCameraBlocked ? "Turn on camera" : "Turn off camera";
  cameraBtn.classList.toggle("active", isCameraBlocked);
  cameraBtn.disabled = !connected || !activeVideoTrack;

  screenBtn.textContent = isScreenSharing ? "Stop sharing" : "Share screen";
  screenBtn.classList.toggle("active", isScreenSharing);
  screenBtn.disabled = !connected || (!cameraTrack && !isScreenSharing);

  chatInput.disabled = !connected;
}

async function resetSession(statusMessage) {
  if (isResetting) {
    return;
  }
  isResetting = true;

  const prevTransport = signalingTransport;
  signalingTransport = "none";

  if (pollLoopTimer) {
    clearTimeout(pollLoopTimer);
    pollLoopTimer = 0;
  }

  if (ws) {
    const socket = ws;
    ws = null;
    try {
      socket.close();
    } catch {
      // Ignore socket close errors during cleanup.
    }
  }

  if (prevTransport === "poll" && activeRoom && myClientId) {
    try {
      await fetch("/api/leave", {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify({
          roomId: activeRoom,
          clientId: myClientId
        })
      });
    } catch {
      // Ignore leave errors while tearing down.
    }
  }

  for (const peerId of [...peers.keys()]) {
    removePeer(peerId);
  }
  peerNames.clear();

  if (screenTrack) {
    screenTrack.onended = null;
    if (screenTrack.readyState !== "ended") {
      screenTrack.stop();
    }
  }

  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
    localStream = null;
  }

  if (cameraTrack && cameraTrack.readyState !== "ended") {
    cameraTrack.stop();
  }

  cameraTrack = null;
  micTrack = null;
  screenTrack = null;
  activeVideoTrack = null;
  isMicMuted = false;
  isCameraBlocked = false;
  isScreenSharing = false;

  localVideo.srcObject = null;
  myClientId = "";
  myName = "";
  activeRoom = "";

  clearChat();
  toggleCallUi(false);
  restoreJoinButton();
  updateParticipantCount();
  updateMediaButtons();
  if (statusMessage) {
    setStatus(statusMessage);
  }

  isResetting = false;
}

function setStatus(value) {
  statusEl.textContent = value;
}

function restoreJoinButton() {
  joinBtn.disabled = false;
  joinBtn.textContent = "Join call";
}

function toggleCallUi(inCall) {
  joinScreen.classList.toggle("hidden", inCall);
  callScreen.classList.toggle("hidden", !inCall);
}

function updateParticipantCount() {
  const total = (localStream ? 1 : 0) + peerNames.size;
  if (!activeRoom) {
    participantLabel.textContent = "Disconnected.";
    roomLabel.textContent = "-";
    return;
  }
  participantLabel.textContent = `${total} participant${total === 1 ? "" : "s"} in room ${activeRoom}`;
}

function sanitizeRoom(value) {
  return (value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "")
    .slice(0, 32);
}

function sanitizeName(value) {
  const cleaned = (value || "")
    .trim()
    .replace(/[^a-zA-Z0-9 _-]/g, "")
    .slice(0, 24);
  return cleaned || `Guest-${Math.floor(Math.random() * 900 + 100)}`;
}

function sanitizeChatText(value) {
  return (value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function formatTime(value) {
  const date = value ? new Date(value) : new Date();
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function makeRoomCode() {
  return Math.random().toString(36).slice(2, 8);
}
