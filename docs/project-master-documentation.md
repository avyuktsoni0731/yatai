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

The phone beside a friend starts or joins the pair room. The room name is `yatai-` plus the two usernames, sorted and lowercased, cut to 64 characters. The sidebar Call button stays disabled.

Voice is the LiveKit microphone. Screen audio is a separate screenshare-audio track. While a call is up, the app tells the account service it is live, about every four seconds, so the friend’s phone can turn green. Ending the call tombstones that record so a late heartbeat cannot recreate the ring. A non-friend is rejected.

Escape during a call does not hang up. Closing the chat underneath a call does not leave the room.

### Picture

```mermaid
flowchart TD
  cap["Capture the chosen screen"] --> enc["Encode"]
  enc --> hand{"Previous frame still encoding?"}
  hand -->|yes| loss["Count a loss and ask for a keyframe"]
  hand -->|no| send["Submit the frame"]
  send --> path{"Direct QUIC path open?"}
  path -->|yes| peer["Other Yatai window"]
  path -->|no| lk["LiveKit screen-share track"]
  lk --> peer
  loss --> enc
```

The two apps exchange addresses on the LiveKit data channel and try to punch a direct QUIC connection. The video bytes do not go through the account service on that path. When the punch does not open, capture continues and the other app watches the LiveKit screen-share track instead.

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
| `apps/desktop` | The Yatai window. Tauri 2, React, the CSS |
| `apps/native-sender` | The call engine: LiveKit, capture, the direct picture, account client |
| `workers/token` | The account service. `src/index.js` is the route logic. `server.js` runs it under Node |
| `apps/web`, `apps/api` | The earlier web client and its Express API. Not what Yatai opens |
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
| `/token` | Mint a LiveKit token. Needs a session. The identity is the account username, and the room must be the pair room of that account and an accepted friend. The command-line tools and the older egui shell send no session, so they cannot join |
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

Build on the Windows machine. The script the desktop uses sets `CARGO_TARGET_DIR=C:\t`, `RUSTFLAGS=-C target-feature=+crt-static`, runs `npm run tauri build -- --no-bundle`, and copies `C:\t\release\mycord-desktop.exe` to the Desktop as `Yatai.exe`. `--no-bundle` avoids an installer. The exe is unsigned.

## 6. Limits, on purpose

- Two people. Not a server, not a stage, not a meeting of ten.
- Desktop only. No iPhone or Android client.
- The other person cannot drive your mouse or keyboard.
- A new friend has to install Yatai and be accepted. There is no guest link yet.
- The account service is one Node process with one shared MongoDB connection pool. Restarting it drops live sockets. Clients reconnect, and stored messages remain.
- The live socket passes typing and messages only between friends, and a message only after it is saved. What it pushes is the stored copy.
- Search returns at most eight accounts.
- Chat text is at most 2,000 characters. History kept in the window is the latest 200 notes in a thread.
- The direct picture depends on the network between the two computers. The LiveKit track is the path when the punch does not open.
- Voice quality and the room are LiveKit’s. Changing bitrate in the app is about the screen, not a reason to turn the microphone up.

## 7. What to build next, if the pitch is the goal

In the order a new pair actually feels them:

1. A link the other person can open once, before both of them are friends inside the app. Pop and Tuple already win the first minute this way.
2. A phone that can talk and read the thread. Screen share can stay on the desktop. Without a pocket client, the “we hang out while we live” story ends when someone stands up.
3. Stay at two people until that is solid. A room of four is a later product. A server with channels is a different one.
4. Remote control only if the buyer is a programming pair. That is Tuple’s market, and it is a different promise from showing a screen to a friend.

## 8. Historical web app

`apps/web` and `apps/api` are the earlier browser client: a Next.js page, an Express token server, and a local LiveKit compose file. They are not the Yatai window and they are not the production account service. The pages `test-matrix.md`, `public-launch-runbook.md`, `production-e2e-qa.md`, `native-private-beta-milestone.md`, and `native-capture-blueprint.md` describe that era. Use this document instead.
