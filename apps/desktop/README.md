# Yatai desktop

This is the window people open. React draws the chrome. Rust joins the call, captures the screen, and plays voice. The picture is a native surface over the webview. It is not painted by the page.

The webview content security policy is `default-src 'self'`. The page does not call the account service or open a socket itself. Every account, friend, chat, and call action goes through a Tauri command.

## Identity

| | |
| --- | --- |
| Product name | Yatai |
| Bundle id | `com.mycord.shell` |
| Binary | `mycord-desktop` |
| macOS install | `~/Desktop/Yatai.app` |
| Windows install | Desktop `Yatai.exe` |
| Minimum macOS | 14.0 |

`com.mycord.shell` is kept so microphone and screen-recording permission survive a rebuild. Do not ship over `~/Desktop/MyCord.app` or the older `MyCord.exe`. Those are the egui app.

## Build on macOS

```bash
cd apps/desktop
npm install
CARGO_TARGET_DIR="$PWD/../native-sender/target" npm run tauri build
```

The bundle lands at `apps/native-sender/target/release/bundle/macos/Yatai.app`.

```bash
pkill -x mycord-desktop || true
rm -rf "$HOME/Desktop/Yatai.app"
ditto "apps/native-sender/target/release/bundle/macos/Yatai.app" "$HOME/Desktop/Yatai.app"
codesign --force --sign - "$HOME/Desktop/Yatai.app"
open "$HOME/Desktop/Yatai.app"
```

This build is ad-hoc signed and is not notarised.

## Build on Windows

The Windows machine builds with a static CRT and skips the installer. WebView2, which Windows 11 already has, draws the controls.

```bat
set CARGO_TARGET_DIR=C:\t
set RUSTFLAGS=-C target-feature=+crt-static
cd apps\desktop
npm install
npm run tauri build -- --no-bundle
copy /Y C:\t\release\mycord-desktop.exe "%USERPROFILE%\Desktop\Yatai.exe"
```

The executable is unsigned, so SmartScreen can warn on a computer that did not build it.

## What the window owns

- Sign-in, registration, display name, username, password, and photo.
- Friend search, requests, and the sidebar. Search matches any account, online or not.
- Chat, including the typing bubble. Bubbles animate in. Reduced motion turns that off.
- The pair call, mute, deafen, screen share, and device selection.
- Light and dark appearance.

Escape during a call does not hang up. Closing the chat under a call does not leave the LiveKit room.

## Local session

The webview stores `mycord.session`, `mycord.user`, and `mycord.display` in local storage. Photos stay in memory for the signed-in window. A stored session of `"1"` is treated as signed out.
