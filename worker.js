// Web Worker: speech recognition (Whisper) + English->Arabic translation, all in the browser.
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1";
import { windowEnd, speechSegments, snapCue } from "./align.js";

env.allowLocalModels = false;

const SR = 16000;
const post = (m) => self.postMessage(m);

let asr = null;
let asrKey = "";
let mt = null;

function progressCb(label) {
  return (p) => {
    if (p.status === "progress") {
      post({ type: "download", label, pct: p.progress ?? 0 });
    } else if (p.status === "ready") {
      post({ type: "download", label, pct: 100 });
    }
  };
}

async function loadAsr(model, device) {
  const key = model + "|" + device;
  if (asr && asrKey === key) return asr;

  const attempts = [];
  if (device === "webgpu") {
    attempts.push({
      device: "webgpu",
      dtype: { encoder_model: "fp32", decoder_model_merged: "q4" },
    });
  }
  attempts.push({ dtype: { encoder_model: "q8", decoder_model_merged: "q8" } });
  attempts.push({ dtype: "fp32" });

  let lastErr;
  for (const opts of attempts) {
    try {
      asr = await pipeline("automatic-speech-recognition", model, {
        ...opts,
        progress_callback: progressCb("موديل التعرف على الكلام"),
      });
      asrKey = key;
      post({ type: "device", device: opts.device === "webgpu" ? "webgpu" : "wasm" });
      return asr;
    } catch (e) {
      lastErr = e;
      console.warn("ASR load failed with", opts, e);
    }
  }
  throw lastErr;
}

async function loadMt() {
  if (mt) return mt;
  mt = await pipeline("translation", "Xenova/opus-mt-en-ar", {
    progress_callback: progressCb("موديل الترجمة"),
  });
  return mt;
}

async function toArabic(text) {
  const r = await mt(text, { max_new_tokens: 256 });
  return (r[0]?.translation_text || "").trim();
}

function rms(a) {
  let s = 0;
  let n = 0;
  for (let i = 0; i < a.length; i += 16) {
    s += a[i] * a[i];
    n++;
  }
  return Math.sqrt(s / Math.max(n, 1));
}

const JUNK = /^\s*[\[(].*[\])]\s*$/; // [BLANK_AUDIO], (music) ...

// target: "ar" (Arabic) | "en" (English) | "orig" (same language as the speech)
function whisperOpts(lang, target) {
  const o = { return_timestamps: true, chunk_length_s: 30 };
  if (target === "orig") {
    o.task = "transcribe";
    if (lang !== "auto") o.language = lang;
    return o;
  }
  if (target === "ar" && lang === "arabic") {
    o.task = "transcribe";
    o.language = "arabic";
    return o;
  }
  if (lang === "english") {
    o.task = "transcribe";
    o.language = "english";
    return o;
  }
  // Whisper translates any language -> English
  o.task = "translate";
  if (lang !== "auto") o.language = lang;
  return o;
}

async function runVideo({ audio, lang, model, device, target, offset = 0 }) {
  const total = audio.length;
  const needMt = target === "ar" && lang !== "arabic";

  post({ type: "status", text: "بحمّل موديل الكلام (أول مرة بياخد وقت)..." });
  const recognizer = await loadAsr(model, device);

  if (needMt) {
    post({ type: "status", text: "بحمّل موديل الترجمة..." });
    await loadMt();
  }

  post({ type: "status", text: "بحلل الصوت..." });
  const opts = whisperOpts(lang, target);

  let prevEnd = 0;
  let off = 0;
  while (off < total) {
    const end = windowEnd(audio, SR, off);
    const slice = audio.subarray(off, end);
    const dur = slice.length / SR;

    if (rms(slice) > 0.003) {
      const out = await recognizer(slice, opts);
      const chunks =
        out.chunks && out.chunks.length
          ? out.chunks
          : [{ text: out.text, timestamp: [0, dur] }];
      const segs = speechSegments(slice, SR);
      const base = offset + off / SR;

      for (const c of chunks) {
        const text = (c.text || "").trim();
        if (!text || JUNK.test(text)) continue;

        let result = text;
        if (needMt) {
          result = await toArabic(text);
          if (!result) continue;
        }

        let s = c.timestamp?.[0] ?? 0;
        let e = c.timestamp?.[1] ?? s + 3;
        if (e <= s) e = s + 2;
        s = Math.min(s, dur);
        [s, e] = snapCue(s, Math.min(e, dur), segs, dur, prevEnd);
        prevEnd = e;
        post({ type: "cue", start: base + s, end: base + e, text: result });
      }
    }

    off = end;
    post({ type: "progress", pct: Math.min(100, (off / total) * 100) });
  }

  post({ type: "done" });
}

async function runSrt({ items }) {
  post({ type: "status", text: "بحمّل موديل الترجمة (أول مرة بياخد وقت)..." });
  await loadMt();
  post({ type: "status", text: "بترجم الملف..." });

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let ar = "";
    try {
      ar = await toArabic(it.text);
    } catch (e) {
      console.warn("translate failed for line", i, e);
    }
    post({ type: "cue", start: it.start, end: it.end, text: ar || it.text });
    post({ type: "progress", pct: ((i + 1) / items.length) * 100 });
  }

  post({ type: "done" });
}

self.onmessage = async (ev) => {
  try {
    if (ev.data.type === "run") await runVideo(ev.data);
    else if (ev.data.type === "srt") await runSrt(ev.data);
  } catch (err) {
    console.error(err);
    post({ type: "error", message: String(err?.message || err) });
  }
};
