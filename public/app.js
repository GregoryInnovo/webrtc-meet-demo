const joinScreen = document.getElementById("join-screen");
const callScreen = document.getElementById("call-screen");
const joinForm = document.getElementById("join-form");
const joinBtn = document.getElementById("join-btn");
const leaveBtn = document.getElementById("leave-btn");
const nameInput = document.getElementById("name-input");
const roomInput = document.getElementById("room-input");
const statusEl = document.getElementById("status");
const roomLabel = document.getElementById("room-label");
const participantLabel = document.getElementById("participant-label");
const localVideo = document.getElementById("local-video");
const remoteGrid = document.getElementById("remote-grid");

const rtcConfig = {
  iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }]
};

const peers = new Map();
const peerNames = new Map();

let ws = null;
let localStream = null;
let myClientId = "";
let activeRoom = "";
let signalingTransport = "none";
let pollLoopTimer = 0;
let isResetting = false;

nameInput.value = `Guest-${Math.floor(Math.random() * 900 + 100)}`;
roomInput.value = sanitizeRoom(window.location.hash.slice(1)) || makeRoomCode();

joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void joinCall();
});

leaveBtn.addEventListener("click", () => {
  void resetSession("Left call.");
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

  joinBtn.disabled = true;
  joinBtn.textContent = "Joining...";
  setStatus("Requesting camera and microphone...");

  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: true,
      audio: true
    });
  } catch (error) {
    console.error(error);
    setStatus("Camera/mic permission denied.");
    restoreJoinButton();
    activeRoom = "";
    return;
  }

  localVideo.srcObject = localStream;
  roomLabel.textContent = room;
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

  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
    localStream = null;
  }

  localVideo.srcObject = null;
  myClientId = "";
  activeRoom = "";

  toggleCallUi(false);
  restoreJoinButton();
  updateParticipantCount();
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

function makeRoomCode() {
  return Math.random().toString(36).slice(2, 8);
}
