// sysex_engine.js  -  v2.0.0 for SysEx_Record_Send.amxd v2.0.0
// Version 1 = the CF SysEx recorder this device grew from.
// Keep this file in the same folder as the .amxd (or freeze the device in Max).
//
// The device always listens. Every SysEx message that arrives is added to the cache,
// which is kept while the device is loaded, until you press Clear (or Load a file).
//
// In:  init, rx <byte> (midiin), sx <byte> (sysexin), source 0/1, sendreq, mpause <ms>,
//      test, hex <bytes...>, savereq, save <path>, load <path>, clear, data, edit <col row value>, editmode 0/1
// Out: 0 -> [route status text dialog info last]   (UI)
//      1 -> [route open] -> [p hexview] (jit.cellblock grid window)
//      2 -> [midiout]

autowatch = 0;
inlets = 1;
outlets = 3;

var VERSION = "v2.0.0";

var cache = [];                  // captured / loaded messages (arrays of bytes)
var useMidiin = false;           // IN button: off = sysexin, on = midiin
var cur = null;                  // SysEx being assembled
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

// fixed text fields for models whose layout we know: [{s: first byte, n: length}], the first one is the name
function knownText(m) {
    if (m.length === 270 && m[1] === 0x00 && m[2] === 0x20 && m[3] === 0x29 && m[4] === 0x01 && m[5] === 0x42)
        return [{ s: 0xA4, n: 16 }, { s: 0xCD, n: 16 }];        // Xio sound: name, and "K-STATION PROG"
    return null;
}

function findName(m) {
    var kt = knownText(m);
    if (kt) {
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
function source(v) {
    useMidiin = !!v; cur = null;
    status("Listening on " + (useMidiin ? "midiin" : "sysexin") + " - if nothing arrives try the other one");
}
function mpause(v) { msgPause = Math.max(0, Math.round(v)); }

// ------------------------------------------------------------------ incoming
function sx(b) { feed(b & 255); }

function rx(b) {
    b = b & 255;
    if (b >= 248) { if (!sending) outlet(2, b); return; }          // clock etc: pass, never stored
    if (b === 240) { miInSx = true; if (useMidiin) feed(b); return; }
    if (miInSx) {
        if (b < 128 || b === 247) {
            if (useMidiin) feed(b);
            if (b === 247) miInSx = false;
            return;                                                    // SysEx is never echoed back
        }
        miInSx = false;
        if (useMidiin) feed(b);
    }
    if (!sending) outlet(2, b);                                        // notes, CCs pass through
}

function feed(b) {
    if (b === 240) { cur = [240]; return; }
    if (cur === null) return;
    if (b < 128) { cur.push(b); return; }
    if (b === 247) { cur.push(247); gotMsg(cur); cur = null; return; }
    cur = null;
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
    var s = arrayfromargs(arguments).join(" ").replace(/[^0-9a-fA-F\s]/g, " ");
    var toks = s.split(/\s+/), bytes = [], shown = [], i, j, v;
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

var editMode = true;                            // the Data window is always editable (double-click a cell)                           // Edit switch on the device: off = Data window read-only

function editmode(v) {
    editMode = !!v;
    status(editMode ? "Edit ON: type  name New Name  or  00A5 52  in the box" : "Edit OFF: the box sends requests to the synth");
}

var rowInfo = [];                               // grid row -> {m: message index, k: first byte, head: true for header rows}

function msgInfo(m) {                           // what to colour and label in one message
    var mask = textMask(m), fl = fields(m), known = [], labels = {}, x, y, row;
    for (x = 0; x < fl.length; x++) {
        for (y = fl[x].i; y < fl[x].i + fl[x].n; y++) known[y] = true;
        row = Math.floor(fl[x].i / 16);
        labels[row] = (labels[row] ? labels[row] + "  " : "") + fl[x].label;
    }
    return { mask: mask, known: known, labels: labels };
}

function renderHead(i, r) {
    var m = cache[i], nm = findName(m);
    outlet(1, ["set", 0, r, "#" + (i + 1)]);
    outlet(1, ["set", 1, r, String(m.length)]);
    outlet(1, ["set", 2, r, "bytes"]);
    outlet(1, ["set", 17, r, nm ? nm : "(no name)"]);
}

function renderRow(i, k, r, info) {
    var m = cache[i], j, txt = "", col;
    outlet(1, ["set", 0, r, ("000" + k.toString(16).toUpperCase()).slice(-4)]);
    for (j = k; j < k + 16; j++) {
        col = 1 + j - k;
        if (j >= m.length) { outlet(1, ["set", col, r, ""]); continue; }
        outlet(1, ["set", col, r, hx(m[j])]);
        if (info.known[j]) { outlet(1, ["cell", col, r, "frgb", 0, 140, 60]); txt += " "; }
        else if (info.mask[j]) { outlet(1, ["cell", col, r, "frgb", 0, 70, 230]); txt += String.fromCharCode(m[j]); }
        else { outlet(1, ["cell", col, r, "frgb", 0, 0, 0]); txt += " "; }
    }
    txt = txt.replace(/^\s+|\s+$/g, "");
    if (info.labels[k / 16]) txt = info.labels[k / 16] + (txt ? "  " + txt : "");
    outlet(1, ["set", 17, r, txt]);
}

function data() {
    // columns: 0 = offset, 1-16 = the 16 bytes (green = known header, blue = name), 17 = labels and text
    var rows = 0, i, k, r = 0, info;
    for (i = 0; i < cache.length; i++) rows += 1 + Math.ceil(cache[i].length / 16);
    outlet(1, "open");
    outlet(1, "cols", 18);
    outlet(1, "rows", Math.max(rows, 1));
    outlet(1, "colwidth", 30);
    outlet(1, "col", 0, "width", 44);
    outlet(1, "col", 17, "width", 300);
    outlet(1, "rowheight", 18);
    outlet(1, "selmode", 5);                    // 5 = inline edit: double-click a cell to type in it
    outlet(1, "clear", "all");
    rowInfo = [];
    if (cache.length === 0) outlet(1, ["set", 0, 0, "empty"]);
    for (i = 0; i < cache.length; i++) {
        rowInfo[r] = { m: i, head: true };
        renderHead(i, r++);
        info = msgInfo(cache[i]);
        for (k = 0; k < cache[i].length; k += 16, r++) { rowInfo[r] = { m: i, k: k }; renderRow(i, k, r, info); }
    }
    post("SysEx Data: " + cache.length + " msgs, " + rows + " rows sent to the grid\n");
}

function redrawMsg(i) {                         // redraw one message's rows in place (keeps the scroll position)
    var r, info = msgInfo(cache[i]);
    for (r = 0; r < rowInfo.length; r++) {
        if (!rowInfo[r] || rowInfo[r].m !== i) continue;
        if (rowInfo[r].head) renderHead(i, r); else renderRow(i, rowInfo[r].k, r, info);
    }
    lastMsg = cache[i]; refresh();
}

// ------------------------------------------------------------------ editing in the Data window
function nameSpan(m) {                          // where the name sits: {start, len} of its text field
    var mask = textMask(m), nm = findName(m), i = 1, j, run;
    while (i < m.length) {
        if (!mask[i]) { i++; continue; }
        for (j = i; j < m.length && mask[j]; j++);
        run = "";
        for (var q = i; q < j; q++) run += String.fromCharCode(m[q]);
        if (nm && run.indexOf(nm) >= 0) return { start: i, len: j - i };
        i = j;
    }
    return null;
}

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
    var ri = rowInfo[r];
    if (!ri) return;
    if (!editMode) {                                             // Edit off: undo anything typed into the grid
        var cur0 = ri.head ? (col === 17 ? findName(cache[ri.m]) : null) : (col >= 1 && col <= 16 ? hx(cache[ri.m][ri.k + col - 1]) : null);
        if (cur0 !== null && String(val) !== cur0 && parseInt(val, 16) !== cache[ri.m][ri.k + col - 1]) { redrawMsg(ri.m); status("Turn Edit on to change data"); }
        return;
    }
    var m = cache[ri.m];
    if (ri.head && col === 17) { rename(ri.m, val); return; }
    if (!ri.head && col === 17) { editText(ri.m, ri.k, val); return; }
    if (ri.head || col < 1 || col > 16) { redrawMsg(ri.m); return; }
    var pos = ri.k + col - 1;
    if (pos >= m.length) return;
    var s = String(val).replace(/^0x/i, "").replace(/\s/g, "");
    var v = parseInt(s, 16);
    if (s === "" || isNaN(v)) { redrawMsg(ri.m); return; }
    if (v === m[pos]) return;                                    // just a click, nothing changed
    if (pos === 0 || pos === m.length - 1) { status("F0 and F7 cannot be changed"); redrawMsg(ri.m); return; }
    if (v < 0 || v > 0x7F) { status("A data byte must be 00 to 7F"); redrawMsg(ri.m); return; }
    var old = m[pos];
    m[pos] = v;
    var ck = fixChecksum(m) ? " - Roland checksum updated" : "";
    redrawMsg(ri.m);
    status("Byte " + ("000" + pos.toString(16).toUpperCase()).slice(-4) + ": " + hx(old) + " -> " + hx(v) + " (not saved yet)" + ck);
}

// Edit box commands (Edit ON):  name <text>  |  [#n] <position> <value>
function editCommand(t) {
    t = String(t).replace(/^\s+|\s+$/g, "");
    if (cache.length === 0) { status("Nothing to edit - receive a dump or Load a file first"); return; }
    var mi = cache.length - 1, mm = t.match(/^#(\d+)\s+(.*)$/);
    if (mm) {
        mi = parseInt(mm[1], 10) - 1; t = mm[2];
        if (mi < 0 || mi >= cache.length) { status("There is no message #" + (mi + 1)); return; }
    }
    var nm = t.match(/^name\s+(.+)$/i);
    if (nm) { rename(mi, nm[1]); return; }
    var parts = t.split(/[\s:=,]+/);
    var ok = parts.length >= 2 && /^[0-9a-fA-F]{1,4}$/.test(parts[0]);
    for (var q = 1; ok && q < parts.length; q++) if (!/^[0-9a-fA-F]{1,2}$/.test(parts[q])) ok = false;
    if (!ok) { status("Type  F0 ... F7  (request),  name New Name  or  00A5 52  (one or more bytes)"); return; }
    var pos = parseInt(parts[0], 16), vals = [], m = cache[mi];
    for (q = 1; q < parts.length; q++) vals.push(parseInt(parts[q], 16));
    if (pos === 0 || pos + vals.length > m.length - 1) {
        status(pos === 0 ? "F0 cannot be changed" : "Past the end - the last byte you can change is " + ("000" + (m.length - 2).toString(16).toUpperCase()).slice(-4));
        return;
    }
    for (q = 0; q < vals.length; q++) if (vals[q] > 0x7F) { status("A data byte must be 00 to 7F (" + hx(vals[q]) + " is not)"); return; }
    var olds = [], news = [];
    for (q = 0; q < vals.length; q++) { olds.push(hx(m[pos + q])); m[pos + q] = vals[q]; news.push(hx(vals[q])); }
    var ck = fixChecksum(m) ? " - Roland checksum updated" : "";
    redrawMsg(mi);
    status((cache.length > 1 ? "#" + (mi + 1) + " " : "") + ("000" + pos.toString(16).toUpperCase()).slice(-4) + ": " + olds.join(" ") + " -> " + news.join(" ") + " (not saved yet)" + ck);
}

function editText(i, k, val) {                  // typed into the text column of a data row
    var m = cache[i], info = msgInfo(m), j, targets = [], row = "";
    for (j = k; j < k + 16 && j < m.length; j++) row += info.mask[j] ? String.fromCharCode(m[j]) : " ";
    var shown = row.replace(/^\s+|\s+$/g, ""), fi = row.search(/\S/);
    if (fi < 0) {
        var typed = String(val), lb = info.labels[k / 16];
        if (lb && typed.indexOf(lb) === 0) typed = typed.substr(lb.length);
        if (typed.replace(/\s/g, "") === "") return;                 // just a click on an empty cell
        status("This row has no name letters - change its bytes instead"); redrawMsg(i); return;
    }
    for (j = k + fi; j < k + 16 && j < m.length - 1 && info.mask[j]; j++) targets.push(j);
    var t = String(val), lab = info.labels[k / 16];
    if (lab && t.indexOf(lab) === 0) t = t.substr(lab.length);
    t = t.replace(/^\s+/, "").replace(/[^\x20-\x7E]/g, "").replace(/@/g, "");
    if (t.replace(/\s+$/, "") === shown) return;                    // nothing changed
    var cut = t.length > targets.length;
    for (j = 0; j < targets.length; j++) m[targets[j]] = j < t.length ? t.charCodeAt(j) : 0x20;
    var ck = fixChecksum(m) ? " - Roland checksum updated" : "";
    redrawMsg(i);
    status("Text " + ("000" + targets[0].toString(16).toUpperCase()).slice(-4) + ": '" + shown + "' -> '" + t.substr(0, targets.length).replace(/\s+$/, "") + "'" +
           (cut ? " (cut to " + targets.length + " letters)" : "") + " (not saved yet)" + ck);
}

function rename(i, text) {
    var m = cache[i], sp = nameSpan(m), j, c;
    if (!sp) { status("No name found in this message to change"); redrawMsg(i); return; }
    text = String(text).replace(/[^\x20-\x7E]/g, "").replace(/@/g, "");
    if (text.replace(/\s+$/, "") === findName(m)) { status("The name is already '" + findName(m) + "'"); return; }
    if (text.replace(/\s/g, "") === "") { redrawMsg(i); return; }
    if (text.length > sp.len) text = text.substr(0, sp.len);
    for (j = 0; j < sp.len; j++) { c = j < text.length ? text.charCodeAt(j) : 0x20; m[sp.start + j] = c; }
    var ck = fixChecksum(m) ? " - Roland checksum updated" : "";
    redrawMsg(i);
    status("Renamed to '" + text + "' (" + sp.len + " characters max, not saved yet)" + ck);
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
        arr = arr.concat(part);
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
