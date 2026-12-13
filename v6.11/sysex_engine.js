// sysex_engine.js  -  v6.11 for SysEx_Record_Send.amxd v6
// Keep this file in the same folder as the .amxd (or freeze the device in Max).
//
// The device always listens. Every SysEx message that arrives is added to the cache,
// which is kept while the device is loaded, until you press Clear (or Load a file).
//
// In:  init, rx <byte> (midiin), sx <byte> (sysexin), sendreq, mpause <ms>,
//      test, hex <bytes...>, savereq, save <path>, load <path>, clear, data
// Out: 0 -> [route status text dialog info last]   (UI)
//      1 -> [route open] -> [p hexview] (jit.cellblock grid window)
//      2 -> [midiout]

autowatch = 0;
inlets = 1;
outlets = 3;

var VERSION = "v6.11";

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

var sending = false, plan = [], pi = 0, sendInfo = "";
var msgPause = 100;
var waitingId = false, waitStart = 0;

var tick = new Task(onTick, this);
tick.interval = 200;
tick.repeat();
var sendTask = new Task(sendStep, this);

// ------------------------------------------------------------------ helpers
function ui(kind, text) { outlet(0, [kind].concat(String(text).split(" "))); }
function status(s) { ui("status", s); post("SysEx: " + s + "\n"); }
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
var NOVATION_MODEL = { 0x41: "K-Station", 0x42: "Xio" };
var ROLAND_CMD = { 0x11: "RQ1 Request", 0x12: "DT1 Data", 0x40: "WSD", 0x41: "RQD", 0x42: "DAT" };

function findName(m) {                          // longest run of readable text = probably the patch name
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
        add("Model" + (b2 === 0x16 ? " D-110/MT-32 Family" : ""), hx(b2));
        if (ROLAND_CMD[b3]) add(ROLAND_CMD[b3], hx(b3));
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
        add(3, 1, m[3] === 0x16 ? "D-110/MT-32 Family" : "Model");
        if (ROLAND_CMD[m[4]]) add(4, 1, ROLAND_CMD[m[4]]);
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
    ui("info", cache.length ? "Cache: " + cache.length + (cache.length === 1 ? " msg / " : " msgs / ") + bytesOf(cache) + " bytes" : "Cache: empty");
    ui("last", lastMsg ? identify(lastMsg) : "-");
}

// ------------------------------------------------------------------ startup / settings
function init() {
    refresh();
    status("SysEx " + VERSION + " ready - listening. Start a dump on the synth.");
}
function mpause(v) { msgPause = Math.max(0, Math.round(v)); }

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

function feed(cur, b, src) {                   // returns the message still being assembled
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

function gotMsg(m) {
    if (waitingId && m.length >= 6 && m[1] === 0x7E && m[3] === 0x06 && m[4] === 0x02) {
        waitingId = false;
        lastMsg = m; dirty = true;
        status("TEST OK - the synth answered (see the line below; not added to the cache)");
        return;
    }
    if (sending) return;                       // ignore echoes while restoring
    cache.push(m);
    lastMsg = m; dirty = true;
}

function onTick() {
    if (dirty) {
        dirty = false;
        refresh();
        if (!waitingId && lastMsg && cache.length && lastMsg === cache[cache.length - 1])
            status("Receiving... Save when done, Clear to start over");
    }
    if (waitingId && now() - waitStart > 2000) {
        waitingId = false;
        status("TEST: no reply in 2 s - check MIDI From / To and that the track is armed");
    }
}

// ------------------------------------------------------------------ send
function sendreq() {
    if (sending) { stopSend("Sending stopped"); return; }
    if (cache.length === 0) { status("Nothing to send - receive a dump or Load a file first"); return; }
    startSend(cache.slice(0), "Sent " + cache.length + " msgs / " + bytesOf(cache) + " bytes");
}

function startSend(msgs, doneText) {
    plan = msgs; pi = 0; sending = true; sendInfo = doneText;
    if (msgs.length > 1) status("Sending " + msgs.length + " msgs... press Send to stop");
    sendStep();
}

function sendStep() {
    if (!sending) return;
    var m = plan[pi], i;
    for (i = 0; i < m.length; i++) outlet(2, m[i]);
    pi++;
    if (pi >= plan.length) { sending = false; status(sendInfo); return; }
    if (pi % 4 === 0) status("Sending " + pi + " / " + plan.length);
    sendTask.schedule(msgPause);
}

function stopSend(msg) { sending = false; sendTask.cancel(); if (msg) status(msg); }

// ------------------------------------------------------------------ test + hex request
function test() {
    if (sending) { status("Busy sending"); return; }
    waitingId = true; waitStart = now();
    status("TEST: Identity Request sent - waiting for a reply...");
    startSend([[0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7]], "TEST: Identity Request sent - waiting for a reply...");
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
    if (bytes.length === 0) { status("No valid hex bytes"); return; }
    outlet(0, ["text"].concat(shown));
    if (bytes[0] !== 240 || bytes[bytes.length - 1] !== 247) { status("A request must start with F0 and end with F7"); return; }
    if (sending) { status("Busy sending"); return; }
    startSend([bytes], "Request sent (" + bytes.length + " bytes) - the reply will be added to the cache");
}

// ------------------------------------------------------------------ Data window (grid)
// column 0 = offset (hex), columns 1..16 = bytes; a header row before each message
// marks bytes that belong to real words (runs of readable text with letters); "@" (40h) is filler
function textMask(m) {
    var mask = [], i, j, start = -1, run;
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

var colored = [];                               // cells painted blue last time (reset before redraw)

function data() {
    // columns: 0 = offset, 1-16 = the 16 bytes (name bytes in blue), 17 = text (only real words)
    var rows = 0, i, k, j, r = 0, txt, mask, nm;
    for (i = 0; i < cache.length; i++) rows += 1 + Math.ceil(cache[i].length / 16);
    outlet(1, "open");
    outlet(1, "cols", 18);
    outlet(1, "rows", Math.max(rows, 1));
    outlet(1, "colwidth", 30);
    outlet(1, "col", 0, "width", 44);
    outlet(1, "col", 17, "width", 300);
    outlet(1, "rowheight", 18);
    outlet(1, "clear", "all");
    for (i = 0; i < colored.length; i++) outlet(1, ["cell", colored[i][0], colored[i][1], "frgb", 0, 0, 0]);
    colored = [];
    if (cache.length === 0) outlet(1, ["set", 0, 0, "empty"]);
    for (i = 0; i < cache.length; i++) {
        outlet(1, ["set", 0, r, "#" + (i + 1)]);
        outlet(1, ["set", 1, r, String(cache[i].length)]);
        outlet(1, ["set", 2, r, "bytes"]);
        nm = findName(cache[i]);
        outlet(1, ["set", 17, r, nm ? nm : "(no name)"]);
        r++;
        mask = textMask(cache[i]);
        var fl = fields(cache[i]), known = [], labels = {}, x, y;
        for (x = 0; x < fl.length; x++) {
            for (y = fl[x].i; y < fl[x].i + fl[x].n; y++) known[y] = true;
            var row = Math.floor(fl[x].i / 16);
            labels[row] = (labels[row] ? labels[row] + "  " : "") + fl[x].label;
        }
        for (k = 0; k < cache[i].length; k += 16, r++) {
            outlet(1, ["set", 0, r, ("000" + k.toString(16).toUpperCase()).slice(-4)]);
            txt = "";
            for (j = k; j < k + 16 && j < cache[i].length; j++) {
                outlet(1, ["set", 1 + j - k, r, hx(cache[i][j])]);
                if (known[j]) {
                    outlet(1, ["cell", 1 + j - k, r, "frgb", 0, 140, 60]);
                    colored.push([1 + j - k, r]);
                    txt += " ";
                } else if (mask[j]) {
                    outlet(1, ["cell", 1 + j - k, r, "frgb", 0, 70, 230]);
                    colored.push([1 + j - k, r]);
                    txt += String.fromCharCode(cache[i][j]);
                } else txt += " ";
            }
            txt = txt.replace(/^\s+|\s+$/g, "");
            if (labels[k / 16]) txt = labels[k / 16] + (txt ? "  " + txt : "");
            if (txt !== "") outlet(1, ["set", 17, r, txt]);
        }
    }
    post("SysEx Data: " + cache.length + " msgs, " + rows + " rows sent to the grid\n");
}

// ------------------------------------------------------------------ files
function savereq() {
    if (cache.length === 0) { status("Nothing to save - the cache is empty"); return; }
    outlet(0, "dialog");
}

function save() {
    var p = norm(arrayfromargs(arguments).join(" "));
    if (p === "") return;
    p = p.replace(/\.(txt|syx|mid)$/i, "") + ".syx";           // always a .syx file
    var flat = [], i, j;
    for (i = 0; i < cache.length; i++) for (j = 0; j < cache[i].length; j++) flat.push(cache[i][j]);
    var f = new File(p, "write");
    if (!f.isopen) f = new File(p, "readwrite");
    if (!f.isopen) f = new File(p, "write", "TEXT");
    if (!f.isopen) { status("Save FAILED - cannot open " + p); return; }
    f.position = 0;
    for (i = 0; i < flat.length; i += 4096) f.writebytes(flat.slice(i, i + 4096));
    f.eof = flat.length;
    f.close();
    var chk = new File(p, "read"), size = chk.isopen ? chk.eof : -1;
    if (chk.isopen) chk.close();
    if (size === flat.length) status("Saved " + cache.length + " msgs / " + size + " bytes to " + p);
    else status("Save problem - wrote " + size + " of " + flat.length + " bytes to " + p);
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
    var msgs = splitMsgs(arr);
    if (msgs.length === 0) { status("No SysEx found in " + base(p)); return; }
    cache = msgs; lastMsg = msgs[msgs.length - 1];
    refresh();
    status("Loaded " + msgs.length + " msgs from " + base(p) + " - press Send to restore");
}

function clear() {
    cache = []; lastMsg = null;
    refresh();
    status("Cache cleared - listening");
}

function anything() { status("Engine got unknown message: " + messagename); }

function notifydeleted() { tick.cancel(); sendTask.cancel(); }
