import { toSrt, toVtt, parseSubs } from "./subs.js";

const $ = (id) => document.getElementById(id);
const video = $("video");
const statusEl = $("status");
const bar = $("bar");
const barFill = $("barFill");
const exportsEl = $("exports");
const startBtn = $("start");
const startSrtBtn = $("startSrt");
const startAudioBtn = $("startAudio");
const SR = 16000;

// The audio panel reuses the same option lists as the video panel.
$("aLang").innerHTML = $("lang").innerHTML;
$("aTarget").innerHTML = $("target").innerHTML;
$("aModel").innerHTML = $("model").innerHTML;

const hasWebGPU = "gpu" in navigator;
$("device").textContent = hasWebGPU
  ? "المتصفح بيدعم WebGPU: معالجة الصوت هتبقى أسرع."
  : "المتصفح مش بيدعم WebGPU: معالجة الصوت هتبقى أبطأ (على المعالج).";

let videoFile = null;
let srtFile = null;
let audioFiles = [];
let objectUrl = null;
let track = null;
let lastSuffix = "ar";
let lastBase = "subtitles";
const cues = []; // { start, end, text }

function setStatus(t) { statusEl.textContent = t; }
function setProgress(p) { bar.hidden = false; barFill.style.width = p.toFixed(1) + "%"; }
function finish() {
  setStatus(`خلصت. عدد الأسطر: ${cues.length}`);
  setProgress(100);
  exportsEl.hidden = cues.length === 0;
}

// ---------- mode switch ----------
const PANELS = { video: "videoPanel", srt: "srtPanel", audio: "audioPanel" };
const HINTS = {
  video: "اختار فيديو الأول.",
  srt: "اختار ملف الترجمة الأول.",
  audio: "اختار ملف صوت (أو أكتر من ملف) الأول.",
};
$("mode").addEventListener("change", () => {
  const m = $("mode").value;
  for (const [k, id] of Object.entries(PANELS)) $(id).hidden = k !== m;
  exportsEl.hidden = true;
  bar.hidden = true;
  setStatus(HINTS[m]);
});

// ---------- file pickers ----------
function setVideo(f) {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(f);
  video.src = objectUrl;
}

$("file").addEventListener("change", (e) => {
  videoFile = e.target.files[0] || null;
  if (!videoFile) return;
  setVideo(videoFile);
  $("fileLabel").textContent = videoFile.name;
  startBtn.disabled = false;
  exportsEl.hidden = true;
  bar.hidden = true;
  setStatus("جاهز. دوس ابدأ.");
});

$("previewFile").addEventListener("change", (e) => {
  const f = e.target.files[0];
  if (!f) return;
  setVideo(f);
  $("previewLabel").textContent = f.name;
});

$("srtFile").addEventListener("change", (e) => {
  srtFile = e.target.files[0] || null;
  if (!srtFile) return;
  $("srtLabel").textContent = srtFile.name;
  startSrtBtn.disabled = false;
  exportsEl.hidden = true;
  bar.hidden = true;
  setStatus("جاهز. دوس ترجم الملف.");
});

$("audioFiles").addEventListener("change", (e) => {
  audioFiles = [...e.target.files].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true })
  );
  const list = $("audioList");
  list.innerHTML = "";
  for (const f of audioFiles) {
    const li = document.createElement("li");
    li.textContent = `${f.name} (${(f.size / 1048576).toFixed(1)} MB)`;
    list.appendChild(li);
  }
  $("audioLabel").textContent = audioFiles.length
    ? `${audioFiles.length} ملف مختار`
    : "اختار ملف صوت (أو أكتر من ملف)";
  startAudioBtn.disabled = audioFiles.length === 0;
  exportsEl.hidden = true;
  bar.hidden = true;
  if (audioFiles.length) setStatus("جاهز. دوس ابدأ ترجمة الصوت.");
});

// ---------- subtitle track ----------
function resetTrack() {
  cues.length = 0;
  if (track) {
    track.mode = "disabled";
    if (track.cues) [...track.cues].forEach((c) => track.removeCue(c));
  } else {
    track = video.addTextTrack("subtitles", "الترجمة", "ar");
  }
  track.mode = "showing";
}

function addCue(start, end, text) {
  cues.push({ start, end, text });
  const cue = new VTTCue(start, end, text);
  cue.align = "center";
  track.addCue(cue);
}

// ---------- audio decoding ----------
async function decodeAudio(f) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx({ sampleRate: SR });
  const buf = await ctx.decodeAudioData(await f.arrayBuffer());
  await ctx.close();

  const n = buf.length;
  const out = new Float32Array(n);
  const chs = buf.numberOfChannels;
  for (let c = 0; c < chs; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / chs;
  }
  return out;
}

// ---------- one persistent worker (models stay loaded between jobs) ----------
let worker = null;
let current = null; // { resolve, reject, onProgress }

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker("worker.js", { type: "module" });

  worker.onmessage = (ev) => {
    const m = ev.data;
    switch (m.type) {
      case "status": setStatus(m.text); break;
      case "download":
        setStatus(`تحميل ${m.label}: ${Math.round(m.pct)}%`);
        setProgress(m.pct);
        break;
      case "device":
        $("device").textContent = m.device === "webgpu"
          ? "بيشتغل بـ WebGPU (سريع)."
          : "بيشتغل على المعالج (WASM) وده أبطأ.";
        break;
      case "cue": addCue(m.start, m.end, m.text); break;
      case "progress": current?.onProgress?.(m.pct); break;
      case "done": {
        const c = current; current = null;
        c?.resolve();
        break;
      }
      case "error": {
        const c = current; current = null;
        c?.reject(new Error(m.message));
        break;
      }
    }
  };

  worker.onerror = (e) => {
    const c = current; current = null;
    worker = null; // next job starts a fresh worker
    c?.reject(new Error(e.message || "الـ Worker وقع (خطأ غير معروف)"));
  };
  return worker;
}

function runJob(message, transfer, onProgress) {
  return new Promise((resolve, reject) => {
    current = { resolve, reject, onProgress };
    ensureWorker().postMessage(message, transfer || []);
  });
}

// ---------- video -> subtitles ----------
startBtn.addEventListener("click", async () => {
  if (!videoFile) return;
  startBtn.disabled = true;
  exportsEl.hidden = true;
  setProgress(0);
  resetTrack();

  try {
    setStatus("بفك الصوت من الفيديو...");
    let audio;
    try {
      audio = await decodeAudio(videoFile);
    } catch (e) {
      console.error(e);
      throw new Error("ما قدرتش أقرا صوت الفيديو. جرّب ملف أصغر، أو طلّع الصوت MP3 واستخدم وضع ملف صوت.");
    }

    const target = $("target").value;
    lastSuffix = target;
    lastBase = videoFile.name.replace(/\.[^.]+$/, "");

    await runJob(
      {
        type: "run",
        audio,
        lang: $("lang").value,
        model: $("model").value,
        target,
        device: hasWebGPU ? "webgpu" : "wasm",
        offset: 0,
      },
      [audio.buffer],
      (p) => { setProgress(p); setStatus(`شغال... ${Math.round(p)}% (النتيجة بتظهر وانت بتتفرج)`); }
    );
    finish();
  } catch (e) {
    console.error(e);
    setStatus("حصل خطأ: " + e.message);
    exportsEl.hidden = cues.length === 0;
  } finally {
    startBtn.disabled = false;
  }
});

// ---------- audio files (one or many, merged with continuous timing) ----------
startAudioBtn.addEventListener("click", async () => {
  if (!audioFiles.length) return;
  startAudioBtn.disabled = true;
  exportsEl.hidden = true;
  setProgress(0);
  resetTrack();

  const target = $("aTarget").value;
  lastSuffix = target;
  lastBase = audioFiles[0].name
    .replace(/\.[^.]+$/, "")
    .replace(/[ _.-]*part[ _.-]*\d+$/i, "") || "subtitles";

  let offset = Math.max(0, parseFloat($("aOffset").value) || 0) * 60;
  const n = audioFiles.length;

  try {
    for (let i = 0; i < n; i++) {
      const f = audioFiles[i];
      setStatus(`ملف ${i + 1} من ${n}: بفك الصوت...`);

      let audio;
      try {
        audio = await decodeAudio(f);
      } catch (e) {
        console.error(e);
        throw new Error(`ما قدرتش أفك صوت الملف "${f.name}". جرّب صيغة تانية (MP3 أو WAV) أو ملف أصغر.`);
      }
      const dur = audio.length / SR; // read before the buffer is transferred

      await runJob(
        {
          type: "run",
          audio,
          lang: $("aLang").value,
          model: $("aModel").value,
          target,
          device: hasWebGPU ? "webgpu" : "wasm",
          offset,
        },
        [audio.buffer],
        (p) => {
          setProgress(((i + p / 100) / n) * 100);
          setStatus(`ملف ${i + 1} من ${n}: ${Math.round(p)}%`);
        }
      );
      offset += dur;
    }
    finish();
  } catch (e) {
    console.error(e);
    setStatus("حصل خطأ: " + e.message + (cues.length ? " (اللي اتترجم لحد دلوقتي ينفع تحمّله)" : ""));
    exportsEl.hidden = cues.length === 0;
  } finally {
    startAudioBtn.disabled = false;
  }
});

// ---------- SRT -> Arabic ----------
startSrtBtn.addEventListener("click", async () => {
  if (!srtFile) return;
  startSrtBtn.disabled = true;
  exportsEl.hidden = true;
  setProgress(0);
  resetTrack();

  try {
    const items = parseSubs(await srtFile.text());
    if (!items.length) throw new Error("ما لقيتش أسطر ترجمة في الملف. اتأكد إنه SRT أو VTT.");

    lastSuffix = "ar";
    lastBase = srtFile.name.replace(/\.[^.]+$/, "").replace(/\.(en|eng|english)$/i, "");

    await runJob({ type: "srt", items }, [], (p) => {
      setProgress(p);
      setStatus(`بترجم... ${Math.round(p)}%`);
    });
    finish();
  } catch (e) {
    console.error(e);
    setStatus("حصل خطأ: " + e.message);
    exportsEl.hidden = cues.length === 0;
  } finally {
    startSrtBtn.disabled = false;
  }
});

// ---------- export ----------
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type: type + ";charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
$("dlSrt").addEventListener("click", () =>
  download(`${lastBase}.${lastSuffix}.srt`, toSrt(cues), "application/x-subrip"));
$("dlVtt").addEventListener("click", () =>
  download(`${lastBase}.${lastSuffix}.vtt`, toVtt(cues), "text/vtt"));

// ---------- PWA ----------
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW failed", e));
}
let deferredInstall = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstall = e;
  $("install").hidden = false;
});
$("install").addEventListener("click", async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null;
  $("install").hidden = true;
});
window.addEventListener("appinstalled", () => ($("install").hidden = true));
