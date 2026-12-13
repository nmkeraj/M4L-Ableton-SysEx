# SysEx Dump Send — 2.0.0

A Max for Live MIDI device for Ableton Live 12 that captures, shows, edits, saves and resends synth SysEx dumps.

Version 1 is CF SysEx Recorder, the device this one was built from. Version 2.0.0 is this device.

## Install
- Keep `SysEx_Dump_Send_v2.0.0.amxd` and `sysex_engine.js` in the same folder. Don't rename `sysex_engine.js`: the device loads it by that name.
- Drag the `.amxd` onto a MIDI track. Set MIDI From / MIDI To to your synth and arm the track (or Monitor In).
- Live Settings > Link, Tempo & MIDI: synth input and output **Track** on, not a Control Surface. Close MIDI-OX.
- The status line should read `SysEx v2.0.0 ready - listening`.

## Buttons
| Button | What it does |
|---|---|
| Load | Opens a `.syx` file into the cache |
| Send | Sends the cache to the synth (Pause ms between messages); press again to stop |
| Save | Writes the cache to a `.syx` file |
| Data | Hex window: known header bytes green, name bytes blue, labels on the right |
| Clear | Empties the cache |
| Test | Sends the Identity Request `F0 7E 7F 06 01 F7` |

Request box: type hex `F0 ... F7` and press Enter.

The device always listens: every SysEx message goes into the cache until Clear or Load. The cache is not stored in the Live set, so use Save.

## Editing (Data window)
- Double-click a byte, type a hex value `00`-`7F`, press Enter.
- Double-click the text on the right (or the name in the header row), type new letters, press Enter.
- Bytes and text update each other. `F0`/`F7` can't be changed. Roland DT1 checksums are recalculated.
- Then Save or Send.

## Decoded formats
- **Novation** `00 20 29`: type `01` Synth, model `42` Xio / `41` K-Station, channel (`7F` = All), message type (`00` = Current Sound), bank/program. Xio sounds (270 bytes) have two 16-character text fields: the name at `00A4` and "K-STATION PROG" at `00CD`.
- **Roland** `41`: device (`10` = 17), model (`16` = D-110/MT-32 family), command (`12` DT1, `11` RQ1).
- **Yamaha** `43`, **Korg** `42`: channel; Korg model.
- **Universal** `7E`/`7F`: device, Identity Reply.
