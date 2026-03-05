# WebRTC Meet Demo

Simple "Meet-style" video call demo using:

- Browser WebRTC (`RTCPeerConnection`)
- Bun WebSocket signaling server
- Room code to join a call

## Run locally

```bash
cd /Users/gregson.murcia/dev/experiments/webrtc-meet-demo
bun run dev
```

Open [http://localhost:3000](http://localhost:3000) in two browser tabs (or two devices), use the same room code, and both participants will connect.

## Notes

- This demo is a custom room call (Meet-style UX), not a direct Google Meet integration.
- It uses STUN only (`stun.l.google.com:19302`) and mesh topology, suitable for small demos.
- If `wss://.../ws` fails in a tunnel, the app now falls back automatically to HTTP signaling (`/api/*`).
