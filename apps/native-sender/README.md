# Native engine

This crate is the call engine inside Yatai. The desktop shell links it. The older egui binary in this crate is a separate app and is not the one installed as Yatai.

Voice and the room use LiveKit. The screen tries a direct QUIC path between the two computers. Addresses are exchanged on the LiveKit data channel. When that path does not open, the same capture is published as the LiveKit screen-share track, and the other side watches that track. Desktop audio is the screen-share audio track, separate from the microphone.

The account service default is `https://yatai-api.avyuktsoni.com`. `API_BASE_URL` overrides it for a local process.

## Picture

```mermaid
flowchart TD
  capture["Screen capture"] --> encode["Encode"]
  encode --> punch{"Direct QUIC path open?"}
  punch -->|yes| peer["Other Yatai app"]
  punch -->|no| room["LiveKit screen-share track"]
  room --> peer
```

The desktop shell always asks for the direct picture. A busy encode does not drop the aim of the capture. Repeated loss eases the bitrate. The floor is 800 kbps. Frame rate is not lowered to recover.

## Layout

| Module | Role |
| --- | --- |
| `api.rs` | Account, friends, chat, call presence, LiveKit token |
| `direct.rs` | Address exchange and the direct picture stream |
| `publish.rs` | What gets sent into the room |
| `watch.rs` | The incoming picture, direct or room |
| `audio.rs` | Microphone and screen audio |
| `app.rs` | The older egui shell |

Vendor WebRTC code under `vendor/webrtc-sys` is upstream LiveKit glue. Its own README stays with that tree.
