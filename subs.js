// Pure helpers: subtitle time formatting, export, parsing and light clean-up (SRT / VTT).

function pad(n, l = 2) {
  return String(n).padStart(l, "0");
}

export function fmtTime(sec, comma) {
  const ms = Math.round(Math.max(0, sec) * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}${comma ? "," : "."}${pad(ms % 1000, 3)}`;
}

export function toSrt(list) {
  return list
    .map((c, i) => `${i + 1}\n${fmtTime(c.start, true)} --> ${fmtTime(c.end, true)}\n${c.text}\n`)
    .join("\n");
}

export function toVtt(list) {
  return (
    "WEBVTT\n\n" +
    list
      .map((c) => `${fmtTime(c.start, false)} --> ${fmtTime(c.end, false)}\n${c.text}\n`)
      .join("\n")
  );
}

const TIME = "(?:(\\d+):)?(\\d{1,2}):(\\d{2})[.,](\\d{1,3})";
const TIME_LINE = new RegExp(TIME + "\\s*-->\\s*" + TIME);

function toSec(h, m, s, ms) {
  return (+h || 0) * 3600 + +m * 60 + +s + +String(ms).padEnd(3, "0") / 1000;
}

export function parseSubs(raw) {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r/g, "");
  const out = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n");
    const idx = lines.findIndex((l) => l.includes("-->"));
    if (idx < 0) continue;
    const m = lines[idx].match(TIME_LINE);
    if (!m) continue;
    const body = lines
      .slice(idx + 1)
      .join(" ")
      .replace(/<[^>]+>/g, "")
      .replace(/\{\\[^}]*\}/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!body) continue;
    out.push({
      start: toSec(m[1], m[2], m[3], m[4]),
      end: toSec(m[5], m[6], m[7], m[8]),
      text: body,
    });
  }
  return out;
}

// Breaks a long line into two balanced lines (subtitles read better that way).
export function wrapText(text, max = 42) {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const words = t.split(" ");
  if (words.length < 2) return t;
  let best = 0;
  let bestDiff = Infinity;
  let acc = 0;
  for (let i = 0; i < words.length - 1; i++) {
    acc += words[i].length + (i ? 1 : 0);
    const diff = Math.abs(t.length / 2 - acc);
    if (diff < bestDiff) { bestDiff = diff; best = i; }
  }
  return words.slice(0, best + 1).join(" ") + "\n" + words.slice(best + 1).join(" ");
}

// Sorts, drops empty lines, fixes overlaps and wraps long lines. Used right before export.
export function normalizeCues(list, { wrap = true } = {}) {
  const c = list
    .filter((x) => x && x.text && x.text.trim())
    .map((x) => ({ start: x.start, end: x.end, text: x.text.trim() }))
    .sort((a, b) => a.start - b.start);
  for (let i = 0; i < c.length; i++) {
    if (!(c[i].end > c[i].start)) c[i].end = c[i].start + 1.5;
    const next = c[i + 1];
    if (next && c[i].end > next.start) c[i].end = Math.max(c[i].start + 0.3, next.start - 0.02);
    if (wrap) c[i].text = wrapText(c[i].text);
  }
  return c;
}
