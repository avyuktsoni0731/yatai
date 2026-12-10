<p align="center">
  <img src="apps/desktop/src-tauri/icons/yatai.svg" width="88" alt="Yatai">
</p>

# Yatai

Yatai is a desktop app for two people. Voice, a shared screen, and a chat live in one window on Mac or Windows. You open a friend. That friend is the room.

It is for two desks: a study pair, a long-distance friendship, a couple working from home, or a tutor and a student. One person can be on a Mac and the other on Windows. The thread stays after the call ends.

## What you can do

**An account.** Email is for signing in. Friends see a username, an optional display name, and a photo. The password becomes a proof on the device before it leaves the computer. A session lasts 30 days.

**A friend list.** Search matches any account by username or display name, whether that person is in the app or not. A request can be sent, accepted, declined, or withdrawn. The sidebar shows accepted friends.

**A thread that stays.** Messages are saved. While both apps are open, a live socket delivers the message and the typing signal as they happen. If the socket drops, the next sync fills in what was missed. The same message is kept once.

**A call with that friend.** The phone beside their name starts the pair room. Voice goes through LiveKit. The screen tries a direct path between the two computers, then uses the LiveKit screen-share track when that path cannot open. While the call is up, the friend’s phone turns green.

## Beside other apps

| | The job they already own | What a pair gets in Yatai |
| --- | --- | --- |
| Discord | A server, channels, and drop-in voice for a group | The pair is the whole product. A free Discord screen share is capped at 720p / 30 fps unless someone pays for Nitro |
| WhatsApp | People who already live on a phone | A desktop room, with the screen as its own path |
| FaceTime | Apple households | Mac and Windows are both the full app |
| Zoom, Google Meet | A scheduled meeting, a link, and a lobby | The friend is the address. A free Zoom group ends at 40 minutes |
| Slack huddle | A quick call inside a company that is already in Slack | A pair that does not live in Slack. Slack’s free huddle is two people and 30 minutes |
| Tuple | Two engineers sharing one machine, about $30 a person a month | A screen to look at, plus a stored thread |
| Pop, Hopp | A pairing session a guest can join from a link | A friend list and a thread that remains |

Caps and prices are from those products’ own pages in December 2026.

```mermaid
flowchart LR
  subgraph lead["The fit"]
    desks["Two desks\nMac and Windows"]
  end
  subgraph also["A smaller fit"]
    review["Two people looking\nat one screen"]
  end
  subgraph elsewhere["A different product"]
    company["A company meeting"]
    phone["A family on phones"]
    guild["A game server"]
  end
  desks --> review
```

Lead with the two desks. A company meeting, a phone family, and a game server are different jobs.

## How a session is split

```mermaid
flowchart LR
  mac["Yatai on Mac"]
  win["Yatai on Windows"]
  api["Account service"]
  db["MongoDB"]
  lk["LiveKit"]

  mac <--> api
  win <--> api
  api <--> db
  mac <--> lk
  win <--> lk
  mac -. "screen, when the direct path opens" .-> win
```

| Path | Carries |
| --- | --- |
| Account service | Sign-in, friends, saved chat, who is in the call, and the live chat socket |
| LiveKit | Voice, the room, and the screen when the two computers cannot connect directly |
| Direct screen | The picture, from one desktop to the other |

The window is React inside Tauri. The call engine is Rust. The page does not call the network. Every account, friend, chat, and call action is a command into the desktop process, which holds the socket and the LiveKit room.

A saved message reaches the other person on the socket, and the next sync confirms it:

```mermaid
sequenceDiagram
  participant A as Yatai A
  participant S as Account service
  participant M as MongoDB
  participant B as Yatai B

  A->>S: Save the message
  S->>M: Store it
  S-->>A: The saved message
  S--)B: Push on the open socket
  B->>S: Sync the thread
  S-->>B: The same message, kept once
```

The screen follows the same idea. Capture keeps going. Delivery uses whichever path is open:

```mermaid
flowchart TD
  cap["Capture the chosen screen"] --> enc["Encode the frame"]
  enc --> path{"Direct path open?"}
  path -->|yes| peer["The other Yatai window"]
  path -->|no| lk["LiveKit screen-share track"]
  lk --> peer
```

## Stack

| Layer | What it is |
| --- | --- |
| Window | Tauri 2, React 18, Vite |
| Call engine | Rust: LiveKit, screen capture, a direct picture path |
| Accounts | Node, one process, MongoDB |
| Voice and the room | LiveKit Cloud |

## Repository

| Path | Role |
| --- | --- |
| `apps/desktop` | The window people open |
| `apps/native-sender` | Voice, capture, and the direct picture |
| `workers/token` | The account service |
| `docs/project-master-documentation.md` | Flows, stored data, routes, deploy, and the limits in full |

## Build

Rust, Node, and the platform WebView are required. On macOS that is the system WebView. On Windows it is WebView2, which Windows 11 already includes.

```bash
cd apps/desktop
npm install
CARGO_TARGET_DIR="$PWD/../native-sender/target" npm run tauri build
```

macOS writes `apps/native-sender/target/release/bundle/macos/Yatai.app`. Windows is built on that machine with `npm run tauri build -- --no-bundle` and installed as `Yatai.exe`. Signing, the first microphone prompt, and the first screen-recording prompt are in [apps/desktop/README.md](apps/desktop/README.md). The engine is described in [apps/native-sender/README.md](apps/native-sender/README.md).

## Account service

The apps call [https://yatai-api.avyuktsoni.com](https://yatai-api.avyuktsoni.com).

```bash
curl -sS https://yatai-api.avyuktsoni.com/health
```

`{"ok":true}` means the service is answering. The process keeps sign-in, friends, messages, and call presence in MongoDB, and mints the LiveKit token for a pair room. One process holds the live chat sockets. Restarting it drops those sockets. The apps reconnect, and the saved messages stay.

`API_BASE_URL` points a local build at a different service. The full host layout is in the [project document](docs/project-master-documentation.md).

## What the product holds to

- A call is two people.
- Both people use the desktop app.
- The screen is for showing. The other person watches it.
- Search returns up to eight accounts. A message is at most 2,000 characters.
- The direct picture depends on the network between the two computers. LiveKit carries the screen when that path stays closed.

The longer write-up of behavior, data, and production is [docs/project-master-documentation.md](docs/project-master-documentation.md).
