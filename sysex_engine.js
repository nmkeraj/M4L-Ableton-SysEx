// sysex_engine.js  -  v2.0.0 for SysEx_Dump_Send.amxd
// Version 1 = the CF SysEx recorder this device grew from.
// Keep this file in the same folder as the .amxd (or freeze the device in Max).
//
// The device always listens. Every SysEx message that arrives is added to the cache,
// which is kept while the device is loaded, until you press Clear (or Load a file).
//
// In:  init, rx <byte> (midiin), sx <byte> (sysexin), sendreq,
//      test, hex <bytes...>, saveformat 0/1/2, savereq, save <path>, load <path>, clear, data, edit <col row value>
// Out: 0 -> [route status text dialog info last]   (UI)
//      1 -> [route open] -> [p hexview] (jit.cellblock grid window)
//      2 -> [midiout]
//      3 -> [pattr sysexcache] (stored with the Live set) -> [prepend restore]

autowatch = 0;
inlets = 1;
outlets = 4;

var VERSION = "v2.0.0";

var cache = [];                  // captured / loaded messages (arrays of bytes)
// SysEx can reach the device on sysexin, on midiin or on both (depends on Live version /
// routing), so both are always read. A message that already arrived on the other input
// in the last 2 s is the same message twice and is dropped. No switch needed.
var curSx = null, curMi = null;  // SysEx being assembled, per input
var recent = [];                 // [{key, src, t, used}] messages accepted in the last 2 s
var DUP_MS = 2000;
var miInSx = false;              // midiin stream is inside a SysEx
var dirty = false;               // UI needs refresh
var lastMsg = null;
var lastIn = "";                 // last CC / NRPN / Program line; "" = show the last SysEx

var sending = false, plan = [], pi = 0, sendInfo = "";
var edited = false;              // cache changed in the Data window since the last Load / Save
// Pause after each message when sending several: the time the bytes take on a MIDI cable
// (31250 baud = 0.32 ms per byte) plus 100 ms for the synth to store them. Safe for slow synths.
function gapAfter(m) { return Math.ceil(m.length * 0.32) + 100; }
var waitingId = false, waitStart = 0;

var tick = new Task(onTick, this);
tick.interval = 200;
tick.repeat();
var sendTask = new Task(sendStep, this);

// ------------------------------------------------------------------ helpers
function ui(kind, text) { outlet(0, [kind].concat(String(text).split(" "))); }
var statusText = "", statusAt = 0, IDLE_MS = 6000;
function status(s, quiet) {                     // the line under the request box: what the device is doing
    statusText = s; statusAt = now();
    ui("status", s);
    if (!quiet) post("SysEx: " + s + "\n");
}
function hx(b) { return (b < 16 ? "0" : "") + b.toString(16).toUpperCase(); }
function head(m, n) {
    var out = [], i;
    for (i = 0; i < m.length && i < n; i++) out.push(hx(m[i]));
    return out.join(" ") + (m.length > n ? " ..." : "");
}
function norm(p) { return String(p).replace(/\\/g, "/"); }
function base(p) { var k = p.lastIndexOf("/"); return k >= 0 ? p.substring(k + 1) : p; }
function now() { return new Date().getTime(); }
function bytesOf(list) { var n = 0, i; for (i = 0; i < list.length; i++) n += list[i].length; return n; }

function splitMsgs(a) {
    var msgs = [], m = null, i, b;
    for (i = 0; i < a.length; i++) {
        b = a[i] & 255;
        if (b === 240) m = [240];
        else if (m !== null) {
            if (b >= 128 && b !== 247) { m = null; continue; }
            m.push(b);
            if (b === 247) { msgs.push(m); m = null; }
        }
    }
    return msgs;
}

// ------------------------------------------------------------------ identify a message
// Only F0 + the manufacturer ID (1 byte, or 3 bytes starting with 00) is standard.
// What follows is defined by each manufacturer, so the rest is decoded for common makers only.
var MAKERS1 = { 0x01: "Sequential", 0x04: "Moog", 0x06: "Lexicon", 0x07: "Kurzweil", 0x0F: "Ensoniq",
    0x10: "Oberheim", 0x18: "E-mu", 0x3E: "Waldorf", 0x40: "Kawai", 0x41: "Roland", 0x42: "Korg",
    0x43: "Yamaha", 0x44: "Casio", 0x47: "Akai", 0x7D: "Non-commercial", 0x7E: "Universal", 0x7F: "Universal RT" };
var MAKERS3 = { "00 20 29": "Novation", "00 20 32": "Behringer", "00 20 33": "Access", "00 20 3C": "Elektron",
    "00 20 6B": "Arturia", "00 00 0E": "Alesis", "00 01 05": "M-Audio", "00 21 09": "Native Instruments" };
var NOVATION_TYPE = { 0x01: "Synth" };
var NOVATION_MODEL = { 0x41: "K-Station", 0x42: "X-Station/Xio" };

// Novation KS series program (K-Station / X-Station / Xio, 270 bytes): parameter N is byte 000D + N.
// Names from the X-Station Voice Editor by inteyes (github.com/inteyes/X-Station-Voice-Editor).
var KS_PARAMS = ["Unison / Voice Type / Filter Type (packed)", "Unison Detune", "Individual Oscillator Random Detune", "Portamento Time", "Preglide Semitones", "Portamento Mode", "OSC 1,2,3 Octave / OSC 1>2 Sync (packed)", "OSC1 Semitone", "OSC1 Cent", "OSC1 Bendwheel Pitch Amount", "OSC1 LFO1 Pitch Amount", "OSC1 Mod Env Pitch Amount", "OSC1 Pulse Width Position", "OSC1 LFO2 Pulse Width Mod", "OSC1 Mod Env Pulse Width Mod", "OSC2 Semitone", "OSC2 Cent", "OSC2 Bendwheel Pitch Amount", "OSC2 LFO1 Pitch Amount", "OSC2 Mod Env Pitch Amount", "OSC2 Pulse Width Position", "OSC2 LFO2 Pulse Width Mod", "OSC2 Mod Env Pulse Width Mod", "OSC3 Semitone", "OSC3 Cent", "OSC3 Bendwheel Pitch Amount", "OSC3 LFO1 Pitch Amount", "OSC3 Mod Env Pitch Amount", "OSC3 Pulse Width Position", "OSC3 LFO2 Pulse Width Mod", "OSC3 Mod Env Pulse Width Mod", "OSC 1,2,3 Modwheel Direct Pitch Depth", "OSC 1,2,3 Aftertouch Direct Pitch Depth", "OSC 1,2,3 Breath Direct Pitch Depth", "OSC 1,2,3 Modwheel LFO1 Pitch Depth", "OSC 1,2,3 Aftertouch LFO1 Pitch Depth", "OSC 1,2,3 Breath LFO1 Pitch Depth", "OSC1 Level", "OSC2 Level", "OSC3 Level", "Noise Level", "OSC 1*2 Ringmod Level", "Audio Input Level", "Filter Overdrive", "Filter Resonance", "Filter Q Normalise", "Filter Frequency", "Filter Keyboard Tracking", "Filter Modwheel Direct Frequency Depth", "Filter Aftertouch Direct Frequency Depth", "Filter Breath Direct Frequency Depth", "Filter Frequency LFO2 Mod Depth", "Filter Frequency Mod Env Depth", "Filter Modwheel LFO2 Frequency Depth", "Filter Aftertouch LFO2 Frequency Depth", "Filter Breath LFO2 Frequency Depth", "OSC 2>3 FM Fixed Level", "OSC 2>3 FM Envelope Depth", "OSC 2>3 FM Envelope Velocity Depth", "OSC 2>3 FM Envelope Attack", "OSC 2>3 FM Envelope Decay", "Amplitude Envelope Velocity Depth", "Amplitude Envelope Attack", "Amplitude Envelope Decay", "Amplitude Envelope Sustain", "Amplitude Envelope Release", "Mod Envelope Velocity Depth", "Mod Envelope Attack", "Mod Envelope Decay", "Mod Envelope Sustain", "Mod Envelope Release", "Not Used", "Non-sync LFO1 Speed", "Sync LFO1 Speed", "LFO1 Delay", "Non-sync LFO2 Speed", "Sync LFO2 Speed", "LFO2 Delay", "LFO 1,2 Delay Mono Multi Mode (packed)", "LFO 1,2 Keysync / Lock / One-shot (packed)", "Envelope Mono Multi Modes (packed)", "Amplitude Modwheel Direct Depth", "Amplitude Aftertouch Direct Depth", "Amplitude Breath Direct Depth", "Arpeggiator/General Sync Rate", "Arpeggiator Sync Setting", "Arpeggiator Gate Time", "Arp Mode", "Arpeggiator Control (packed)", "Not Used", "Not Used", "Not Used", "EQ Level", "EQ Frequency", "Non-sync EQ Mod Rate", "Sync EQ Mod Rate", "EQ Mod Depth", "Distortion Level", "Modwheel Distortion", "Distortion Compensation", "Delay Send Level", "Modwheel Delay Send", "Non-sync Delay Time", "Sync Delay Time", "Delay Feedback", "Delay Stereo Width", "Delay Ratio", "Reverb Send Level", "Modwheel Reverb Send", "Reverb Decay", "Chorus Send Level", "Modwheel Chorus Send", "Non-sync Chorus Rate", "Sync Chorus Rate", "Chorus Feedback", "Chorus Mod Depth", "Chorus Mod Centre Point", "Pan Position", "Non-sync Pan Rate", "Sync Pan Rate", "Pan Mod Depth", "Effects Type Control (packed)", "Effects Global Sync Control (packed)", "Audio Input Control (packed)", "Not Used", "Voice Level To Output & Effects", "Effect Type Selector/Keyboard Octave (packed)", "OSC, Source, PW, LFO Selectors (packed)", "OSC1 Waveform", "OSC2 Waveform", "OSC3 Waveform", "LFO1 Waveform", "LFO2 Waveform", "LFO1 Unipolar", "LFO2 Unipolar", "LFO1 Keysync Start Phase", "LFO2 Keysync Start Phase", "LFO1 Sync Delay Time", "LFO2 Sync Delay Time", "Mix Modulation Selector", "Filter Type", "OSC1 LFO1 Level Mod", "OSC2 LFO2 Level Mod", "OSC3 A/D ENV Level Mod", "Noise LFO1 Level Mod", "RING1*2 LFO1 Level Mod", "Audio Input LFO1 Level Mod", "OSC 1,2,3 Waveform Keysync Phase", "Noise Type", "Arpeggiator Pattern", "Filter Frequency Velocity Control", "Program Name 1", "Program Name 2", "Program Name 3", "Program Name 4", "Program Name 5", "Program Name 6", "Program Name 7", "Program Name 8", "Program Name 9", "Program Name 10", "Program Name 11", "Program Name 12", "Program Name 13", "Program Name 14", "Program Name 15", "Program Name 16", "Arpeggiator Pattern Velocity Mode", "Fixed Note Control", "LFO1 Output Level Velocity Control", "LFO2 Output Level Velocity Control", "OSC1 LFO2 Level Mod", "OSC 2>3 FM LFO1 Depth Mod", "Drum Note On-time", "Not Used", "Not Used", "Category", "Expression Pedal Controller Number", "Footswitch Function", "Part Level", "Part Output", "Part MIDI Channel", "Part Low Note Limit", "Part High Note Limit", "Part Semitone Offset", "Part Cent Offset", "Part Velocity Function", "Part Original Program Bank", "Part Original Program Number", "Performance Part Edit Selection", "Performance Part On Selection", "Performance Tempo BPM", "Performance Name 1", "Performance Name 2", "Performance Name 3", "Performance Name 4", "Performance Name 5", "Performance Name 6", "Performance Name 7", "Performance Name 8", "Performance Name 9", "Performance Name 10", "Performance Name 11", "Performance Name 12", "Performance Name 13", "Performance Name 14", "Performance Name 15", "Performance Name 16", "Performance Vocoder Part Selection", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used", "Not Used"];
var KS_CENTRED = [4, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 48, 49, 50, 51, 52, 53, 54, 55, 57, 58, 61, 66, 81, 82, 83, 86, 92, 98, 108, 111, 114, 117, 141, 142, 143, 144, 145, 146, 150, 169, 170, 171, 172, 184, 185];
var KS_CENTRED_SET = {};
(function () { for (var q = 0; q < KS_CENTRED.length; q++) KS_CENTRED_SET[KS_CENTRED[q]] = true; })();
var KS_SECTIONS = [[0, "Voice"], [6, "Oscillators"], [37, "Mixer"], [43, "Filter"], [56, "FM 2>3"], [61, "Amp envelope"],
    [66, "Mod envelope"], [71, "LFOs"], [81, "Amplitude mod"], [84, "Arpeggiator"], [89, "Effects"], [125, "Waveforms, LFO, filter"],
    [151, "Program name"], [167, "Arp, fixed note, category"], [179, "Part"], [189, "Performance"], [209, "not in X-Station map"]];
function isKS(m) { return m && m.length === 270 && m[1] === 0x00 && m[2] === 0x20 && m[3] === 0x29 && m[4] === 0x01 && (m[5] === 0x41 || m[5] === 0x42); }
function ksSection(n) { var t = "", q; for (q = 0; q < KS_SECTIONS.length; q++) if (KS_SECTIONS[q][0] <= n) t = KS_SECTIONS[q][1]; return t; }
function ksParam(m, pos) {                       // "   Filter Frequency (46)", centred values also "= +5"
    var n = pos - 13;
    if (!isKS(m) || n < 0 || n > 255) return "";
    var t = "   " + (n >= 209 ? "Not in the X-Station map" : KS_PARAMS[n]) + " (" + n + ")";
    if (KS_CENTRED_SET[n]) { var v = m[pos] - 64; t += "  = " + (v > 0 ? "+" : "") + v; }
    return t;
}
var ROLAND_CMD = { 0x11: "RQ1 Request", 0x12: "DT1 Data", 0x40: "WSD Want to send", 0x41: "RQD Request", 0x42: "DAT Data",
    0x43: "ACK Acknowledge", 0x45: "EOD End of data", 0x4E: "ERR Error", 0x4F: "RJC Rejection" };
var D10 = "D-10/D-110/MT-32";

// Roland D-10 family (model 16) parameter address map, from the D-10 MIDI Implementation (1987), section 6.
// [address (7-bit hex: hi, mid, lo), records, record step, name, kind]  kind: tone / patch = has a name field
var D10_MAP = [
    [0x00, 0x00, 0x00, 1, 0, "Timbre Temp (basic ch)"],
    [0x01, 0x00, 0x00, 85, 4, "Rhythm Setup Temp note", "note"],
    [0x02, 0x00, 0x00, 1, 0, "Tone Temp (basic ch)", "tone"],
    [0x03, 0x00, 0x00, 9, 16, "Timbre Temp part", "part"],
    [0x03, 0x01, 0x10, 85, 4, "Rhythm Setup Temp note", "note"],
    [0x03, 0x04, 0x00, 1, 0, "Patch Temp", "patch"],
    [0x04, 0x00, 0x00, 8, 246, "Tone Temp part", "tone"],
    [0x05, 0x00, 0x00, 128, 8, "Timbre Memory #"],
    [0x07, 0x00, 0x00, 128, 38, "Patch Memory #", "patch"],
    [0x08, 0x00, 0x00, 64, 256, "Tone Memory #", "tone"],
    [0x09, 0x00, 0x00, 85, 4, "Rhythm Setup #"],
    [0x0A, 0x00, 0x00, 32, 588, "Rhythm Pattern P-", "pattern"],
    [0x0C, 0x00, 0x00, 1, 0, "Rhythm Track"],
    [0x10, 0x00, 0x00, 1, 0, "System Area"],
    [0x20, 0x00, 0x00, 1, 0, "Display"],
    [0x40, 0x00, 0x00, 1, 0, "Write Request"]
];
function a7(h, m, l) { return h * 16384 + m * 128 + l; }
function addr3(a) { return hx((a >> 14) & 0x7F) + " " + hx((a >> 7) & 0x7F) + " " + hx(a & 0x7F); }
function off7(n) { return n > 0x7F ? hx(n >> 7) + " " + hx(n & 0x7F) : hx(n); }

// where an address lies: {name: "Tone Memory #5", key, off, nameChar} or null
function d10Area(a) {
    var e = null, q, st, idx, num, nm;
    for (q = 0; q < D10_MAP.length; q++) { st = a7(D10_MAP[q][0], D10_MAP[q][1], D10_MAP[q][2]); if (st <= a) e = D10_MAP[q]; }
    if (!e) return null;
    st = a7(e[0], e[1], e[2]);
    idx = e[4] ? Math.floor((a - st) / e[4]) : 0;
    if (idx >= e[3]) return { name: e[5].replace(/ ?#$| note$| part$| P-$/, ""), key: e[5] + "+", off: a - st, nameChar: false };
    num = e[6] === "note" ? String(24 + idx) : e[6] === "pattern" ? (5 + Math.floor(idx / 8)) + "" + (1 + idx % 8) :
          e[6] === "part" ? (idx === 8 ? "R" : String(idx + 1)) : e[3] > 1 ? String(idx + 1) : "";
    nm = e[5] + (e[5].charAt(e[5].length - 1) === "#" || e[5].charAt(e[5].length - 1) === "-" ? "" : num ? " " : "") + num;
    var off = a - st - idx * e[4];
    return { name: nm, key: e[5] + idx, off: off,
             nameChar: (e[6] === "tone" && off < 10) || (e[6] === "patch" && off >= 0x14 && off < 0x24) };
}
function isD10(m) { return m && m.length > 10 && m[1] === 0x41 && m[3] === 0x16; }
function hasAddr(m) { return m && m.length > 8 && m[1] === 0x41 && (m[4] === 0x11 || m[4] === 0x12 || m[4] === 0x40 || m[4] === 0x41 || m[4] === 0x42); }
function isD10Data(m) { return isD10(m) && (m[4] === 0x12 || m[4] === 0x42); }    // DT1 / DAT: F0 41 dev 16 cmd a a a data... sum F7

// fixed text fields for models whose layout we know: [{s: first byte, n: length}], the first one is the name
function knownText(m) {
    if (isKS(m)) return [{ s: 0xA4, n: 16 }, { s: 0xCD, n: 16 }];   // KS program: program name, performance name
    if (isD10Data(m)) {                                          // D-10 family: tone names (10) and patch names (16), from the address map
        var runs = [], st = a7(m[5], m[6], m[7]), p, ar, last = null;
        for (p = 8; p < m.length - 2; p++) {
            ar = d10Area(st + p - 8);
            if (!ar || !ar.nameChar) { last = null; continue; }
            if (last && last.key === ar.key) last.n++;
            else { last = { s: p, n: 1, key: ar.key }; runs.push(last); }
        }
        return runs;                                             // may be empty: then the map says there is no text here
    }
    return null;
}

function findName(m) {
    var kt = knownText(m);
    if (kt) {
        if (kt.length === 0) return "";
        var t = "", q;
        for (q = kt[0].s; q < kt[0].s + kt[0].n; q++) t += (m[q] >= 0x20 && m[q] <= 0x7E) ? String.fromCharCode(m[q]) : " ";
        return t.replace(/^\s+|\s+$/g, "");
    }
    return findNameGuess(m);
}

function findNameGuess(m) {                          // longest run of readable text = probably the patch name
    var best = "", run = "", i, c;
    for (i = 1; i < m.length - 1; i++) {
        c = m[i];
        if (c >= 0x20 && c <= 0x7E && c !== 0x40) run += String.fromCharCode(c);   // "@" (40h) is filler, not text
        else { if (score(run) > score(best)) best = run; run = ""; }
    }
    if (score(run) > score(best)) best = run;
    best = best.replace(/^.*@+(?=[A-Za-z0-9])/, "").replace(/^[^A-Za-z0-9]+/, "").replace(/\s+$/, "");
    return score(best) >= 4 ? best : "";
}
function score(t) {                            // > 0 only for text that looks like a real name
    t = t.replace(/^\s+|\s+$/g, "");
    if (t.length < 4) return 0;
    if (/[^A-Za-z0-9 .,'&+\-\/()]/.test(t)) return 0;          // symbols like # _ ^ ` { } ~ = mean settings, not text
    var letters = (t.match(/[A-Za-z]/g) || []).length, chars = t.replace(/ /g, "").length;
    if (letters < 3 || letters < chars * 0.6) return 0;           // mostly letters
    if (!/[a-z]/.test(t) && letters < 5) return 0;                // short all-caps runs are usually settings
    if (!/[aeiouyAEIOUY]/.test(t)) return 0;                      // real words have vowels
    return letters;
}

function identify(m) {
    if (!m || m.length < 3) return "-";
    var k3 = m.length > 3 ? hx(m[1]) + " " + hx(m[2]) + " " + hx(m[3]) : "";
    var maker, idBytes, p;
    if (m[1] === 0x00) { maker = MAKERS3[k3] || "Maker"; idBytes = k3; p = 4; }
    else { maker = MAKERS1[m[1]] || "Maker"; idBytes = hx(m[1]); p = 2; }
    var parts = [maker + " (" + idBytes + ")"], b = m[p], b2 = m[p + 1], b3 = m[p + 2];
    function add(label, bytes) { parts.push(label + " (" + bytes + ")"); }
    if (m[1] === 0x7E || m[1] === 0x7F) {
        add("Device " + (m[2] === 0x7F ? "All" : (m[2] + 1)), hx(m[2]));
        if (m[1] === 0x7E && m[3] === 0x06 && m[4] === 0x02 && m.length > 9) {
            var key = "00 " + hx(m[6]) + " " + hx(m[7]);
            var mk = m[5] === 0 ? (MAKERS3[key] || "Maker") : (MAKERS1[m[5]] || "Maker");
            var q = m[5] === 0 ? 8 : 6;
            add("Identity Reply", "06 02");
            add(mk, m[5] === 0 ? key : hx(m[5]));
            add("Family", hx(m[q]) + " " + hx(m[q + 1]));
            add("Model", hx(m[q + 2]) + " " + hx(m[q + 3]));
        } else add("Sub-ID", hx(m[3]) + " " + hx(m[4]));
    } else if (m[1] === 0x41) {                                     // Roland: device, model, command
        add("Device " + (b + 1), hx(b));
        add(b2 === 0x16 ? D10 : "Model", hx(b2));
        if (ROLAND_CMD[b3]) add(ROLAND_CMD[b3], hx(b3));
        if (b2 === 0x16 && hasAddr(m)) { var ar = d10Area(a7(m[5], m[6], m[7])); if (ar) add(ar.name, addr3(a7(m[5], m[6], m[7]))); }
    } else if (m[1] === 0x43) {                                     // Yamaha: 0n/1n/2n = channel n+1
        add("Channel " + ((b & 0x0F) + 1), hx(b));
    } else if (m[1] === 0x42) {                                     // Korg: 3n = channel n+1, model, function
        if ((b & 0xF0) === 0x30) add("Channel " + ((b & 0x0F) + 1), hx(b));
        add("Model", hx(b2)); add("Function", hx(b3));
    } else if (maker === "Novation" && m.length > 13) {
        // Novation synth layout (K-Station manual): type, product, SysEx channel, message type,
        // control, version, version incr., bank, program, data...
        add(NOVATION_TYPE[m[4]] || "Type", hx(m[4]));
        add(NOVATION_MODEL[m[5]] || "Model", hx(m[5]));
        add(m[6] === 0x7F ? "Channel All" : "Channel " + (m[6] + 1), hx(m[6]));
        add(m[7] === 0x00 ? "Current Sound" : "Program Dump", hx(m[7]));
        add(m[7] === 0x00 ? "Program: none" : "Bank " + m[11] + " Program " + m[12], hx(m[11]) + " " + hx(m[12]));
    }
    var name = findName(m);
    if (name) parts.push("Name: " + name);
    parts.push(m.length + " bytes");
    return parts.join("  |  ");
}

// known header bytes: [{i: first byte, n: count, label}]
function fields(m) {
    var f = [], add = function (i, n, label) { if (i + n <= m.length) f.push({ i: i, n: n, label: label }); };
    if (!m || m.length < 4) return f;
    if (m[1] === 0x00) add(1, 3, MAKERS3[hx(m[1]) + " " + hx(m[2]) + " " + hx(m[3])] || "Maker");
    else add(1, 1, MAKERS1[m[1]] || "Maker");
    if (m[1] === 0x7E || m[1] === 0x7F) {
        add(2, 1, "Device " + (m[2] === 0x7F ? "All" : (m[2] + 1)));
        add(3, 2, (m[3] === 0x06 && m[4] === 0x02) ? "Identity Reply" : "Sub-ID");
    } else if (m[1] === 0x41) {
        add(2, 1, "Device " + (m[2] + 1));
        add(3, 1, m[3] === 0x16 ? D10 : "Model");
        if (ROLAND_CMD[m[4]]) add(4, 1, ROLAND_CMD[m[4]]);
        if (hasAddr(m)) { var ar = m[3] === 0x16 ? d10Area(a7(m[5], m[6], m[7])) : null; add(5, 3, ar ? ar.name : "Address"); }
    } else if (m[1] === 0x43) {
        add(2, 1, "Channel " + ((m[2] & 0x0F) + 1));
    } else if (m[1] === 0x42) {
        if ((m[2] & 0xF0) === 0x30) add(2, 1, "Channel " + ((m[2] & 0x0F) + 1));
        add(3, 1, "Model");
    } else if (m[1] === 0x00 && m[2] === 0x20 && m[3] === 0x29 && m.length > 13) {
        add(4, 1, NOVATION_TYPE[m[4]] || "Type");
        add(5, 1, NOVATION_MODEL[m[5]] || "Model");
        add(6, 1, m[6] === 0x7F ? "Channel All" : "Channel " + (m[6] + 1));
        add(7, 1, m[7] === 0x00 ? "Current Sound" : "Program Dump");
        if (m[7] !== 0x00) add(11, 2, "Bank " + m[11] + " Program " + m[12]);
    }
    return f;
}

function refresh() {
    storeLater();
    ui("info", cache.length ? "Cache: " + cache.length + (cache.length === 1 ? " msg / " : " msgs / ") + bytesOf(cache) + " bytes" + (edited ? " - edited" : "") : "Cache: empty");
    ui("last", lastIn ? lastIn : (lastMsg ? identify(lastMsg) : "-"));
}

// ------------------------------------------------------------------ startup / settings
function init() {
    refresh();
    status("Listening");
}

// ------------------------------------------------------------------ incoming
function sx(b) { curSx = feed(curSx, b & 255, "sx"); }

// Notes, CCs etc. are passed through as whole messages, also while sending.
// (Dropping them while a dump was being sent lost note-offs = stuck notes, and clock.)
// Each message is output in one go, so a SysEx being sent can never land inside it.
var thru = [], thruStatus = 0, thruNeed = 0;

function dataLen(s) {
    if (s >= 0xF0) return (s === 0xF1 || s === 0xF3) ? 1 : (s === 0xF2 ? 2 : 0);
    var hi = s & 0xF0;
    return (hi === 0xC0 || hi === 0xD0) ? 1 : 2;
}

function thruFlush() {
    var i;
    monitor(thru);
    for (i = 0; i < thru.length; i++) outlet(2, thru[i]);
    thru = [];
}

function passThru(b) {
    if (b >= 0x80) {                                                   // status byte
        thruStatus = b; thruNeed = dataLen(b); thru = [b];
        if (thruNeed === 0) { thruFlush(); thruStatus = 0; }
        return;
    }
    if (thruStatus === 0) return;                                      // stray data byte
    if (thru.length === 0) thru = [thruStatus];                        // running status
    thru.push(b);
    if (thru.length > thruNeed) {
        thruFlush();
        if (thruStatus >= 0xF0) thruStatus = 0;                        // no running status for system msgs
    }
}

function rx(b) {
    b = b & 255;
    if (b >= 248) { outlet(2, b); return; }                            // clock etc: pass at once, never stored
    if (b === 240) { miInSx = true; thru = []; thruStatus = 0; curMi = feed(curMi, b, "mi"); return; }
    if (miInSx) {
        if (b < 128 || b === 247) {
            curMi = feed(curMi, b, "mi");
            if (b === 247) miInSx = false;
            return;                                                    // SysEx is never echoed back
        }
        miInSx = false;
        curMi = null;                                                  // SysEx broken off
    }
    if (b === 247) return;                                             // stray end of SysEx
    passThru(b);
}

// Receive state for the status line: "Receiving..." while SysEx bytes come in, "Received ..." once
// nothing has arrived for RX_QUIET ms (a dump of several messages counts as one).
var RX_QUIET = 600, rxActive = false, rxLast = 0, rxMsgs = 0, rxBytes = 0, rxShown = "";

function feed(cur, b, src) {                   // returns the message still being assembled
    if (b === 240 || cur !== null) {
        if (!rxActive && !sending) { rxActive = true; rxMsgs = 0; rxBytes = 0; rxShown = ""; }
        rxLast = now();
    }
    if (b === 240) return [240];
    if (cur === null) return null;
    if (b < 128) { cur.push(b); return cur; }
    if (b === 247) { cur.push(247); arrive(cur, src); }
    return null;
}

function arrive(m, src) {
    var t = now(), key = m.join(","), i, r;
    for (i = recent.length - 1; i >= 0; i--) if (t - recent[i].t > DUP_MS) recent.splice(i, 1);
    for (i = 0; i < recent.length; i++) {
        r = recent[i];
        if (!r.used && r.src !== src && r.key === key) { r.used = true; return; }   // same msg, other input
    }
    recent.push({ key: key, src: src, t: t, used: false });
    gotMsg(m);
}

// ------------------------------------------------------------------ MIDI monitor (CC / NRPN / RPN / Program)
// The bottom line of the device shows the last thing that came in: a SysEx message is described as
// before, a CC as  MIDI in:  ch1  CC 7 = 100 . CC 99/98 (+ 6/38) are shown as one NRPN line,
// CC 101/100 (+ 6/38) as RPN. Notes, pitch bend and aftertouch are not shown.
var monDirty = false, ctl = {};

function monitor(msg) {
    var st = msg[0], hi = st & 0xF0, ch = (st & 15) + 1, c, v, s, key, text;
    if (hi === 0xC0) { monAdd("pc" + ch, "ch" + ch + "  Program " + msg[1]); return; }
    if (hi !== 0xB0) return;
    c = msg[1]; v = msg[2];
    s = ctl[ch] || (ctl[ch] = { nm: 127, nl: 127, rm: 127, rl: 127, sel: "", vm: 0 });
    if (c === 99) { s.nm = v; s.sel = "n"; return; }                 // parameter number parts: no line yet
    if (c === 98) { s.nl = v; s.sel = "n"; return; }
    if (c === 101) { s.rm = v; s.sel = "r"; return; }
    if (c === 100) { s.rl = v; s.sel = "r"; return; }
    var pm = s.sel === "n" ? s.nm : s.rm, pl = s.sel === "n" ? s.nl : s.rl;
    if (s.sel && !(s.sel === "r" && pm === 127 && pl === 127) && (c === 6 || c === 38 || c === 96 || c === 97)) {
        key = s.sel + ch + ":" + pm + ":" + pl;
        text = "ch" + ch + "  " + (s.sel === "n" ? "NRPN " : "RPN ") + pm + ":" + pl + "  ";
        if (c === 6) { s.vm = v; text += "= " + v; }
        else if (c === 38) text += "= " + s.vm + ":" + v + "  (" + (s.vm * 128 + v) + ")";
        else text += c === 96 ? "+1" : "-1";
        monAdd(key, text);
        return;
    }
    monAdd("cc" + ch + ":" + c, "ch" + ch + "  CC " + c + " = " + v);
}

function monAdd(key, text) {
    lastIn = "MIDI in:  " + text;
    monDirty = true;                            // shown by onTick (at most 5 times a second)
}

function gotMsg(m) {
    if (waitingId && m.length >= 6 && m[1] === 0x7E && m[3] === 0x06 && m[4] === 0x02) {
        waitingId = false; rxActive = false;     // the reply is not a dump: no Receiving / Received
        lastMsg = m; lastIn = ""; dirty = true;
        status("Test OK - the synth answered");
        return;
    }
    if (sending) return;                       // ignore echoes while restoring
    cache.push(m);
    rxMsgs++; rxBytes += m.length;
    lastMsg = m; lastIn = ""; dirty = true;
}

function onTick() {
    if (dirty) {
        dirty = false;
        refresh();
    }
    if (rxActive) {
        var t;
        if (now() - rxLast < RX_QUIET) t = "Receiving..." + (rxMsgs > 1 ? " " + rxMsgs + " msgs / " + rxBytes + " bytes" : "");
        else {
            rxActive = false;
            t = rxMsgs === 0 ? (rxShown ? "Incomplete SysEx - nothing added" : "") : "Received " + rxMsgs + (rxMsgs === 1 ? " msg / " : " msgs / ") + rxBytes +
                " bytes" + (autoSave ? autoSaveDump(cache.slice(cache.length - rxMsgs)) : "");
        }
        if (t && t !== rxShown) { rxShown = t; status(t); }
    }
    if (monDirty) { monDirty = false; ui("last", lastIn); }
    if (storeDirty && !rxActive) store();
    if (statusText !== "Listening" && !rxActive && !sending && !waitingId && now() - statusAt > IDLE_MS) status("Listening", true);
    if (waitingId && now() - waitStart > 2000) {
        waitingId = false;
        status("Test: no reply - check MIDI From / To and arm the track");
    }
}

// ------------------------------------------------------------------ send
function sendreq() {
    if (sending) { stopSend("Sending stopped"); return; }
    if (cache.length === 0) { status("Nothing to send"); return; }
    startSend(cache.slice(0), "Sent " + cache.length + (cache.length === 1 ? " msg / " : " msgs / ") + bytesOf(cache) + " bytes");
}

function startSend(msgs, doneText) {
    plan = msgs; pi = 0; sending = true; sendInfo = doneText;
    if (msgs.length > 1) status("Sending 1 / " + msgs.length);
    sendStep();
}

function sendStep() {
    if (!sending) return;
    var m = plan[pi], i;
    for (i = 0; i < m.length; i++) outlet(2, m[i]);
    pi++;
    if (pi >= plan.length) { sending = false; status(sendInfo); return; }
    if (pi % 4 === 0) status("Sending " + (pi + 1) + " / " + plan.length, true);
    sendTask.schedule(gapAfter(m));
}

function stopSend(msg) { sending = false; sendTask.cancel(); if (msg) status(msg); }

// ------------------------------------------------------------------ test + hex request
function test() {
    if (sending) { status("Busy sending"); return; }
    waitingId = true; waitStart = now();
    status("Test: waiting for reply...");
    startSend([[0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7]], "Test: waiting for reply...");
}

function hex() {
    // Max turns typed tokens like "06" or "10" into numbers; pad odd-length ones so "6" -> "06"
    var args = arrayfromargs(arguments), i, j, v;
    for (i = 0; i < args.length; i++) {
        if (typeof args[i] === "number") {
            args[i] = String(Math.round(args[i]));
            if (args[i].length % 2) args[i] = "0" + args[i];
        }
    }
    var s = args.join(" ").replace(/[^0-9a-fA-F\s]/g, " ");
    var toks = s.split(/\s+/), bytes = [], shown = [];
    for (i = 0; i < toks.length; i++) {
        for (j = 0; j < toks[i].length; j += 2) {
            v = parseInt(toks[i].substr(j, 2), 16);
            if (isNaN(v)) continue;
            bytes.push(v); shown.push(hx(v));
        }
    }
    if (bytes.length === 0) { status("No hex bytes"); return; }
    if (bytes[0] !== 240 || bytes[bytes.length - 1] !== 247) { outlet(0, ["text"].concat(shown)); status("A request starts with F0 and ends with F7"); return; }
    var note = rolandCk(bytes);
    shown = [];
    for (i = 0; i < bytes.length; i++) shown.push(hx(bytes[i]));
    outlet(0, ["text"].concat(shown));                             // the box shows what is really sent
    if (sending) { status("Busy sending"); return; }
    startSend([bytes], "Request sent" + note);
}

// Roland RQ1 (11) / DT1 (12), D-110 layout F0 41 dev model cmd addr addr addr ...:
// checksum = 128 - (sum of address + size/data) mod 128. Other messages are not touched.
function rolandCk(b) {
    if (b[1] !== 0x41 || (b[4] !== 0x11 && b[4] !== 0x12)) return "";
    var n = b.length, sum = 0, i, ck, old;
    if (b[4] === 0x11 && n === 12) {                               // RQ1 without checksum: add it
        for (i = 5; i < 11; i++) sum += b[i];
        ck = (128 - (sum % 128)) % 128;
        b.splice(11, 0, ck);
        return " - Roland checksum added (" + hx(ck) + ")";
    }
    if ((b[4] === 0x11 && n === 13) || (b[4] === 0x12 && n >= 11)) {   // checksum typed: correct it if wrong
        for (i = 5; i < n - 2; i++) sum += b[i];
        ck = (128 - (sum % 128)) % 128; old = b[n - 2];
        if (old === ck) return "";
        b[n - 2] = ck;
        return " - Roland checksum corrected (" + hx(old) + " -> " + hx(ck) + ")";
    }
    return "";
}

// ------------------------------------------------------------------ Data window (grid)
// column 0 = offset (hex), columns 1..16 = bytes; a header row before each message
// marks bytes that belong to real words (runs of readable text with letters); "@" (40h) is filler
function textMask(m) {
    var mask = [], i, j, start = -1, run, kt = knownText(m);
    if (kt) {
        for (i = 0; i < kt.length; i++) for (j = kt[i].s; j < kt[i].s + kt[i].n; j++) mask[j] = true;
        return mask;
    }
    for (i = 0; i <= m.length; i++) {
        var c = i < m.length ? m[i] : 0;
        var ok = i > 0 && i < m.length - 1 && c >= 0x20 && c <= 0x7E && c !== 0x40;
        if (ok && start < 0) start = i;
        if (!ok && start >= 0) {
            run = "";
            for (j = start; j < i; j++) run += String.fromCharCode(m[j]);
            if (score(run.replace(/^\s+|\s+$/g, "")) > 0) for (j = start; j < i; j++) mask[j] = true;
            start = -1;
        }
    }
    return mask;
}

var rowInfo = [];                               // grid row -> {m: message index, k: first byte, head: true for header rows}

// highlight: the byte(s) being looked at or changed get a yellow background, and a name letter
// is marked [x] in the text on the right, so byte and letter can be found in each other
var hl = null;                                  // {m: message index, pos: [byte offsets], mark: offset of the marked letter or -1}
var hiDirty = {};                               // "row col" of cells that have a yellow background now
var HI = [255, 230, 120], BG = [255, 255, 255];
function gridRow(i, k) { for (var r = 0; r < rowInfo.length; r++) if (rowInfo[r] && !rowInfo[r].head && rowInfo[r].m === i && rowInfo[r].k === k) return r; return -1; }
function paintCell(col, r, on) {
    var c = on ? HI : BG;
    outlet(1, ["cell", col, r, "brgb", c[0], c[1], c[2]]);
    if (on) hiDirty[r + " " + col] = true; else delete hiDirty[r + " " + col];
}
function setHi(i, pos, mark) {
    var old = hl, q, r, k, done = {};
    hl = { m: i, pos: pos, mark: mark };
    if (old) for (q = 0; q < old.pos.length; q++) {               // the old ones back to white
        k = old.pos[q] - old.pos[q] % 16; r = gridRow(old.m, k);
        if (r >= 0 && !(old.m === i && pos.indexOf(old.pos[q]) >= 0)) paintCell(1 + old.pos[q] - k, r, false);
    }
    if (old && old.mark >= 0 && old.m < cache.length) { k = old.mark - old.mark % 16; r = gridRow(old.m, k); if (r >= 0) { renderRow(old.m, k, r, msgInfo(cache[old.m], old.m)); done[r] = true; } }
    for (q = 0; q < pos.length; q++) { k = pos[q] - pos[q] % 16; r = gridRow(i, k); if (r >= 0) paintCell(1 + pos[q] - k, r, true); }
    if (mark >= 0) { k = mark - mark % 16; r = gridRow(i, k); if (r >= 0 && !done[r]) renderRow(i, k, r, msgInfo(cache[i], i)); }
}

// ------------------------------------------------------------------ compare
// Every message is compared with the nearest earlier message of the same kind (same length and
// same maker / type / model bytes). Bytes that differ are shown red in the Data window, so you
// can dump a sound, turn one knob, dump again and see which bytes belong to that knob.
function sameKind(a, b) {
    if (a.length !== b.length) return false;
    var n = hasAddr(a) ? 8 : 6;                                  // Roland: same address, so dump 1 is compared with dump 2
    for (var q = 1; q < n && q < a.length; q++) if (a[q] !== b[q]) return false;
    return true;
}
function refOf(i) {                             // index of the message #i is compared with, or -1
    for (var j = i - 1; j >= 0; j--) if (sameKind(cache[j], cache[i])) return j;
    return -1;
}
function diffOf(i) {                            // {ref, pos: [offsets that differ], changed: []} or null
    var ref = refOf(i), d, q;
    if (ref < 0) return null;
    d = { ref: ref, pos: [], changed: [] };
    for (q = 0; q < cache[i].length; q++) if (cache[i][q] !== cache[ref][q]) { d.pos.push(q); d.changed[q] = true; }
    return d;
}
function diffText(i, d, max) {                  // "#2: 3 bytes differ from #1: 0021 0045 00A4"
    var list = [], q, n = d.pos.length;
    for (q = 0; q < n && q < max; q++) list.push(off4(d.pos[q]));
    return "#" + (i + 1) + ": " + (n === 0 ? "same as #" + (d.ref + 1) :
        n + (n === 1 ? " byte differs" : " bytes differ") + " from #" + (d.ref + 1) + ": " + list.join(" ") + (n > max ? " ..." : ""));
}

function msgInfo(m, i) {                        // what to colour and label in one message (i: its index, for compare)
    var mask = textMask(m), fl = fields(m), known = [], labels = {}, x, y, row;
    for (x = 0; x < fl.length; x++) {
        for (y = fl[x].i; y < fl[x].i + fl[x].n; y++) known[y] = true;
        row = Math.floor(fl[x].i / 16);
        labels[row] = (labels[row] ? labels[row] + "  " : "") + fl[x].label;
    }
    if (isKS(m)) {                                               // KS program: the sections in each row
        for (row = 0; row * 16 < m.length; row++) {
            var secs = [], p2, sc, named = false;
            for (p2 = row * 16; p2 < row * 16 + 16; p2++) if (mask[p2] && m[p2] > 0x20 && m[p2] <= 0x7E) named = true;   // a letter, not an empty field
            if (named) continue;                                 // rows with the names show the names, not long labels
            for (p2 = Math.max(row * 16, 13); p2 < row * 16 + 16 && p2 < 269; p2++) {
                sc = ksSection(p2 - 13);
                if (secs[secs.length - 1] !== sc) secs.push(sc);
            }
            if (secs.length) labels[row] = (labels[row] ? labels[row] + "  " : "") + secs.join(" / ");
        }
    }
    if (isD10Data(m)) {                                          // a new tone / timbre / patch starts in this row
        var st = a7(m[5], m[6], m[7]), p, ar, seen = {};
        for (p = 9; p < m.length - 2; p++) {
            ar = d10Area(st + p - 8);
            if (!ar || ar.off !== 0) continue;
            row = Math.floor(p / 16);
            labels[row] = labels[row] ? labels[row] + "  " + (seen[row] ? ar.name.replace(/^.*?(#|P-|note |part )/, "$1") : ar.name) : ar.name;
            seen[row] = true;
        }
    }
    var d = i === undefined ? null : diffOf(i);
    return { mask: mask, known: known, labels: labels, diff: d, changed: d ? d.changed : [] };
}

function renderHead(i, r, info) {
    var m = cache[i], d = info ? info.diff : null;
    outlet(1, ["set", 0, r, "#" + (i + 1)]);
    outlet(1, ["set", 1, r, String(m.length)]);
    outlet(1, ["set", 2, r, "bytes"]);
    // compare summary in the label column: "26 bytes differ from #1" (red) or "same as #1"
    outlet(1, ["set", 17, r, !d ? "" : d.pos.length === 0 ? "same as #" + (d.ref + 1) :
        d.pos.length + (d.pos.length === 1 ? " byte differs" : " bytes differ") + " from #" + (d.ref + 1)]);
    outlet(1, ["cell", 17, r, "frgb", d && d.pos.length ? 200 : 0, 0, 0]);
}

function renderRow(i, k, r, info) {
    var m = cache[i], j, txt = "", col, ch, on;
    outlet(1, ["set", 0, r, ("000" + k.toString(16).toUpperCase()).slice(-4)]);
    for (j = k; j < k + 16; j++) {
        col = 1 + j - k;
        if (j >= m.length) { outlet(1, ["set", col, r, ""]); continue; }
        outlet(1, ["set", col, r, hx(m[j])]);
        on = hl && hl.m === i && hl.pos.indexOf(j) >= 0;
        if (on || hiDirty[r + " " + col]) paintCell(col, r, on);
        ch = info.mask[j] ? String.fromCharCode(m[j]) : " ";
        if (hl && hl.m === i && hl.mark === j && info.mask[j]) ch = "[" + ch + "]";
        if (info.changed[j]) { outlet(1, ["cell", col, r, "frgb", 220, 0, 0]); txt += ch; }
        else if (info.known[j]) { outlet(1, ["cell", col, r, "frgb", 0, 140, 60]); txt += " "; }
        else if (info.mask[j]) { outlet(1, ["cell", col, r, "frgb", 0, 70, 230]); txt += ch; }
        else { outlet(1, ["cell", col, r, "frgb", 0, 0, 0]); txt += " "; }
    }
    txt = txt.replace(/^\s+|\s+$/g, "");
    if (info.labels[k / 16]) txt = info.labels[k / 16] + (txt ? "  " + txt : "");
    outlet(1, ["set", 17, r, txt]);
}

function data() {
    // columns: 0 = offset, 1-16 = the 16 bytes (green = known header, blue = name,
    // red = differs from the earlier message it is compared with), 17 = labels and text
    var rows = 0, i, k, r = 0, info;
    for (i = 0; i < cache.length; i++) rows += 1 + Math.ceil(cache[i].length / 16);
    outlet(1, "open");
    undoButtons(true);
    outlet(1, ["title", "SysEx Data"]);           // bytes may have moved: clear the old readout
    outlet(1, "cols", 18);
    outlet(1, "rows", Math.max(rows, 1));
    outlet(1, "colwidth", 30);
    outlet(1, "col", 0, "width", 44);
    outlet(1, "col", 17, "width", 300);
    outlet(1, "rowheight", 18);
    outlet(1, "selmode", 5);                    // 5 = inline edit: double-click a cell to type in it
    outlet(1, "clear", "all");
    rowInfo = []; hl = null; hiDirty = {};
    if (cache.length === 0) outlet(1, ["set", 0, 0, "empty"]);
    for (i = 0; i < cache.length; i++) {
        info = msgInfo(cache[i], i);
        rowInfo[r] = { m: i, head: true };
        renderHead(i, r++, info);
        if (info.diff) { post("SysEx Compare " + diffText(i, info.diff, 100000) + "\n"); }
        for (k = 0; k < cache[i].length; k += 16, r++) { rowInfo[r] = { m: i, k: k }; renderRow(i, k, r, info); }
    }
    post("SysEx Data: " + cache.length + " msgs, " + rows + " rows sent to the grid\n");
}

function redrawMsg(i) {                         // redraw one message's rows in place (keeps the scroll position)
    var r, k, info = {};                         // also redraws later messages compared with it (their red bytes change)
    for (k = i; k < cache.length; k++) if (k === i || sameKind(cache[k], cache[i])) info[k] = msgInfo(cache[k], k);
    for (r = 0; r < rowInfo.length; r++) {
        if (!rowInfo[r] || !info[rowInfo[r].m]) continue;
        k = rowInfo[r].m;
        if (rowInfo[r].head) renderHead(k, r, info[k]); else renderRow(k, rowInfo[r].k, r, info[k]);
    }
    lastMsg = cache[i]; lastIn = ""; refresh();
}

// ------------------------------------------------------------------ editing in the Data window
function fixChecksum(m) {                       // Roland DT1: checksum = 128 - (sum of address + data) mod 128
    if (m[1] === 0x41 && m[4] === 0x12 && m.length > 8) {
        var sum = 0, i;
        for (i = 5; i < m.length - 2; i++) sum += m[i];
        m[m.length - 2] = (128 - (sum % 128)) % 128;
        return true;
    }
    return false;
}

function edit() {                               // from the grid: col row value...
    var a = arrayfromargs(arguments), col = a[0], r = a[1], val = a.slice(2).join(" ");
    if (col === "undo" || col === "redo") {                         // the Undo / Redo buttons in the Data window:
        var now = new Date().getTime();                              // one click = one step, even if the button
        if (col === lastStepCmd && now - lastStepAt < 300) return;   // sends its click twice (bang and 1)
        lastStepCmd = col; lastStepAt = now;
        if (col === "undo") undo(); else redo();
        return;
    }
    var ri = rowInfo[r];
    if (!ri) return;
    var m = cache[ri.m];
    if (!ri.head && col === 17) { editText(ri.m, ri.k, val); return; }
    if (ri.head || col < 1 || col > 16) { redrawMsg(ri.m); setHi(ri.m, [], -1); return; }   // no byte here: nothing highlighted
    var pos = ri.k + col - 1;
    if (pos >= m.length) return;
    var cmd = String(val).replace(/^\s+|\s+$/g, "").match(/^(ins|del)\b\s*(.*)$/i);
    if (cmd) { if (cmd[1].toLowerCase() === "ins") insertBytes(ri.m, pos, cmd[2]); else deleteBytes(ri.m, pos, cmd[2]); return; }
    var s = String(val).replace(/^0x/i, "").replace(/\s/g, "");
    var v = parseInt(s, 16);
    if (s === "" || isNaN(v)) { redrawMsg(ri.m); return; }
    var info0 = msgInfo(m);
    if (v === m[pos]) { showByte(m, pos, ri.m); setHi(ri.m, [pos], info0.mask[pos] ? pos : -1); return; }   // just a click: show the byte in all formats
    if (pos === 0 || pos === m.length - 1) { status("F0 and F7 cannot be changed"); redrawMsg(ri.m); return; }
    if (v < 0 || v > 0x7F) { status("A data byte must be 00 to 7F"); redrawMsg(ri.m); return; }
    pushUndo({ obj: m, before: m.slice(0), edited: edited, what: "byte " + off4(pos) + " " + hx(m[pos]) + " -> " + hx(v) });
    m[pos] = v;
    fixChecksum(m);
    edited = true;
    redrawMsg(ri.m);
    setHi(ri.m, [pos], msgInfo(m).mask[pos] ? pos : -1);
}

function isDT1(m) { return m[1] === 0x41 && m[4] === 0x12 && m.length > 8; }   // same test as fixChecksum
function off4(p) { return ("000" + p.toString(16).toUpperCase()).slice(-4); }

// the selected byte in hex, decimal and ASCII: in the Data window's title bar (and on the status line)
function showByte(m, pos, i) {
    var t = readout(m, pos), d = i === undefined ? null : diffOf(i);
    if (d && d.changed[pos]) t += "   (#" + (d.ref + 1) + ": " + hx(cache[d.ref][pos]) + "h = " + cache[d.ref][pos] + ")";
    outlet(1, ["title", "SysEx Data  -  " + t]);
    status(t);
}

// the selected byte in hex, decimal and ASCII
function readout(m, pos) {
    var b = m[pos];
    var asc = b >= 0x20 && b <= 0x7E ? "  '" + String.fromCharCode(b) + "'" : "";
    return "Byte " + off4(pos) + ":  " + hx(b) + "h  =  " + b + " dec" + asc + rolandAddr(m, pos) + ksParam(m, pos);
}

// Roland DT1: where a data byte lives in the synth's memory = start address + offset, counted in 7-bit steps (7F + 1 = 01 00)
function rolandAddr(m, pos) {
    if (!(isDT1(m) || isD10Data(m)) || pos < 8 || pos > m.length - 3) return "";
    var a = a7(m[5], m[6], m[7]) + (pos - 8), ar = isD10(m) ? d10Area(a) : null;
    return "   addr " + addr3(a) + (ar ? "  " + ar.name + ", offset " + off7(ar.off) : "");
}

// Data window: type  ins 41 10  into a byte to insert bytes before it,  del  (or  del 4)  to delete it (and the next ones)
function insertBytes(i, pos, text) {
    var m = cache[i], toks = String(text).split(/[\s,]+/), bytes = [], q, v;
    for (q = 0; q < toks.length; q++) {
        if (toks[q] === "") continue;
        if (!/^[0-9a-fA-F]{1,2}$/.test(toks[q])) { status("ins: '" + toks[q] + "' is not a hex byte"); redrawMsg(i); return; }
        v = parseInt(toks[q], 16);
        if (v > 0x7F) { status("ins: data bytes must be 00 to 7F (" + hx(v) + " is not)"); redrawMsg(i); return; }
        bytes.push(v);
    }
    if (bytes.length === 0) bytes = [0];                           // plain "ins" inserts one 00
    if (pos === 0) { status("Nothing can go before F0"); redrawMsg(i); return; }
    if (isDT1(m) && pos === m.length - 1) pos = m.length - 2;     // Roland: new data goes before the checksum
    pushUndo({ obj: m, before: m.slice(0), edited: edited, what: "insert at " + off4(pos) });
    m.splice.apply(m, [pos, 0].concat(bytes));
    fixChecksum(m);
    edited = true; lastMsg = cache[i]; lastIn = ""; data(); refresh();                       // refresh: the byte count changed
    status("Inserted " + bytes.length + " byte" + (bytes.length > 1 ? "s" : "") + " at " + off4(pos));
}

function deleteBytes(i, pos, text) {
    var m = cache[i], n = String(text).replace(/\s/g, "") === "" ? 1 : parseInt(text, 10);
    if (isNaN(n) || n < 1) { status("del: type  del  or  del 4  (how many bytes)"); redrawMsg(i); return; }
    if (pos === 0 || pos >= m.length - 1) { status("F0 and F7 cannot be deleted"); redrawMsg(i); return; }
    var end = isDT1(m) ? m.length - 2 : m.length - 1;           // never the F7, nor the Roland checksum
    if (pos >= end) { status("The Roland checksum cannot be deleted - it is recalculated"); redrawMsg(i); return; }
    n = Math.min(n, end - pos);
    pushUndo({ obj: m, before: m.slice(0), edited: edited, what: "delete at " + off4(pos) });
    m.splice(pos, n);
    fixChecksum(m);
    edited = true; lastMsg = cache[i]; lastIn = ""; data(); refresh();                       // refresh: the byte count changed
    status("Deleted " + n + " byte" + (n > 1 ? "s" : "") + " at " + off4(pos));
}

function editText(i, k, val) {                  // typed into the text column of a data row
    var m = cache[i], info = msgInfo(m), j, targets = [], row = "";
    for (j = k; j < k + 16 && j < m.length; j++) row += info.mask[j] ? String.fromCharCode(m[j]) : " ";
    var shown = row.replace(/^\s+|\s+$/g, ""), fi = row.search(/\S/);
    if (fi < 0) {
        var typed = String(val), lb = info.labels[k / 16];
        if (lb && typed.indexOf(lb) === 0) typed = typed.substr(lb.length);
        if (hl && hl.mark >= k && hl.mark < k + 16) typed = typed.replace(/\[([\x20-\x7E])\]/, "$1");
        if (typed.replace(/\s/g, "") === "") { setHi(i, [], -1); return; }   // a click on a row without letters
        status("This row has no name letters - change its bytes instead"); redrawMsg(i); setHi(i, [], -1); return;
    }
    for (j = k + fi; j < k + 16 && j < m.length - 1 && info.mask[j]; j++) targets.push(j);
    var kt = knownText(m), q;                                        // a name that starts in this row and runs on
    for (q = 0; kt && q < kt.length; q++)                            // into the next row is changed as a whole
        if (kt[q].s === targets[0] && kt[q].n > targets.length) { targets = []; for (j = kt[q].s; j < kt[q].s + kt[q].n; j++) targets.push(j); }
    var t = String(val), lab = info.labels[k / 16];
    if (lab && t.indexOf(lab) === 0) t = t.substr(lab.length);
    if (hl && hl.m === i && hl.mark >= k && hl.mark < k + 16) t = t.replace(/\[([\x20-\x7E])\]/, "$1");   // the [x] marker is not text
    t = t.replace(/^\s+/, "").replace(/[^\x20-\x7E]/g, "").replace(/@/g, "");
    if (t.replace(/\s+$/, "") === shown) { setHi(i, targets, -1); return; }   // a click: show its bytes
    pushUndo({ obj: m, before: m.slice(0), edited: edited, what: "text at " + off4(targets[0]) });
    for (j = 0; j < targets.length; j++) m[targets[j]] = j < t.length ? t.charCodeAt(j) : 0x20;
    fixChecksum(m);
    edited = true;
    hl = null;
    redrawMsg(i);
    setHi(i, targets, -1);
}

// ------------------------------------------------------------------ files
// Save format, chosen with the syx | mid | txt selector next to Save (stored with the Live set).
// A file name typed with its own .syx / .mid / .txt ending wins over the selector.
var SAVE_FORMATS = ["syx", "mid", "txt"], saveFormat = "syx";
function saveformat(v) { saveFormat = SAVE_FORMATS[Math.max(0, Math.min(2, Math.round(v)))]; }

function savereq() {
    if (cache.length === 0) { status("Nothing to save"); return; }
    // Max's savedialog treats this as a file type it doesn't know, so the dialog lists "All Files (*.*)"
    // instead of its text types. (It does not fill in the name; Max offers no way to filter .syx/.mid/.txt.)
    outlet(0, ["dialog", "symbol", saveName()]);
}

function saveName() {                            // "Big Bass.syx" (one sound) or "SysEx dump 12 msgs.syx"
    var nm = cache.length === 1 ? findName(cache[0]) : "";
    nm = nm.replace(/[\\\/:*?"<>|]/g, "").replace(/^[\s.]+|[\s.]+$/g, "");
    return (nm || "SysEx dump" + (cache.length > 1 ? " " + cache.length + " msgs" : "")) + "." + saveFormat;
}

// write msgs to path p in the format of its ending (.mid / .txt / else .syx); returns "" or an error text
function writeMsgs(p, msgs) {
    var asMid = /\.midi?$/i.test(p), asTxt = /\.txt$/i.test(p);
    var flat = asMid ? smfBytes(msgs) : asTxt ? txtBytes(msgs) : [], i, j;
    if (!asMid && !asTxt) for (i = 0; i < msgs.length; i++) for (j = 0; j < msgs[i].length; j++) flat.push(msgs[i][j]);
    var f = new File(p, "write");
    if (!f.isopen) f = new File(p, "readwrite");
    if (!f.isopen) f = new File(p, "write", "TEXT");
    if (!f.isopen) { post("SysEx: cannot write " + p + "\n"); return "cannot write " + base(p); }
    f.position = 0;
    for (i = 0; i < flat.length; i += 4096) f.writebytes(flat.slice(i, i + 4096));
    f.eof = flat.length;
    f.close();
    var chk = new File(p, "read"), size = chk.isopen ? chk.eof : -1;
    if (chk.isopen) chk.close();
    return size === flat.length ? "" : "wrote " + size + " of " + flat.length + " bytes to " + base(p);
}

function dirOf(p) { var k = p.lastIndexOf("/"); return k >= 0 ? p.substring(0, k + 1) : ""; }

function save() {
    var p = norm(arrayfromargs(arguments).join(" "));
    if (p === "") return;
    // the ending typed in the dialog decides the format; no ending = the syx | mid | txt selector
    if (!/\.(syx|midi?|txt)$/i.test(p)) p += "." + saveFormat;
    var err = writeMsgs(p, cache);
    if (err) { status("Save FAILED - " + err); return; }
    edited = false; folder = dirOf(p); storeLater(); refresh();
    status("Saved " + base(p));                                       // file name only: a full path does not fit
    if (autoPending) { autoPending = false; status("Saved " + base(p) + " - Auto Save uses this folder"); }
}

function load() {
    var p = norm(arrayfromargs(arguments).join(" "));
    if (p === "") return;
    var f = new File(p, "read");
    if (!f.isopen) { status("Cannot open " + base(p)); return; }
    var arr = [], part, n;
    while (f.position < f.eof) {
        n = Math.min(4096, f.eof - f.position);
        part = f.readbytes(n);
        if (!part || part.length === 0) break;
        for (n = 0; n < part.length; n++) arr.push(part[n]);
    }
    f.close();
    var msgs = isSmf(arr) ? smfSysex(arr) : isTxt(arr) ? txtSysex(arr) : splitMsgs(arr);
    if (msgs.length === 0) { status("No SysEx found in " + base(p)); return; }
    pushUndo({ before: cache.slice(0), kept: msgs.length, edited: edited, what: "Load " + base(p) });
    cache = msgs; lastMsg = msgs[msgs.length - 1]; lastIn = ""; edited = false; folder = dirOf(p);
    refresh();
    status("Loaded " + base(p) + " - " + msgs.length + (msgs.length === 1 ? " msg" : " msgs"));
}

// ------------------------------------------------------------------ Standard MIDI Files (.mid)
// Save: format 0, one track, 120 bpm, 96 ticks per quarter; each SysEx is an F0 event, spaced by the
// same pause Send uses. Load: every F0 event (and F7 continuation packets) of every track.
var SMF_PPQ = 96, SMF_MS_PER_TICK = 500 / SMF_PPQ;            // 120 bpm: a quarter = 500 ms

function varLen(n) {                            // MIDI file variable-length number
    var out = [n & 0x7F];
    while ((n >>= 7) > 0) out.unshift((n & 0x7F) | 0x80);
    return out;
}
function be(n, bytes) { var out = [], i; for (i = bytes - 1; i >= 0; i--) out.push((n >>> (8 * i)) & 255); return out; }

function smfBytes(msgs) {
    var trk = [0x00, 0xFF, 0x51, 0x03, 0x07, 0xA1, 0x20], i, j, delta = 0, m;   // tempo 500000 us = 120 bpm
    for (i = 0; i < msgs.length; i++) {
        m = msgs[i];
        trk = trk.concat(varLen(delta), [0xF0], varLen(m.length - 1));
        for (j = 1; j < m.length; j++) trk.push(m[j]);              // data after F0, F7 included
        delta = Math.ceil(gapAfter(m) / SMF_MS_PER_TICK);
    }
    trk = trk.concat(varLen(delta), [0xFF, 0x2F, 0x00]);         // end of track
    return [0x4D, 0x54, 0x68, 0x64].concat(be(6, 4), be(0, 2), be(1, 2), be(SMF_PPQ, 2),
        [0x4D, 0x54, 0x72, 0x6B], be(trk.length, 4), trk);
}

function isSmf(a) { return a.length > 14 && a[0] === 0x4D && a[1] === 0x54 && a[2] === 0x68 && a[3] === 0x64; }

function smfSysex(a) {
    var msgs = [], p = 8 + ((a[4] << 24) | (a[5] << 16) | (a[6] << 8) | a[7]), end, run, st, len, n, cur = null, k;
    function rdVar() { var v = 0, c; do { c = a[p++]; v = (v << 7) | (c & 0x7F); } while (c & 0x80 && p < end); return v; }
    while (p + 8 <= a.length) {
        len = (a[p + 4] << 24) | (a[p + 5] << 16) | (a[p + 6] << 8) | a[p + 7];
        var isTrk = a[p] === 0x4D && a[p + 1] === 0x54 && a[p + 2] === 0x72 && a[p + 3] === 0x6B;
        p += 8; end = Math.min(p + len, a.length);
        if (!isTrk) { p = end; continue; }
        run = 0;
        while (p < end) {
            rdVar();                                               // delta time
            st = a[p];
            if (st & 0x80) p++; else st = run;                     // running status
            if (st === 0xFF) { p++; n = rdVar(); p += n; continue; }               // meta event
            if (st === 0xF0 || st === 0xF7) {                      // SysEx, or a continuation packet
                n = rdVar();
                if (st === 0xF0) cur = [0xF0];
                if (cur) for (k = 0; k < n && p + k < end; k++) cur.push(a[p + k]);
                p += n;
                if (cur && cur[cur.length - 1] === 0xF7) { msgs.push(cur); cur = null; }
                continue;
            }
            if (st < 0x80) break;                                  // broken track
            run = st;
            p += dataLen(st);
        }
        p = end;
    }
    return msgs;
}

// ------------------------------------------------------------------ hex text files (.txt)
// Save: a comment line per message (# ...), then its bytes, 16 per line. Load: any text with hex bytes
// (F0, 0xF0, F0h, commas, no spaces); lines or rest of line after # ; or // are comments.
function txtBytes(msgs) {
    var lines = ["# SysEx Dump Send " + VERSION + " - " + msgs.length + (msgs.length === 1 ? " message" : " messages")], i, k, row, j, out = [], t;
    for (i = 0; i < msgs.length; i++) {
        lines.push("", "# #" + (i + 1) + "  " + identify(msgs[i]));
        for (k = 0; k < msgs[i].length; k += 16) {
            row = [];
            for (j = k; j < k + 16 && j < msgs[i].length; j++) row.push(hx(msgs[i][j]));
            lines.push(row.join(" "));
        }
    }
    t = lines.join("\r\n") + "\r\n";
    for (i = 0; i < t.length; i++) out.push(t.charCodeAt(i) & 0x7F);
    return out;
}

function isTxt(a) {                             // only printable text and line breaks, and no raw F0
    var i, n = Math.min(a.length, 4096);
    if (n === 0) return false;
    for (i = 0; i < n; i++) if (!(a[i] === 9 || a[i] === 10 || a[i] === 13 || (a[i] >= 32 && a[i] < 127))) return false;
    return true;
}

function txtSysex(a) {
    var t = "", i, toks, bytes = [], tok, j, v;
    for (i = 0; i < a.length; i++) t += String.fromCharCode(a[i]);
    t = t.replace(/(#|;|\/\/)[^\n]*/g, " ");                     // comments
    toks = t.split(/[\s,]+/);
    for (i = 0; i < toks.length; i++) {
        tok = toks[i].replace(/^0x/i, "").replace(/h$/i, "");
        if (!/^[0-9a-fA-F]+$/.test(tok)) continue;
        if (tok.length % 2) tok = "0" + tok;
        for (j = 0; j < tok.length; j += 2) { v = parseInt(tok.substr(j, 2), 16); bytes.push(v); }
    }
    return splitMsgs(bytes);
}

// ------------------------------------------------------------------ kept in the Live set
// The cache (and the Auto Save folder) is sent to [pattr sysexcache], a hidden data parameter that
// Live saves with the set. When the set opens, the pattr sends it back here as "restore ...".
// Format: sx1 <folder or -> <one hex string per message>
var storeDirty = false, storedKey = "", folder = "", emptyOk = false;   // emptyOk: Clear was pressed
function storeLater() { storeDirty = true; }

function storeList() {
    var out = ["sx1", folder || "-"], i, j, h;
    for (i = 0; i < cache.length; i++) {
        h = "";
        for (j = 0; j < cache[i].length; j++) h += hx(cache[i][j]);
        out.push(h);
    }
    return out;
}

function store() {
    storeDirty = false;
    // an empty cache is stored only after Clear: when a Live set opens the cache is empty until the
    // pattr has sent back what was saved, and storing that empty cache would wipe the saved dumps
    if (cache.length === 0 && !emptyOk) return;
    var l = storeList(), key = l.join(" ");
    if (key === storedKey) return;                                    // unchanged: don't touch the Live set
    storedKey = key;
    outlet(3, l);
}

function restore() {
    var a = arrayfromargs(arguments), key = a.join(" "), msgs = [], i, j, h, m;
    if (a[0] !== "sx1" || key === storedKey) return;                  // our own echo, or not our data
    storedKey = key; undoStack = []; redoStack = []; undoButtons();
    folder = a[1] && a[1] !== "-" ? String(a[1]) : "";
    for (i = 2; i < a.length; i++) {
        h = String(a[i]); m = [];
        for (j = 0; j + 1 < h.length; j += 2) m.push(parseInt(h.substr(j, 2), 16));
        if (m.length > 1 && m[0] === 0xF0 && m[m.length - 1] === 0xF7) msgs.push(m);
    }
    if (msgs.length === 0) return;
    cache = msgs; lastMsg = msgs[msgs.length - 1]; lastIn = ""; edited = false;
    refresh(); storeDirty = false;
    status("Restored " + msgs.length + (msgs.length === 1 ? " msg" : " msgs") + " from the Live set");
}

// ------------------------------------------------------------------ Auto Save
// With the Auto Save box ticked, every completely received dump is written straight away to the
// folder of the last Save / Load, named after the sound and the time, in the syx | mid | txt format.
var autoSave = false, autoPending = false;

function autosave(v) {
    autoSave = !!v;
    if (autoSave) status(folder ? "Auto Save on" : "Auto Save on - the first dump asks for a folder");
}

function stamp() {
    var d = new Date(), z = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + " " + z(d.getHours()) + "-" + z(d.getMinutes()) + "-" + z(d.getSeconds());
}

function autoSaveDump(msgs) {                   // returns the end of the "Received ..." status text
    if (!folder) { autoPending = true; savereq(); return " - choose a folder for Auto Save"; }
    var nm = msgs.length === 1 ? findName(msgs[0]).replace(/[\\\/:*?"<>|]/g, "").replace(/^[\s.]+|[\s.]+$/g, "") : "";
    var p = folder + (nm || "SysEx dump") + " " + stamp() + "." + saveFormat;
    var err = writeMsgs(p, msgs);
    return err ? " - Auto Save FAILED: " + err : " - saved " + base(p);
}

// ------------------------------------------------------------------ undo / redo
// Every change made with the device can be undone, newest first: a byte or text changed in the Data
// window, ins / del, Clear and Load; Redo puts an undone change back. Dumps that arrived after a
// Clear or Load are kept either way. A new change empties the Redo list.
var undoStack = [], redoStack = [], UNDO_MAX = 50, lastStepCmd = "", lastStepAt = 0;
function pushUndo(e) { undoStack.push(e); if (undoStack.length > UNDO_MAX) undoStack.shift(); redoStack = []; undoButtons(); }
// Undo / Redo are greyed out when there is nothing to undo / redo
var undoShown = -1, redoShown = -1;
function undoButtons(force) {
    var u = undoStack.length ? 1 : 0, r = redoStack.length ? 1 : 0;
    if (force || u !== undoShown) outlet(1, ["undoon", u]);
    if (force || r !== redoShown) outlet(1, ["redoon", r]);
    undoShown = u; redoShown = r;
}

// applies a record and returns the record that reverses it (or null if it can't be applied)
function applyChange(e) {
    var inv, j, q;
    if (e.obj) {                                                     // one message: put the other bytes in
        j = cache.indexOf(e.obj);
        if (j < 0) return null;
        inv = { obj: e.obj, before: e.obj.slice(0), edited: edited, what: e.what };
        var sameLen = e.obj.length === e.before.length;
        e.obj.length = 0;
        for (q = 0; q < e.before.length; q++) e.obj.push(e.before[q]);
        edited = e.edited; lastMsg = e.obj; lastIn = "";
        if (rowInfo.length) { if (sameLen) { hl = null; redrawMsg(j); } else data(); }
    } else {                                                         // Clear or Load: swap the cache, keep what was received since
        inv = { before: cache.slice(0, e.kept), kept: e.before.length, edited: edited, what: e.what };
        cache = e.before.concat(cache.slice(e.kept));
        edited = e.edited; lastMsg = cache.length ? cache[cache.length - 1] : null; lastIn = "";
        if (rowInfo.length) data();
    }
    refresh();
    return inv;
}
function undo() { stepChange(undoStack, redoStack, "Undone", "undo"); }
function redo() { stepChange(redoStack, undoStack, "Redone", "redo"); }
function stepChange(from, to, done, word) {
    if (sending) { status("Busy sending"); return; }
    var e = from.pop();
    if (!e) { status("Nothing to " + word); return; }
    var inv = applyChange(e);
    if (!inv) { undoButtons(); status("Can't " + word + " " + e.what + " - that message is no longer in the cache"); return; }
    to.push(inv); undoButtons();
    status(done + ": " + e.what + (from.length ? "" : " - nothing more to " + word));
}

function clear() {
    if (cache.length) pushUndo({ before: cache.slice(0), kept: 0, edited: edited, what: "Clear" });
    cache = []; lastMsg = null; lastIn = ""; edited = false; emptyOk = true;
    refresh();
    status("Cleared");
}

// in: autosave 0/1, restore <stored list> (from the pattr when the Live set opens)
function anything() { status("Unknown message: " + messagename); }

function notifydeleted() { tick.cancel(); sendTask.cancel(); }
