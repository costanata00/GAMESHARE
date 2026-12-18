# Remote control: design

Status: draft for review, 2026-12-18. Target version: GameShare 1.9.0.

## What it is

A friend who is watching your shared screen can ask to take over your mouse and keyboard, the way AnyDesk or UltraViewer work, but inside a GameShare room. You see the request, click **Allow**, and from then on their mouse and keys drive your PC until either of you stops it. It is for helping a friend with a setting, taking a turn in a game, or fixing something on their PC while you talk.

## Decisions

1. **Consent every time.** Nothing is ever controlled without the sharer clicking **Allow** on that request. No "always allow", no saved trust. An unanswered request expires after **30 seconds**.
2. **One controller at a time.** A second request while one is pending or active is answered `busy`.
3. **Only while sharing.** You can only control a screen you are watching. The session ends at once when the share stops, the share switches source, either player leaves, or the link to either drops (no carrying a session across a reconnect).
4. **Windows sharers only in v1.** The machine being controlled must be Windows x64 (input is injected by a new native helper, `GameShareInput.exe`, like the existing `GameShareKeys.exe` and `GameShareAudio.exe`). The **controller** can be on any OS. A sharer that can't be controlled simply never offers it.
5. **Stopping.** The sharer stops it with the **Stop control** button on the banner, or with the kill-switch shortcut **Ctrl+Shift+F12**, which works whatever window has focus. The controller stops it with **Stop control** on the tile. Esc is sent to the remote PC like any other key; in full screen, holding Esc for 2 seconds leaves full screen (browser rule).
6. **Always visible.** While controlled, the sharer sees a banner in GameShare ("**Nata is controlling your PC** · Stop control · Ctrl+Shift+F12") and a line in the in-game overlay. Everyone in the room sees a "controlling Ana's PC" tag next to the controller's name.
7. **No stuck input.** When a session ends for any reason, every key and mouse button the controller held is released on the sharer's PC.
8. **Mouse modes.** *Pointer* (default): absolute position, the controller's cursor lands where they point on the video. *Game mouse*: the controller's pointer is locked (Pointer Lock API) and raw movement deltas are sent, for 3D games that read relative mouse movement. Toggled from the tile while controlling; Esc on the controller's side releases pointer lock (browser rule) and returns to Pointer mode.
9. **Keyboard.** Keys travel as physical key positions (DOM `KeyboardEvent.code` → Windows scan codes), so they work in games and with any keyboard layout. In full screen the controller's system keys (Alt+Tab, Windows key) are captured with the Keyboard Lock API and sent too. Ctrl+Alt+Del can never be sent (Windows blocks it).
10. **Window shares** map clicks onto that window's current position on screen; **screen shares** map onto that monitor, with display scaling taken into account.

## Known limits (shown in the README, not fixed)

- Windows won't let GameShare click into apps running as administrator (unless GameShare itself runs as administrator).
- Some games with anti-cheat ignore injected input.
- Exclusive full-screen games may not react to absolute mouse positions; Game mouse is the workaround.

## Protocol (on the existing room data connection, `p.conn`)

| Message | Direction | Fields |
| --- | --- | --- |
| `rc-request` | controller → sharer | `sid` (random 8-char string) |
| `rc-grant` | sharer → controller | `sid` |
| `rc-deny` | sharer → controller | `sid`, `why`: `denied` \| `busy` \| `timeout` \| `unsupported` |
| `rc-end` | either | `sid` |
| `rc-in` | controller → sharer | `sid`, `e`: array of at most 64 events |
| `state` (existing) | broadcast | adds `rc: boolean` (this sharer can be controlled) and `rcBy: peerId \| null` (who is controlling me) |

Events in `rc-in.e`:

- `['m', x, y]` absolute pointer, x and y in [0, 1] across the shared picture
- `['r', dx, dy]` relative movement in pixels, integers clamped to ±2000
- `['b', button, down]` DOM button number 0–4, down 1 or 0
- `['w', dx, dy]` wheel, in notches (positive dy = scroll down), clamped to ±10
- `['k', code, down]` DOM `KeyboardEvent.code`, down 1 or 0

The controller sends at most one `rc-in` every **16 ms**, with pointer moves coalesced to the latest and relative moves summed.
