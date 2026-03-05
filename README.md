# WebRTC Meet Demo

Simple "Meet-style" video call demo using:

- Browser WebRTC (`RTCPeerConnection`)
- Bun WebSocket signaling server
- Room code to join a call

## Run locally

```bash
cd /Users/gregson.murcia/dev/experiments/webrtc-meet-demo
bun install
bun run dev
```

Open [http://localhost:3000](http://localhost:3000) in two browser tabs (or two devices), use the same room code, and both participants will connect.

You can also use the **Join Google Meet** section in the UI to open a Meet link/code directly (for example `zjz-xbrz-voj`).
You may also paste a Meet URL/code in the main **Room code** field and press **Join call** to open Meet manually.

## Headless Meet bot (localhost control)

Install Chromium for Playwright once:

```bash
cd /Users/gregson.murcia/dev/experiments/webrtc-meet-demo
bun run install:browser
```

Then open `http://localhost:3000` and use **Headless Meet Bot (localhost)**:

- `Start bot`: joins the provided Meet link/code using local Playwright browser automation
- `Stop bot`: closes the bot browser session
- `Refresh state`: reads bot status from `/api/headless/state`
- `Bot logs`: live log viewer from `/api/headless/logs` with clear button
- `Browser channel`: choose `chrome` (recommended) or `chromium` for headless launch
- `Presentation URL` (optional): Google Slides URL to include in chat text (and prepare tab if screen share is enabled)
- On join failures, screenshot/HTML debug artifacts are written to `.meet-bot-debug/`
- `Use stealth anti-detection mode`: enables user-agent/init-script hardening for headless sessions
- After join, bot sends chat message (can include presentation URL) and ensures mic/camera are turned on

Tips:

- If Google requires login, uncheck headless mode once, sign in manually, then reuse headless mode.
- Profile is persisted in `.meet-bot-profile` (or set `MEET_BOT_PROFILE_DIR`).
- You can force channel by env with `MEET_BOT_CHANNEL=chrome` (or `chromium`).
- Headless retries once by default on Meet-side blocks/timeouts (`MEET_BOT_HEADLESS_RETRIES`, max `3`).
- Default chat message is `Hello soy Greg bot` (`MEET_BOT_CHAT_MESSAGE` to override).
- Optional presentation URL by env: `MEET_BOT_PRESENTATION_URL=https://docs.google.com/presentation/d/...`
- Include presentation URL in chat text: `MEET_BOT_INCLUDE_PRESENTATION_IN_CHAT=true|false`
- Presentation text label: `MEET_BOT_PRESENTATION_LABEL=Presentacion`
- Keep mic/camera on after join: `MEET_BOT_ENSURE_MIC_CAMERA_ON=true|false`
- Screen sharing is now disabled by default (`MEET_BOT_SHARE_SCREEN_ON_JOIN=true` to re-enable)
- Optional capture flags:
  - `MEET_BOT_AUTO_SELECT_TAB_TITLE=Google Slides`
  - `MEET_BOT_AUTO_SELECT_DESKTOP_SOURCE=Entire screen`
- Toggle post-join actions with:
  - `MEET_BOT_SEND_CHAT_ON_JOIN=true|false`
  - `MEET_BOT_SHARE_SCREEN_ON_JOIN=true|false`
- Some meetings/accounts still block fully headless sessions at Meet side; in that case use headed mode.

## Notes

- This demo is a custom room call (Meet-style UX), not a direct Google Meet integration.
- It uses STUN only (`stun.l.google.com:19302`) and mesh topology, suitable for small demos.
- If `wss://.../ws` fails in a tunnel, the app now falls back automatically to HTTP signaling (`/api/*`).
