# SysEx Dump Send — 2.0.0

A Max for Live MIDI device for Ableton Live 12 that captures, shows, edits, saves and resends synth SysEx dumps.

![SysEx Dump Send in Live](images/device.png)

Version 1 is CF SysEx Recorder, the device this one was built from. Version 2.0.0 is this device.

## Install
- Keep `SysEx_Dump_Send.amxd` and `sysex_engine.js` in the same folder. Don't rename `sysex_engine.js`: the device loads it by that name.
- Drag the `.amxd` onto a MIDI track. Set MIDI From / MIDI To to your synth and arm the track (or Monitor In).
- Give it a MIDI track of its own, with no instrument (VST synth) and no other devices. An instrument takes over the track's MIDI To, so the SysEx would not reach the synth; audio effects like EQ Eight have nothing to work on there. Play the synth from another track.
- Live Settings > Link, Tempo & MIDI: synth input and output **Track** on, not a Control Surface. Close MIDI-OX.
- The status line should read `Listening`.
- To update, replace both files: the name stays the same, so Live sets that use the device get the new version. This branch (`main`) always holds the current version; older ones are in the `archive/` branches.
- One-file copy (optional): open the device in the Max editor (Edit button in its title bar), click the snowflake **Freeze Device** at the bottom of the editor window, and save. The frozen `.amxd` carries `sysex_engine.js` inside it. To change the script later, unfreeze first.

## Buttons
| Button | What it does |
|---|---|
| Load | Opens a `.syx`, `.mid` or `.txt` file into the cache (from a `.mid` only the SysEx events are taken; a `.txt` may hold hex like `F0 41 ...`, `0xF0`, `F0h`, with `#` comments) |
| Send | Sends the cache to the synth; press again to stop. Between messages it waits the time the bytes take on a MIDI cable (0.32 ms per byte) + 100 ms, safe for slow synths (about 190 ms after a 270-byte sound) |
| Save + `syx \| mid \| txt` | Writes the cache to a file. Pick the format next to Save (stored with the Live set), press Save and type a name: `preset` is saved as `preset.syx`, `.mid` (Standard MIDI File, SysEx events spaced like Send; Live ignores SysEx in clips, but other sequencers and librarians read it) or `.txt` (hex text). A name typed with its own `.syx`/`.mid`/`.txt` ending wins over the selector. The dialog lists "All Files": Max can't show a `.syx`/`.mid`/`.txt` filter |
| Data | Hex window: known header bytes green, name bytes blue, labels on the right |
| Clear | Empties the cache |
| Test | Sends the Identity Request `F0 7E 7F 06 01 F7` |

Request box: type hex `F0 ... F7` and press Enter. For Roland RQ1 (`F0 41 dev model 11` + 3 address + 3 size bytes) you can leave out the checksum: the device adds it. A wrong RQ1 or DT1 checksum is corrected. The box then shows what was really sent, and the status line says so, e.g. `Request sent - Roland checksum added (05)`. Other messages (Novation, Identity Request, other makers) are sent exactly as typed.

The device always listens: every SysEx message goes into the cache until Clear or Load.

The status line shows what the device is doing: `Listening`, `Receiving...` (with a running count for dumps of several messages), `Received 1 msg / 270 bytes` 0.6 s after the last byte, `Sending 4 / 12`, `Sent ...`, `Saved ...`, `Loaded ...`, `Test: waiting for reply...`. A result stays for 6 s, then the line goes back to `Listening`.

SysEx is read from both `sysexin` and `midiin` (Live delivers it to one or the other, or both); a message that arrives on both is kept once. Notes, CCs and clock pass through to MIDI To, also while a dump is being sent.

## Kept in the Live set
The cache is saved with the Live set (as a hidden data parameter, not automatable). When you open the set again the status line says `Restored 1 msg from the Live set`: press Send and the synth is back where it was for that song. This copy lives inside the `.als`; it is separate from any `.syx` file you saved, and saving the set never writes `.syx` files.

## Auto Save
Tick **Auto Save** and every completely received dump is written straight away (0.6 s after its last byte) to the folder of your last Save or Load, named after the sound and the time, e.g. `Big Bass 2026-12-14 15-30-05.syx`, in the format chosen next to Save. If no folder is known yet, the first dump opens the Save dialog once. Only received dumps are auto-saved, not later edits in the Data window; the folder and the tick box are kept with the Live set.

## Last message (bottom line)
The bottom line shows the last thing that came in. A SysEx message is described (maker, model, name, size); a CC, NRPN, RPN or Program Change is shown as e.g. `MIDI in:  ch1  CC 7 = 100` or `MIDI in:  ch1  NRPN 0:41 = 12`. CC 99/98 + 6 (and 38) are shown as one NRPN line, CC 101/100 + 6 (+ 38) as RPN. Notes, pitch bend and aftertouch are not shown.

Use it to see what a synth's knobs or a software editor send: route the editor's MIDI out to this track (e.g. through loopMIDI) and move a control.

## Editing (Data window)
- Double-click a byte, type a hex value `00`-`7F`, press Enter.
- Double-click the text on the right of a row (e.g. the name in row `00A0`), type new letters, press Enter. A name that runs on into the next row is changed as a whole.
- After a change the Cache line shows `- edited` until you Save (or Load / Clear).
- Click a byte to see it as hex, decimal and text in the Data window's title bar (and on the status line): `Byte 0008:  25h  =  37 dec  '%'`.
- In a Roland DT1 message a data byte also shows its address in the synth's memory, counted in 7-bit steps (`7F` + 1 = `01 00`): `Byte 000A:  02h  =  2 dec   addr 04 01 00`.
- **Insert bytes:** double-click a byte, type `ins 41 10` and press Enter. The bytes go in before it. A plain `ins` inserts one `00`.
- **Delete bytes:** double-click a byte, type `del` (that byte) or `del 4` (it and the next 3) and press Enter.
- `F0`/`F7` can't be changed or deleted, and nothing goes before `F0`. In Roland DT1 messages the checksum byte can't be deleted, and inserting just before `F7` puts the bytes before the checksum. The checksum is recalculated after every change.
- Bytes and text update each other.
- **Undo / Redo** (buttons at the top of the Data window): Undo takes back the last change, newest first, up to 50: a byte or text changed here, `ins` / `del`, and also Clear and Load. Redo puts an undone change back; a new change empties the Redo list. Dumps that arrived after a Clear or Load stay either way. The status line says what was undone or redone. A button is greyed out when there is nothing to undo or redo, so a lit Undo means something was changed; the main window also shows "- edited" after the cache line.
- The byte you click or change gets a yellow background, and if it is a name letter that letter is marked in the text on the right, e.g. `[B]ig Bass`. Click the text of a row and the bytes of its letters turn yellow.
- Then Save or Send.

## Compare (Data window)
Each message is compared automatically with the nearest earlier message of the same kind (same length, maker, type and model; for Roland messages also the same address, so packet 3 of one bulk dump is compared with packet 3 of the earlier dump). Bytes that differ are **red**, the header row says `2 bytes differ from #1`, and the Max console lists the offsets. Click a red byte to see the old value too: `Byte 0021:  55h  =  85 dec  'U'   (#1: 40h = 64)`.

To find which bytes belong to a knob: dump the sound, turn **one** knob on the synth, dump again, open Data.

## Decoded formats
- **Novation** `00 20 29`: type `01` Synth, model `42` X-Station/Xio / `41` K-Station, channel (`7F` = All), message type (`00` = Current Sound), bank/program.
- **Novation KS-series programs** (X-Station, Xio, K-Station; 270 bytes): parameter N is byte `000D` + N.
  - Clicking a byte names its parameter: `Byte 003B:  45h  =  69 dec  'E'   Filter Frequency (46)`. Parameters centred on 64 also show the signed value: `OSC1 Semitone (7)  = +5`.
  - Data window rows are labelled by section (Voice, Oscillators, Mixer, Filter, FM 2>3, envelopes, LFOs, Arpeggiator, Effects, Part, Performance).
  - Two 16-character text fields: the program name at `00A4` and the performance name at `00CD` (often "K-STATION PROG").
  - Bytes `00DE`-`010C` (parameters 209-255) are unused on the X-Station but hold data on the Xio; they are labelled "not in X-Station map".
  - Some bytes hold several settings packed together, e.g. byte `000D` = unison, voice type and filter type; they are named but not split into bits.
  - Parameter names and positions come from the [X-Station Voice Editor](https://github.com/inteyes/X-Station-Voice-Editor) by inteyes.
- **Roland** `41`: device (`10` = 17), model, command: `11` RQ1, `12` DT1, and the handshake commands `40` WSD, `41` RQD, `42` DAT, `43` ACK, `45` EOD, `4E` ERR, `4F` RJC.
- **Roland D-10 / D-110 / MT-32** (model `16`), from the address map in the D-10 MIDI Implementation:
  - The decoded line names the area of the start address, e.g. `Tone Memory #5 (08 08 00)`, `Timbre Memory #12`, `Patch Memory #3`, `Rhythm Setup #7`, `Rhythm Pattern P-52`, `Timbre Temp part 2`, `System Area`.
  - Tone names (10 characters) and patch names (16 characters) are shown in blue and can be edited as text.
  - In the Data window a row is labelled where a new tone, timbre or patch starts, also inside a bulk-dump packet.
  - Clicking a byte shows its area and offset: `addr 08 08 0A  Tone Memory #5, offset 0A`.
  - The D-110 has no Patch Memory, Rhythm Patterns or Rhythm Track; those labels just never appear with a D-110 dump.
  - Dump from the synth with the **one-way** bulk dump. In handshake mode the synth waits for an ACK after its first message, which this device doesn't send.
- **Yamaha** `43`, **Korg** `42`: channel; Korg model.
- **Universal** `7E`/`7F`: device, Identity Reply.
