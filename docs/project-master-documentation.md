# Yatai

This is the current description of the product, the running system, and how the pieces fit. Older pages in this folder that describe a public web app are historical. The app people open is the desktop build.

Yatai is a one-to-one desktop room. Two people who already know each other keep a voice call, a screen, and a chat in one Mac or Windows window. The address of that room is the other person, not a meeting link and not a server full of channels.

The product name on the window is Yatai. The bundle identifier is `com.mycord.shell`. The binary is `mycord-desktop`. The repository is still named dcmax.

## 1. Who it is for

The fit is two desks.

A study pair, a long-distance friendship, a couple who both work from home, or a tutor and a student. One of them can be on a Mac and the other on Windows. They open the friend, talk, and look at a screen while they keep doing whatever they were doing. The thread is still there after the call ends.

That is a different job from the products around it.

| Product | The job it already owns | What a pair gives up | What Yatai does instead |
| --- | --- | --- | --- |
| Discord | Drop-in voice for a group, and a DM call | A server to run. A free screen share is capped at 720p / 30 fps unless someone pays for Nitro | The pair is the whole product. No server roles |
| WhatsApp | People already on a phone | The desktop app is a mirror of the phone | A desktop room, with the screen as a first-class path |
| FaceTime | Apple households | Windows joins as a browser guest, and only if an Apple account starts the call | Mac and Windows are both the real app |
| Zoom, Google Meet | A scheduled meeting | A link, a lobby, and on Zoom’s free plan a 40-minute cap for a group | No clock and no lobby. The friend is the address |
| Slack huddle | A quick call inside company chat | The free plan is two people and 30 minutes, and the company is already in Slack | Useful only for a pair that does not live in Slack |
| Tuple | Two engineers driving one machine | About $30 a person a month, and the other person can use your keyboard | Yatai shows a screen. It does not hand over the keyboard |
| Pop, Hopp | The same pairing job, often cheaper | A guest can join from a link, and both people can control the screen | A friend list and a stored thread, without remote control |

Prices and caps were taken from those products’ own pages and help docs in December 2026. Discord’s cap is from its Go Live article (updated 19 June 2026). Slack’s free huddle limit is from Slack’s huddle FAQ. Tuple’s price is from its pricing page.

```mermaid
flowchart LR
  subgraph fit["Lead with this"]
    desks["Two desks\nMac and Windows"]
  end
  subgraph later["A smaller fit"]
    pair["Two people reviewing work\nscreen is for showing"]
  end
  subgraph leave["Leave these alone for now"]
    company["A company replacing Zoom"]
    phone["A family on phones"]
    guild["A game server"]
  end
  desks --> pair
  desks -.-> leave
```

Do not pitch Yatai as a company platform yet. There is no guest link, no group larger than two, no admin console, no phone app, and no recording. A company that already has Slack or Teams will not move for this. The first people to talk to are a campus pair, a long-distance pair, or a tutor, on a mix of Mac and Windows, who are tired of running a Discord server for a friendship of two.

Do not claim it is more private than WhatsApp. Messages are stored for the account. Voice rides LiveKit. The direct picture stays between the two computers when that path opens, and otherwise rides the LiveKit screen-share track.

## 2. What the app actually does

### Account

Email is only for sign-in. The username is the public name, two to 32 characters, letters, numbers, underscore, or hyphen. An optional display name, up to 32 characters, is what friends see above the username. An empty display name shows only `@username`. A photo is a JPEG data URL, resized in the app to 128 pixels, and stored on the account.

The password is turned into a proof on the device: PBKDF2-HMAC-SHA256, 100,000 iterations, a 16-byte salt, a 32-byte hash. The account service does not hash the password itself. That split exists because the earlier Cloudflare worker could not spend the CPU to hash, and the same request shape still runs on the VPS. The service stores only `proofCheck`, the SHA-256 of the proof, so a copy of the database cannot be used to sign in. Accounts saved with the raw proof in `passwordHash` are rewritten the first time the service starts, and on their next sign-in.

Sign-in allows 20 requests per address every 10 minutes, register 10 an hour, and search 60 a minute. The address is the last entry nginx adds to `X-Forwarded-For`. Past the limit the service answers 429.

A session is 32 random bytes. The database stores the SHA-256 of it. Sessions last 30 days. Sign-in with an unknown account is given a stable dummy salt so the timing does not reveal whether the email exists.

### Friends

Search matches username or display name, including a leading `@`. It returns any matching account, whether or not that person is in the app right now, up to eight people, with display name and photo. A request can be asked, accepted, rejected, or cancelled. Only friends whose request was accepted appear in Friends and in Direct Messages. Someone who merely joins a call is not inserted into the friend list.

### Chat

Messages are stored in MongoDB. Each one has an id, a pair, a sender, a recipient, text of 1 to 2,000 characters, and a time. The pair key is the two usernames, lowercased, sorted, and joined with `|`.

The signed-in app also holds one WebSocket, in the Rust process, to `/live?session=…`. After a message is saved, the service pushes it to the other person’s socket. Typing is a small push on that same socket, sent when the composer goes from empty to text and refreshed while they keep typing. The desktop still polls `/chat` so a dropped socket catches up. A message that arrives both ways is kept once, by id.

The typing bubble is CSS. It shows only for the person whose thread is open.

### Call

The phone beside a friend starts or joins the pair room. The room name is `yatai-` plus the two usernames, sorted and lowercased, cut to 64 characters. During a call the sidebar's Messages button brings the chats to the front without leaving the call; the phone button, which carries a green dot while a call is up, and a "Return" button in the chat title bar go back to it. With no call the phone button is disabled.

Voice is the LiveKit microphone. Screen audio is a separate screenshare-audio track on the LiveKit path, and Opus packets beside the picture on the direct path. The watcher mixes the direct-path screen audio into WebRTC's own output through a render pre-processor in the patched `webrtc-sys` (`create_render_mix`), so the echo canceller hears it as far-end sound and keeps it out of the watcher's microphone. That only happens while WebRTC's output runs at 48 kHz. Otherwise, or with `YATAI_SCREEN_AUDIO=cpal`, the sound plays on its own output stream as before, outside the echo canceller. The log line `screen audio: call output runs at … Hz` shows which applies. While a call is up, the app tells the account service it is live, about every four seconds, so the friend’s phone can turn green. Ending the call tombstones that record so a late heartbeat cannot recreate the ring. A non-friend is rejected.

Escape during a call does not hang up. Closing the chat underneath a call does not leave the room.

Escape closes one layer at a time: the settings dialog (its photo menu first), then a menu or popover, then full screen, and only then the open chat. Every menu and popover also closes on a press outside it. Picking a resolution, frame rate or bitrate goes back to the stream options list; picking a device closes its list.

The sharer sees their own share. While sharing, the engine decodes the stream it sends on a thread of its own (`SharePreview` in `app.rs`) and keeps the newest frame on the stage; the window draws it when no watched picture is waiting. It is the encoded picture, so it shows what the watcher gets. If that decoder falls behind, it skips to the next keyframe rather than show a broken frame. The window reports "watching" only for a watched picture, not for this preview.

The window cuts holes in the native picture where its own controls sit (`stage_rect`). A control counts as hidden only by its effective opacity, the product of its own and its parents' up to the call panel. Before that, the cards inside the faded full-screen stack still reported full opacity, so their holes stayed open as two black boxes. While anything animates, the window re-sends the holes every frame for about half a second. In full screen, the controls stay up while a menu is open or the pointer is on them. The settings dialog has a hole of its own, so it is not drawn under the picture. On the Mac the holes are merged into one shape before they are cut (`stage_view.m`); cut with the even-odd rule, two overlapping holes cancelled and the picture showed where the cards overlapped the name pill. The name pill moves to the right when the cards sit in the bottom-left corner. A dropped card stack glides to the nearest corner, 12 px in from the edge, or 20 px in full screen.

If the screen encoder stops in the middle of a share (a GPU wait that timed out, a display change, a driver reset), the share loop starts a new one on the same link. Its first frame is a keyframe, so the watcher picks up again by itself. The reason is written to the session log as `screen encoder stopped: …`. Before this change the reason went only to stderr, and the share loop ended without a word: the sharer still saw "sharing" while the watcher saw black. After four restarts in a minute, or if the screen has changed size, the share ends and the window says why.

The call screen shows profile photos: your own for your tile, and friends' photos by username. A participant's name in a call is their username, because the call token sets no display name.

A Windows share draws the cursor into the picture, as the Mac capture does. Each frame still carries the pointer's position, meant for an overlay the watcher would draw, but no watcher draws it.

Motion lives in `styles.css` under "Motion and feedback": one set of durations and easings, hover and pressed states for every control, enter and exit animations for menus, popovers, the settings dialog and the screens. `usePresence` in `ui.tsx` keeps a closing layer mounted while it animates out. Everything collapses to an instant change under the system's reduce-motion setting.

### Picture

```mermaid
flowchart TD
  cap["Capture the chosen screen"] --> enc["Encode"]
  enc --> hand{"Previous frame still encoding?"}
  hand -->|yes| loss["Count a loss and ask for a keyframe"]
  hand -->|no| send["Submit the frame"]
  send --> path{"QUIC open, direct or through the relay?"}
  path -->|yes| peer["Other Yatai window"]
  path -->|no| lk["LiveKit screen-share track"]
  lk --> peer
  loss --> enc
```

The two apps exchange addresses on the LiveKit data channel and try to punch a direct QUIC connection. The video bytes do not go through the account service on that path. Each app's socket is dual-stack (`src/dual.rs`), so a card lists LAN IPv4, Tailscale, the STUN-mapped public IPv4 and every public IPv6 address. IPv6 has no NAT, which lets two machines on different networks (most Indian mobile and fibre lines have IPv6) connect directly where IPv4 needs the relay. Both sides punch: the watcher sends toward the sharer's addresses, re-sends its card once it has the sharer's, and the sharer then sends a burst toward the watcher's addresses from its QUIC socket, which opens its NAT or IPv6 firewall for the watcher's dial. The watcher dials every address at once, 150 ms apart in rank order. When none answers, the picture relay takes over: a small UDP forwarder in the account service (`workers/token/relay.js`). Both apps register with it from the socket their QUIC connection uses, with a ticket `/token` signed for that friend room. The relay is dialed 1.5 s after the direct addresses; the first connection the sharer opens the picture stream on wins. QUIC runs end to end through the relay, so the relay copies encrypted packets it cannot read, and the watcher still pins the sharer's certificate. Everything that keeps the direct picture live, including the link meter and BBR, works the same through it. When neither opens within 7 s (4 s with no relay), capture continues and the other app watches the LiveKit screen-share track instead.

The watcher ends a share when the sharer closes the connection. As a backstop for a sharer that vanished, it also ends it when the sharer's once-a-second cards have stopped for 2.5 s and nothing has arrived on the link for 10 s. The cards come through LiveKit and can be late while the picture is fine, and a hotspot can go quiet for a few seconds and recover. `picture direct: the link was silent for N ms` in the log marks such a gap, and `share loop: N ms since the last tick` on the sharer marks one the sharer caused.

Scheduled keyframes come every 4 s (`AppConfig::gop_frames`). Recovery does not wait for them: the watcher asks for one on a missing frame or a failed decode, the sender after skipping frames, and LiveKit's receiver on its own path.

The desktop app draws a picture as soon as it falls due (`Engine::picture_due`, polled every 2 ms), and redraws at least every 16 ms for placement. A fixed 16 ms draw loop managed about 52 of a 58 fps stream.

On the direct path, frames travel in order on one QUIC stream. A lost packet holds back the frames behind it until it is resent. Nothing is skipped, but on a weak link the picture can fall seconds behind. The direct socket asks the OS for a 4 MB receive buffer and a 1 MB send buffer, so a keyframe burst at high bitrate is not dropped by the OS before QUIC sees it.

The sharer keeps that delay short by following the link (`src/link.rs`). Every quarter second the sharing bridge checks whether it waited on QUIC for most of that time. Half a second of waiting means the link is slower than the encoder, and the rate QUIC actually delivered, minus resent packets, goes to the share loop. The encoder then aims at 80% of it at once, keeping the frame rate. At the 1.5 Mbps floor, a link that still carries less halves the frame rate, down to 15. The usual climb tries higher again after five clear seconds. QUIC's own queue is held to twice its congestion window, and the loopback pipe from the encoder to 256 KB, so a slow link backs up into the encoder rather than into seconds of old pictures. The direct path uses BBR, not Cubic. Cubic halves its rate on every lost packet, so a lossy hotspot carried a fraction of what it could. `YATAI_CC=cubic` brings Cubic back for comparison.

In a simulator (`paced_survey`: a 6 Mbps link with 40 ms round trip and 20 Mbps chosen), a fixed bitrate left the picture 3 to 4 s behind. Following the link brought that to 0.05–0.35 s with no loss. With 1% loss it was 0.05–0.07 s with BBR and about 2 s with Cubic. Without a bottleneck the chosen 20 Mbps is kept. None of this has been measured on a real call yet.

`src/frames.rs` holds a second transport that sends one QUIC stream per frame and skips a frame that is late. It is switched off: `production_alpn()` offers only the single-stream protocol, and builds with and without it fall back to the single stream. On a simulated 40 ms link with 1% loss at about 5 Mbps, it showed 124 of 240 frames with a 1.1 s freeze, where the single stream showed 237 frames about 2.5 s late. Skipping frames only helps once the bitrate follows what the link can carry. To compare the two paths, run `cargo test --release --lib lossy_survey -- --ignored --nocapture` in `apps/native-sender`.

On the screen track, repeated loss eases the bitrate. The floor is 800 kbps. Frame rate is not reduced to recover. A keyframe is requested when the handoff is busy.

## 3. System

```mermaid
flowchart TB
  subgraph desk["Each computer"]
    ui["React window\napps/desktop"]
    rust["Rust engine\napps/native-sender"]
    ui -->|"Tauri commands"| rust
  end

  rust --> api["Node account service\nworkers/token/server.js"]
  rust --> lk["LiveKit Cloud"]
  api --> mongo["MongoDB database mycord"]
  rust -. "direct picture" .-> rust
```

The React window cannot fetch the account service. Its content security policy is `default-src 'self'`, with inline styles and data-URL images allowed. Auth, people, friends, chat, call presence, and the live socket are Tauri commands. The socket library is `tokio-tungstenite` inside the desktop process. If the socket drops, it retries at 1, 2, 4, then at most 10 seconds. Sign-out bumps a generation counter so the old loop stops.

### Repository

| Path | What it is now |
| --- | --- |
| `apps/desktop` | The Yatai window. Tauri 2, React, the CSS. `App.tsx` holds the state and effects. `CallView`, `HomeView`, `AuthScreen` and `SettingsModal` draw the screens, and `model.ts`, `format.ts` and `ui.tsx` hold shared types, helpers and small components. `?preview=login`, `call`, `typing` and the rest show each screen in a plain browser under `npm run dev` |
| `apps/native-sender` | The call engine: LiveKit, capture, the direct picture, account client |
| `workers/token` | The account service. `src/index.js` is the route logic. `server.js` runs it under Node |
| `docs` | This document |

`apps/native-sender/vendor/webrtc-sys` is LiveKit’s WebRTC glue. Treat it as a dependency, not as product code.

### Account service routes

All of these except `/health` and the socket are `POST`. `/health` is `GET` and returns `{"ok":true}`.

| Route | Role |
| --- | --- |
| `/register` | Create an account from a password proof, username, email, and date of birth |
| `/login` | `prepare: true` returns salt and iterations. The next call sends the proof |
| `/session` | Check a stored session and return the public account |
| `/logout` | End the session |
| `/here` | Heartbeat. Updates `lastSeen` |
| `/profile` | Change display name, username, password proof, or photo |
| `/people` | Search accounts by username or display name |
| `/circle` | List, ask, accept, reject, or cancel a friend request |
| `/chat` | `send`, `sync`, or `type` |
| `/call` | `live`, `end`, or `list` for the pair ring |
| `/token` | Mint a LiveKit token. Needs a session. The identity is the account username, and the room must be the pair room of that account and an accepted friend. With the relay on, it also returns `udpRelay` (host:port) and `relayTicket`, valid for that room and username until the LiveKit token expires. The command-line tools and the older egui shell send no session, so they cannot join |
| `/live` | WebSocket upgrade. The query carries the session |

```mermaid
sequenceDiagram
  participant A as Yatai A
  participant S as Account service
  participant M as MongoDB
  participant B as Yatai B

  A->>S: POST /chat send
  S->>M: Save the message
  S-->>A: The saved message
  S--)B: Push on the open socket
  B->>S: POST /chat sync
  S-->>B: The same message, kept once by id
```

Typing uses the socket first. The HTTP `type` action still writes a short-lived mark so a client whose socket is down can see the dots on the next sync. A typing mark is fresh for about 2.8 seconds. The collection expires documents after 30 seconds.

### Stored records

Database name is the path of `MONGODB_URI`, or `mycord` when the URI has no database path.

| Collection | What a document holds |
| --- | --- |
| `users` | Email, username, salt, proof, iteration count, optional display, optional photo, date of birth, `lastSeen` |
| `sessions` | Hash of the session token, username, expiry |
| `requests` | Friend request, from and to |
| `friendships` | One row each direction after an accept |
| `messages` | id, pair, from, to, text, time |
| `reads` | How far a user has read a peer |
| `typing` | pair, user, time |
| `calls` | Pair room, members, last heartbeat. Ended calls are tombstoned, not deleted |

Username uniqueness is case-insensitive. Email is stored lowercased.

### Desktop commands

The window invokes `account`, `people`, `circle`, `chat`, `line`, `live`, `live_type`, and `live_note`, plus the call controls `join`, `leave`, `share`, `stop_share`, `tune`, mute, devices, and noise. `live` opens or closes the chat socket. `live_type` and `live_note` write a frame onto it after the account service has accepted the matching HTTP call, so a push still happens if the service’s own push is dropped.

Local keys: `mycord.session`, `mycord.user`, `mycord.display`. A session value of `"1"` is logged out. Photos are not written into the desk snapshot in local storage.

## 4. Production

The public host is `https://yatai-api.avyuktsoni.com`.

Nginx on the Vultr machine already serves another site. Yatai is an extra site file, `sites-available/yatai-api`, proxied to `127.0.0.1:8787`, with the upgrade headers a WebSocket needs and a one-hour read timeout so the socket can stay up. Caddy is not used, because ports 80 and 443 belong to nginx. Certbot issued the certificate for that hostname. The DNS A record is DNS-only at Cloudflare, so Let’s Encrypt can see the machine.

The process is `systemd` unit `yatai`. It runs `node server.js` in `/opt/yatai` with `EnvironmentFile=/etc/yatai.env`. That file holds `MONGODB_URI`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, and `PORT=8787`. It is mode `600` and is not in git.

The picture relay runs in the same process when the file also holds:

```bash
RELAY_PORT=3479
RELAY_PUBLIC=139.84.169.253:3479
RELAY_SECRET=<64 random hex characters: openssl rand -hex 32>
```

`RELAY_PUBLIC` is what the apps are told, so it is the machine's IP and not a hostname behind Cloudflare's proxy, which carries no UDP. UDP 3479 has to be open in `ufw` and in the Vultr firewall group if one is attached. Without `RELAY_SECRET` the process makes one at start, and a restart then invalidates the tickets of calls already running. Without `RELAY_PORT` or `RELAY_PUBLIC` the relay is off and `/token` gives no relay pass. The service log prints a line per minute with the megabytes relayed. A 20 Mbps share is about 9 GB an hour, which counts against the Vultr plan's transfer.

`server.js` loads the same route module as the Cloudflare worker. On Node, the live socket is an in-memory map of username to sockets inside that one process. A second process would not see those sockets. One instance is the design.

MongoDB Atlas must allow the VPS address. The desktop apps call `https://yatai-api.avyuktsoni.com`. `API_BASE_URL` overrides that for a local service.

The Cloudflare worker `dcmax-token` can still be deployed, but the current desktop builds do not call it. The worker’s free plan allows 10 ms of CPU per request. Account routes that open MongoDB cross that line and come back as an HTML error, which the app shows as “The account service did not accept that.” The VPS exists so those requests are ordinary Node work.

### Copy a service change onto the VPS

From the Mac, after editing `workers/token`:

```bash
rsync -a --exclude node_modules --exclude .dev.vars --exclude .wrangler \
  workers/token/ root@VPS:/opt/yatai/
```

On the VPS:

```bash
cd /opt/yatai && npm install
systemctl restart yatai
curl -sS http://127.0.0.1:8787/health
curl -sS https://yatai-api.avyuktsoni.com/health
```

Both curls should print `{"ok":true}`.

Back up the database before a change that rewrites stored data. `backup.js` saves every collection as Extended JSON and picks the same database the service uses, so a URI with no database name saves `mycord`, not the driver's default `test`:

```bash
cd /opt/yatai && set -a && . /etc/yatai.env && set +a
node backup.js                                   # /root/yatai-backup-<date>/
node backup.js --restore /root/yatai-backup-<date> users   # replaces that collection
``` With the relay on, `journalctl -u yatai -n 20` shows `relay: listening on udp 3479`. `npm test` in `workers/token` runs the relay tests.

## 5. Build Yatai

### macOS

```bash
cd apps/desktop
npm install
CARGO_TARGET_DIR="$PWD/../native-sender/target" npm run tauri build
```

Install the bundle without touching the older app:

```bash
pkill -x mycord-desktop || true
rm -rf "$HOME/Desktop/Yatai.app"
ditto "apps/native-sender/target/release/bundle/macos/Yatai.app" "$HOME/Desktop/Yatai.app"
codesign --force --sign - "$HOME/Desktop/Yatai.app"
open "$HOME/Desktop/Yatai.app"
```

The first launch asks for the microphone. The first share asks for screen recording. Those prompts belong to this bundle id.

### Windows

Build on the Windows machine, from the clone at `Desktop\afas_codebases\yatai` (`git pull` there first). The script the desktop uses (`Desktop\dcmax-shell-build.bat`) sets `CARGO_TARGET_DIR=C:\t`, `RUSTFLAGS=-C target-feature=+crt-static`, runs `npm run tauri build -- --no-bundle`, and copies `C:\t\release\mycord-desktop.exe` to the Desktop as `Yatai.exe`. `--no-bundle` avoids an installer. The exe is unsigned.

## 6. Limits, on purpose

- Two people. Not a server, not a stage, not a meeting of ten.
- Desktop only. No iPhone or Android client.
- The other person cannot drive your mouse or keyboard.
- A new friend has to install Yatai and be accepted. There is no guest link yet.
- The account service is one Node process with one shared MongoDB connection pool. Restarting it drops live sockets. Clients reconnect, and stored messages remain.
- The live socket passes typing and messages only between friends, and a message only after it is saved. What it pushes is the stored copy.
- Search returns at most eight accounts.
- Chat text is at most 2,000 characters. History kept in the window is the latest 200 notes in a thread.
- The direct picture depends on the network between the two computers, or on the relay when they cannot reach each other. The relay is one machine in one region, so a pair far from it pays the extra distance. The LiveKit track is the path when neither opens.
- `src/relay.rs` in the engine is the older TCP relay for the command-line tools. The desktop app does not use it.
- Voice quality and the room are LiveKit’s. Changing bitrate in the app is about the screen, not a reason to turn the microphone up.

## 7. What to build next, if the pitch is the goal

In the order a new pair actually feels them:

1. A link the other person can open once, before both of them are friends inside the app. Pop and Tuple already win the first minute this way.
2. A phone that can talk and read the thread. Screen share can stay on the desktop. Without a pocket client, the “we hang out while we live” story ends when someone stands up.
3. Stay at two people until that is solid. A room of four is a later product. A server with channels is a different one.
4. Remote control only if the buyer is a programming pair. That is Tuple’s market, and it is a different promise from showing a screen to a friend.

## 8. Historical web app

Yatai started as a browser client: a Next.js page (`apps/web`), an Express token server (`apps/api`), and a local LiveKit compose file. Those, their Render and Railway configs, and the docs from that era were removed on 2026-12-12. They are in git history before that date.
