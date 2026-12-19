// Web Worker: speech recognition (Whisper) + English->Arabic translation, all in the browser.
import { pipeline, env, Tensor } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1";
import { windowEnd, speechSegments, snapCue } from "./align.js";
import { detectLanguage, isLooping, dedupeChunks, REPEAT_FIX } from "./asr-util.js";

env.allowLocalModels = false;
try {
  // multi-thread wasm needs cross-origin isolation (the service worker provides it); otherwise this stays 1
  env.backends.onnx.wasm.numThreads = (() => { const c = self.navigator?.hardwareConcurrency || 2; return Math.max(1, Math.min(4, c >= 4 ? c - 1 : c)); })();
} catch (_) { /* ignore */ }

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
  let r;
  try {
    r = await mt(text, { max_new_tokens: 256, no_repeat_ngram_size: 3 });
  } catch (e) {
    console.warn("translate with options failed, retrying plain", e);
    r = await mt(text, { max_new_tokens: 256 });
  }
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

const isLang = (l, code, name) => l === code || l === name;

// target: "ar" (Arabic) | "en" (English) | "orig" (same language as the speech)
// lang: "english" | "arabic" | ... | ISO code ("en", "fr") from detection
function whisperOpts(lang, target) {
  const o = { return_timestamps: true, chunk_length_s: 30 };
  if (target === "orig") {
    o.task = "transcribe";
    o.language = lang;
    return o;
  }
  if (target === "ar" && isLang(lang, "ar", "arabic")) {
    o.task = "transcribe";
    o.language = "arabic";
    return o;
  }
  if (isLang(lang, "en", "english")) {
    o.task = "transcribe";
    o.language = "english";
    return o;
  }
  // Whisper translates any language -> English
  o.task = "translate";
  o.language = lang;
  return o;
}

const langVotes = new Map(); // jobKey -> { lang, n, done }

// Resolve the speech language for this window ("auto" -> detect, cached per job).
async function resolveLang(recognizer, lang, key, slice) {
  if (lang !== "auto") return lang;
  let v = langVotes.get(key);
  if (v?.done) return v.lang;
  try {
    const top = await detectLanguage(recognizer, Tensor, slice);
    const best = top[0];
    v = v || { lang: best.lang, n: 0, p: 0, done: false };
    v.n++;
    if (best.p >= v.p) { v.lang = best.lang; v.p = best.p; }
    if (best.p >= 0.5 || v.n >= 3) v.done = true;
    langVotes.set(key, v);
    post({ type: "lang", lang: v.lang, p: v.p });
    return v.lang;
  } catch (e) {
    console.warn("language detection failed", e);
    return v?.lang || "en";
  }
}

// Run Whisper on one window. If it gets stuck repeating itself, retry with a repetition penalty,
// and as a last resort collapse the repeats.
async function transcribeWindow(recognizer, slice, opts) {
  const run = async (o) => {
    const out = await recognizer(slice, o);
    return out.chunks && out.chunks.length ? out.chunks : [{ text: out.text, timestamp: [0, slice.length / SR] }];
  };
  let chunks = await run(opts);
  if (isLooping(chunks)) {
    console.warn("repetition loop detected, retrying with penalty");
    chunks = await run({ ...opts, ...REPEAT_FIX });
    if (isLooping(chunks)) chunks = dedupeChunks(chunks);
  }
  return chunks;
}

async function runVideo({ audio, lang, model, device, target, offset = 0, key = "job" }) {
  const total = audio.length;
  let mtReady = false;

  post({ type: "status", text: "بحمّل موديل الكلام (أول مرة بياخد وقت)..." });
  const recognizer = await loadAsr(model, device);

  post({ type: "status", text: "بحلل الصوت..." });

  let off = 0;
  while (off < total) {
    const end = windowEnd(audio, SR, off);
    const slice = audio.subarray(off, end);
    const dur = slice.length / SR;
    let prevEnd = 0; // window-relative: cues of one window must not overlap

    if (rms(slice) > 0.003) {
      const L = await resolveLang(recognizer, lang, key, slice);
      const opts = whisperOpts(L, target);
      const needMt = target === "ar" && !isLang(L, "ar", "arabic");
      if (needMt && !mtReady) {
        post({ type: "status", text: "بحمّل موديل الترجمة..." });
        await loadMt();
        mtReady = true;
        post({ type: "status", text: "بحلل الصوت..." });
      }

      const chunks = await transcribeWindow(recognizer, slice, opts);
      const segs = speechSegments(slice, SR);
      const base = offset + off / SR;

      for (const c of chunks) {
        let text = (c.text || "").trim();
        if (!text || JUNK.test(text)) continue;
        const sung = /[\u266A\u266B]/.test(text); // ♪ lyrics
        text = text.replace(/[\u266A\u266B]/g, "").replace(/\s+/g, " ").trim();
        if (!text) continue;

        let result = text;
        if (needMt) {
          // never drop a line: if translation fails or comes back empty, keep the original text
          try { result = (await toArabic(text)) || text; }
          catch (e) { console.warn("translate failed", e); result = text; }
        }
        if (sung) result = `♪ ${result} ♪`;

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
