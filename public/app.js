const joinScreen = document.getElementById("join-screen");
const callScreen = document.getElementById("call-screen");
const joinForm = document.getElementById("join-form");
const joinBtn = document.getElementById("join-btn");
const leaveBtn = document.getElementById("leave-btn");
const nameInput = document.getElementById("name-input");
const roomInput = document.getElementById("room-input");
const googleMeetForm = document.getElementById("google-meet-form");
const googleMeetInput = document.getElementById("google-meet-input");
const headlessForm = document.getElementById("headless-form");
const headlessMeetInput = document.getElementById("headless-meet-input");
const headlessNameInput = document.getElementById("headless-name-input");
const headlessPresentationInput = document.getElementById("headless-presentation-input");
const headlessModeInput = document.getElementById("headless-mode-input");
const headlessStealthInput = document.getElementById("headless-stealth-input");
const headlessChannelInput = document.getElementById("headless-channel-input");
const headlessJoinBtn = document.getElementById("headless-join-btn");
const headlessLeaveBtn = document.getElementById("headless-leave-btn");
const headlessRefreshBtn = document.getElementById("headless-refresh-btn");
const headlessClearLogsBtn = document.getElementById("headless-clear-logs-btn");
const headlessStatusEl = document.getElementById("headless-status");
const headlessLogsEl = document.getElementById("headless-logs");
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
let headlessPollTimer = 0;
let headlessLogsCursor = 0;
let isResetting = false;

nameInput.value = `Guest-${Math.floor(Math.random() * 900 + 100)}`;
roomInput.value = sanitizeRoom(window.location.hash.slice(1)) || makeRoomCode();

joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void joinCall();
});

googleMeetForm.addEventListener("submit", (event) => {
  event.preventDefault();
  openGoogleMeetFromInput();
});

if (headlessForm) {
  headlessForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void startHeadlessBot();
  });
}

if (headlessLeaveBtn) {
  headlessLeaveBtn.addEventListener("click", () => {
    void stopHeadlessBot();
  });
}

if (headlessRefreshBtn) {
  headlessRefreshBtn.addEventListener("click", () => {
    void refreshHeadlessState();
    void refreshHeadlessLogs();
  });
}

if (headlessClearLogsBtn) {
  headlessClearLogsBtn.addEventListener("click", () => {
    void clearHeadlessLogs();
  });
}

if (headlessStatusEl) {
  void refreshHeadlessState();
  void refreshHeadlessLogs();
  headlessPollTimer = window.setInterval(() => {
    void refreshHeadlessState();
    void refreshHeadlessLogs();
  }, 4_000);
}

leaveBtn.addEventListener("click", () => {
  void resetSession("Left call.");
});

window.addEventListener("beforeunload", () => {
  if (headlessPollTimer) {
    clearInterval(headlessPollTimer);
  }
  void resetSession("");
});

async function joinCall() {
  if (ws || localStream || signalingTransport !== "none") {
    return;
  }

  const manualMeetUrl = normalizeGoogleMeetUrl(roomInput.value, { allowCompactCode: false });
  if (manualMeetUrl) {
    openGoogleMeetUrl(manualMeetUrl);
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

function openGoogleMeetFromInput() {
  const meetUrl = normalizeGoogleMeetUrl(googleMeetInput.value, { allowCompactCode: true });
  openGoogleMeetUrl(meetUrl);
}

function openGoogleMeetUrl(meetUrl) {
  if (!meetUrl) {
    setStatus("Enter a valid Google Meet link or code.");
    return;
  }

  const win = window.open(meetUrl, "_blank", "noopener,noreferrer");
  if (!win) {
    setStatus("Popup blocked. Allow popups and try again.");
    return;
  }

  setStatus(`Opening ${meetUrl}`);
}

async function startHeadlessBot() {
  const rawTarget = (headlessMeetInput?.value || roomInput.value || "").trim();
  const meetingUrl = normalizeGoogleMeetUrl(rawTarget, { allowCompactCode: true });
  if (!meetingUrl) {
    setHeadlessStatus("Enter a valid Meet link or code.");
    return;
  }

  const displayName = (headlessNameInput?.value || nameInput.value || "").trim();
  const presentationUrl = (headlessPresentationInput?.value || "").trim();
  const headless = Boolean(headlessModeInput?.checked ?? true);
  const stealth = Boolean(headlessStealthInput?.checked ?? true);
  const channel = (headlessChannelInput?.value || "").trim().toLowerCase();

  setHeadlessButtonsDisabled(true);
  setHeadlessStatus("Starting bot...");

  try {
    const res = await fetch("/api/headless/join", {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        meetingUrl,
        displayName,
        presentationUrl,
        headless,
        stealth,
        channel
      })
    });

    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload.ok) {
      throw new Error(payload.error || `Failed to start bot (${res.status}).`);
    }

    renderHeadlessState(payload.state);
    await refreshHeadlessLogs();
  } catch (error) {
    setHeadlessStatus(`Bot error: ${toErrorMessage(error)}`);
    await refreshHeadlessLogs();
  } finally {
    setHeadlessButtonsDisabled(false);
  }
}

async function stopHeadlessBot() {
  setHeadlessButtonsDisabled(true);
  setHeadlessStatus("Stopping bot...");

  try {
    const res = await fetch("/api/headless/leave", {
      method: "POST"
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload.ok) {
      throw new Error(payload.error || `Failed to stop bot (${res.status}).`);
    }
    renderHeadlessState(payload.state);
    await refreshHeadlessLogs();
  } catch (error) {
    setHeadlessStatus(`Bot stop error: ${toErrorMessage(error)}`);
    await refreshHeadlessLogs();
  } finally {
    setHeadlessButtonsDisabled(false);
  }
}

async function refreshHeadlessState() {
  if (!headlessStatusEl) {
    return;
  }

  try {
    const res = await fetch("/api/headless/state", { cache: "no-store" });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload.ok) {
      throw new Error(payload.error || `State error (${res.status}).`);
    }
    renderHeadlessState(payload.state);
  } catch (error) {
    setHeadlessStatus(`State error: ${toErrorMessage(error)}`);
  }
}

function renderHeadlessState(state) {
  if (!state) {
    return;
  }

  if (state.status === "idle") {
    setHeadlessStatus("Bot idle.");
    return;
  }

  if (state.status === "starting") {
    setHeadlessStatus(`Bot starting: ${state.meetingUrl || "-"}`);
    return;
  }

  if (state.status === "joined") {
    const mode = state.headless ? "headless" : "headed";
    setHeadlessStatus(`Bot joined ${state.meetingUrl || "-"} (${mode}).`);
    return;
  }

  if (state.status === "error") {
    setHeadlessStatus(`Bot error: ${state.lastError || "unknown"}`);
    return;
  }

  setHeadlessStatus("Bot state unknown.");
}

function setHeadlessButtonsDisabled(disabled) {
  if (headlessJoinBtn) {
    headlessJoinBtn.disabled = disabled;
  }
  if (headlessLeaveBtn) {
    headlessLeaveBtn.disabled = disabled;
  }
  if (headlessRefreshBtn) {
    headlessRefreshBtn.disabled = disabled;
  }
}

function setHeadlessStatus(text) {
  if (headlessStatusEl) {
    headlessStatusEl.textContent = text;
  }
}

async function refreshHeadlessLogs() {
  if (!headlessLogsEl) {
    return;
  }

  try {
    const res = await fetch(`/api/headless/logs?after=${encodeURIComponent(headlessLogsCursor)}&limit=120`, {
      cache: "no-store"
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload.ok) {
      throw new Error(payload.error || `Logs error (${res.status}).`);
    }

    const nextCursor = Number(payload.cursor ?? 0);
    if (Number.isFinite(nextCursor) && nextCursor < headlessLogsCursor) {
      headlessLogsCursor = 0;
      headlessLogsEl.textContent = "Log stream restarted.";
    }

    const logs = Array.isArray(payload.logs) ? payload.logs : [];
    if (logs.length > 0) {
      if (headlessLogsEl.textContent === "No logs yet." || headlessLogsEl.textContent === "Log stream restarted.") {
        headlessLogsEl.textContent = "";
      }

      for (const entry of logs) {
        headlessLogsEl.textContent += `${formatLogEntry(entry)}\n`;
      }
      headlessLogsCursor = Number.isFinite(nextCursor) ? nextCursor : headlessLogsCursor;

      trimLogOutput();
      headlessLogsEl.scrollTop = headlessLogsEl.scrollHeight;
    } else if (!headlessLogsEl.textContent || headlessLogsEl.textContent.trim() === "") {
      headlessLogsEl.textContent = "No logs yet.";
    }
  } catch (error) {
    if (!headlessLogsEl.textContent || headlessLogsEl.textContent.trim() === "") {
      headlessLogsEl.textContent = "Could not fetch logs yet.";
    }
    console.warn("Headless logs fetch failed:", error);
  }
}

async function clearHeadlessLogs() {
  if (!headlessLogsEl) {
    return;
  }

  try {
    const res = await fetch("/api/headless/logs/clear", {
      method: "POST"
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload.ok) {
      throw new Error(payload.error || `Could not clear logs (${res.status}).`);
    }

    headlessLogsCursor = Number(payload.cursor ?? 0);
    headlessLogsEl.textContent = "No logs yet.";
    await refreshHeadlessLogs();
  } catch (error) {
    setHeadlessStatus(`Log clear error: ${toErrorMessage(error)}`);
  }
}

function formatLogEntry(entry) {
  const id = Number(entry?.id ?? 0);
  const at = typeof entry?.at === "string" ? entry.at : "";
  const level = String(entry?.level ?? "info").toUpperCase();
  const message = String(entry?.message ?? "");
  const shortTime = at ? at.replace("T", " ").replace("Z", " UTC") : "-";
  return `#${id} [${level}] ${shortTime} ${message}`;
}

function trimLogOutput() {
  if (!headlessLogsEl) {
    return;
  }
  const lines = headlessLogsEl.textContent.split("\n");
  const maxLines = 300;
  if (lines.length <= maxLines) {
    return;
  }
  headlessLogsEl.textContent = lines.slice(lines.length - maxLines).join("\n");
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

function normalizeGoogleMeetUrl(value, options = { allowCompactCode: true }) {
  const raw = (value || "").trim();
  if (!raw) {
    return "";
  }

  const extractedCode = extractMeetCode(raw, options.allowCompactCode);
  if (extractedCode) {
    return `https://meet.google.com/${extractedCode}`;
  }

  try {
    const parsed = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    if (parsed.hostname !== "meet.google.com") {
      return "";
    }
    if (!parsed.pathname || parsed.pathname === "/") {
      return "";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

function extractMeetCode(value, allowCompactCode = true) {
  const lower = value.toLowerCase();
  const withDashes = lower.match(/([a-z0-9]{3}-[a-z0-9]{4}-[a-z0-9]{3})/);
  if (withDashes?.[1]) {
    return withDashes[1];
  }

  if (!allowCompactCode) {
    return "";
  }

  const clean = lower.replace(/[^a-z0-9]/g, "");
  if (clean.length === 10) {
    return `${clean.slice(0, 3)}-${clean.slice(3, 7)}-${clean.slice(7, 10)}`;
  }

  return "";
}

function toErrorMessage(error) {
  if (error && typeof error === "object" && "message" in error) {
    return String(error.message);
  }
  return String(error || "Unknown error");
}

function makeRoomCode() {
  return Math.random().toString(36).slice(2, 8);
}
