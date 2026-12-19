import { toSrt, toVtt, parseSubs, normalizeCues } from "./subs.js";
import * as store from "./store.js";
import { createConverter } from "./convert.js";

const $ = (id) => document.getElementById(id);
const SR = 16000;
const SEG_SEC = Number(new URLSearchParams(location.search).get("seg")) || 600; // ?seg=60 is for testing
const KBPS = 48;
const CONV_W = 0.08; // share of the overall progress bar given to video -> audio conversion
const CIRC = 326.73; // progress ring circumference (r = 52)
const MODELS = {
  fast: "onnx-community/whisper-tiny",
  balanced: "onnx-community/whisper-base",
  accurate: "onnx-community/whisper-small",
};
const Q_HINT = {
  fast: "أخف وأسرع، لكن ضعيف مع الموسيقى والأغاني والصوت المش واضح. للكلام الواضح بس.",
  balanced: "مناسب لأغلب الفيديوهات، وبيستحمل شوية موسيقى.",
  accurate: "الأدق (حتى مع الأغاني)، بس أبطأ وتحميله أكبر (حوالي 240MB أول مرة).",
};
const hasWebGPU = "gpu" in navigator;

// ---------------------------------------------------------------- settings
const DEFAULTS = { lang: "auto", quality: hasWebGPU ? "accurate" : "balanced", target: "ar", notify: true, wake: true };
function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem("mtj.settings") || "{}");
    // v2: the tiny model was the old default on phones and it hallucinates a lot, so move those users up one level.
    if (!saved.v) { if (saved.quality === "fast") saved.quality = "balanced"; saved.v = 2; }
    return { ...DEFAULTS, ...saved };
  }
  catch (_) { return { ...DEFAULTS }; }
}
const settings = loadSettings();
function saveSettings() { try { localStorage.setItem("mtj.settings", JSON.stringify(settings)); } catch (_) { /* ignore */ } }

// ---------------------------------------------------------------- state
const state = {
  tab: "video",
  videoFile: null,
  videoUrl: null,
  audioFiles: [],
  srtFile: null,
  running: false,
  cancel: false,
  job: null,
  stage: 0,
  cues: [],
  trackCues: [],
  track: null,
  s2: null, // { t0, f0 } for the ETA
  resultBase: "subtitles",
};

// ---------------------------------------------------------------- helpers
const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };
const jobId = (f) => `v${hash(`${f.name}|${f.size}|${f.lastModified}`)}`;
const baseName = (n) => n.replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|]+/g, "_").trim() || "subtitles";
const stripPart = (n) => n.replace(/[ _.-]*part[ _.-]*\d+$/i, "").trim();
const pad2 = (n) => String(n).padStart(2, "0");

function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}
const fmtSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
function fmtEta(sec) {
  if (!isFinite(sec) || sec < 0) return "";
  if (sec < 60) return "باقي أقل من دقيقة";
  const m = Math.round(sec / 60);
  if (m < 60) return `باقي حوالي ${m} دقيقة`;
  const h = Math.floor(m / 60);
  return `باقي حوالي ${h} ساعة${m % 60 ? " و" + (m % 60) + " دقيقة" : ""}`;
}

let toastTimer = null;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3600);
}

// داخل تطبيق الأندرويد (Capacitor) التحميل بـ <a download> مش بيشتغل، فبنحفظ الملف ونفتح قايمة المشاركة/الحفظ.
const native = () => !!(window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.Filesystem && window.Capacitor?.Plugins?.Share);
const blobToB64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(",")[1] || "");
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});
async function saveNative(name, blob) {
  const { Filesystem, Share } = window.Capacitor.Plugins;
  const data = await blobToB64(blob);
  await Filesystem.writeFile({ path: name, data, directory: "CACHE", recursive: true });
  const { uri } = await Filesystem.getUri({ path: name, directory: "CACHE" });
  await Share.share({ title: name, files: [uri], dialogTitle: "احفظ أو ابعت الملف" });
}
function dlBlob(name, blob) {
  if (native()) {
    saveNative(name, blob).catch((e) => {
      if (!/cancel/i.test(String(e?.message || e))) toast("مقدرتش أحفظ الملف: " + (e?.message || e));
    });
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
const dlText = (name, text, type) => dlBlob(name, new Blob([text], { type: type + ";charset=utf-8" }));

// ---------------------------------------------------------------- audio decoding
async function decodeAudio(blob) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx({ sampleRate: SR });
  const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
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

// ---------------------------------------------------------------- recognition worker (persistent)
let worker = null;
let current = null; // { resolve, reject, onCue, onProgress, onStatus, onDownload }

function setDeviceBadge(device) {
  const b = $("deviceBadge");
  b.hidden = false;
  b.textContent = device === "webgpu" ? "WebGPU: سريع" : "على المعالج: أبطأ";
}

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker("worker.js", { type: "module" });
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === "device") setDeviceBadge(m.device);
    const c = current;
    if (!c) return;
    switch (m.type) {
      case "status": c.onStatus?.(m.text); break;
      case "download": c.onDownload?.(m); break;
      case "cue": c.onCue?.(m); break;
      case "progress": c.onProgress?.(m.pct); break;
      case "done": current = null; c.resolve(); break;
      case "error": current = null; c.reject(new Error(m.message)); break;
    }
  };
  worker.onerror = (e) => {
    const c = current;
    current = null;
    worker = null; // the next job starts a fresh worker
    c?.reject(new Error(e.message || "ما قدرتش أحمّل موديلات الترجمة. اتأكد من النت (أول مرة بس) وحاول تاني."));
  };
  return worker;
}

function runWorker(msg, transfer, hooks) {
  return new Promise((resolve, reject) => {
    current = { resolve, reject, ...hooks };
    ensureWorker().postMessage(msg, transfer || []);
  });
}

// ---------------------------------------------------------------- converter
const converter = createConverter({
  onStatus: (t) => { if (state.stage === 1) setStatus(t); },
  onProgress: (p) => { if (state.stage === 1) { setOverall((CONV_W * p) / 100); setStatus(`بحوّل الصوت... ${Math.round(p)}%`); } },
  onDownload: (label, pct) => setSub(`تحميل ${label} (أول مرة بس): ${Math.round(pct)}%`),
});

// ---------------------------------------------------------------- wake lock / notifications
let wl = null;
async function acquireWL() {
  if (!settings.wake || !("wakeLock" in navigator) || wl) return;
  try {
    wl = await navigator.wakeLock.request("screen");
    wl.addEventListener("release", () => { wl = null; });
  } catch (_) { wl = null; }
}
function releaseWL() { try { wl?.release(); } catch (_) { /* ignore */ } wl = null; }
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.running) acquireWL();
});
window.addEventListener("beforeunload", (e) => {
  if (state.running) { e.preventDefault(); e.returnValue = ""; }
});

function askNotify() {
  try {
    if ("Notification" in window && Notification.permission === "default") Notification.requestPermission();
  } catch (_) { /* ignore */ }
}
async function notifyDone(title, body) {
  try { navigator.vibrate?.([120, 60, 120]); } catch (_) { /* ignore */ }
  if (!settings.notify || document.visibilityState === "visible") return;
  try {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const reg = await navigator.serviceWorker?.getRegistration();
    const opts = { body, icon: "icon-192.png", badge: "icon-192.png", tag: "mtj-done" };
    if (reg) await reg.showNotification(title, opts);
    else new Notification(title, opts);
  } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------- tabs / buttons
function setTab(t) {
  state.tab = t;
  document.querySelectorAll(".tab").forEach((b) => {
    const on = b.dataset.tab === t;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  });
  for (const id of ["video", "audio", "srt"]) $("tab-" + id).hidden = id !== t;
  $("settings").hidden = t === "srt";
  $("goVideo").hidden = t !== "video";
  $("goLive").hidden = t !== "video";
  $("goVideo").hidden = t !== "video";
  $("goAudioOnly").hidden = t !== "video";
  $("goAudio").hidden = t !== "audio";
  $("goSrt").hidden = t !== "srt";
  refreshButtons();
}
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

function refreshButtons() {
  const busy = state.running;
  $("goLive").disabled = busy || !state.videoFile;
  $("goVideo").disabled = busy || !state.videoFile;
  $("goAudioOnly").disabled = busy || !state.videoFile;
  $("goAudio").disabled = busy || state.audioFiles.length === 0;
  $("goSrt").disabled = busy || !state.srtFile;
}

// settings UI
function applySettingsToUI() {
  const opt = (id, v) => { const e = $(id); if ([...e.options].some((o) => o.value === v)) e.value = v; };
  opt("lang", settings.lang);
  opt("target", settings.target);
  const r = document.querySelector(`input[name="q"][value="${settings.quality}"]`);
  if (r) r.checked = true;
  $("optNotify").checked = !!settings.notify;
  $("optWake").checked = !!settings.wake;
  $("qHint").textContent = Q_HINT[settings.quality] || "";
}
$("lang").addEventListener("change", () => { settings.lang = $("lang").value; saveSettings(); });
$("target").addEventListener("change", () => { settings.target = $("target").value; saveSettings(); });
document.querySelectorAll('input[name="q"]').forEach((r) => r.addEventListener("change", () => {
  settings.quality = r.value; saveSettings(); $("qHint").textContent = Q_HINT[r.value];
}));
$("optNotify").addEventListener("change", () => { settings.notify = $("optNotify").checked; saveSettings(); if (settings.notify) askNotify(); });
$("optWake").addEventListener("change", () => { settings.wake = $("optWake").checked; saveSettings(); });

// ---------------------------------------------------------------- file pickers
function wireDrop(zoneId, onFiles) {
  const z = $(zoneId);
  ["dragenter", "dragover"].forEach((ev) => z.addEventListener(ev, (e) => { e.preventDefault(); z.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => z.addEventListener(ev, (e) => { e.preventDefault(); z.classList.remove("over"); }));
  z.addEventListener("drop", (e) => { if (e.dataTransfer?.files?.length) onFiles([...e.dataTransfer.files]); });
  z.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); z.querySelector("input").click(); } });
}

async function pickVideo(f) {
  state.videoFile = f;
  if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
  state.videoUrl = URL.createObjectURL(f);
  const v = $("video");
  v.src = state.videoUrl;
  $("playerWrap").hidden = false;
  $("drop").classList.add("has-file");
  $("dropTitle").textContent = f.name;
  $("dropSub").textContent = `${fmtSize(f.size)} · دوس هنا لو عايز تغيّره`;
  $("result").hidden = true;
  refreshButtons();
  checkExisting(f);
}
$("vFile").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) pickVideo(f); });
wireDrop("drop", (files) => pickVideo(files[0]));

function pickAudio(files) {
  state.audioFiles = files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const list = $("aList");
  list.innerHTML = "";
  for (const f of state.audioFiles) {
    const li = document.createElement("li");
    li.textContent = `${f.name} (${fmtSize(f.size)})`;
    list.appendChild(li);
  }
  list.hidden = state.audioFiles.length === 0;
  $("aDrop").classList.toggle("has-file", state.audioFiles.length > 0);
  $("aDropTitle").textContent = state.audioFiles.length ? `${state.audioFiles.length} ملف مختار` : "اختار ملف صوت أو أكتر";
  refreshButtons();
}
$("aFiles").addEventListener("change", (e) => pickAudio([...e.target.files]));
wireDrop("aDrop", pickAudio);

function pickSrt(files) {
  state.srtFile = files[0] || null;
  $("sDrop").classList.toggle("has-file", !!state.srtFile);
  $("sDropTitle").textContent = state.srtFile ? state.srtFile.name : "اختار ملف الترجمة الإنجليزي";
  refreshButtons();
}
$("sFile").addEventListener("change", (e) => pickSrt([...e.target.files]));
wireDrop("sDrop", pickSrt);

// ---------------------------------------------------------------- "you already did this" banner
async function checkExisting(f) {
  const banner = $("resumeBanner");
  banner.hidden = true;
  let job = null;
  try { job = await store.getJob(jobId(f)); } catch (_) { /* ignore */ }
  if (!job || state.videoFile !== f || state.running) return;
  const A = $("bannerA"), B = $("bannerB");
  if (job.status === "done") {
    $("bannerText").textContent = "الفيديو ده اتترجم قبل كده والنتيجة محفوظة.";
    A.textContent = "اعرض الترجمة"; A.onclick = () => { banner.hidden = true; openJob(job.id); };
    B.textContent = "ترجمه من جديد"; B.onclick = () => { banner.hidden = true; startLive(); };
  } else if (job.nParts > 0 && job.done < job.nParts) {
    const pct = Math.round((job.done / job.nParts) * 100);
    $("bannerText").textContent = job.status === "audio"
      ? "الصوت اتحوّل قبل كده (من غير ترجمة)."
      : `لقيت شغل محفوظ لنفس الفيديو (${pct}%).`;
    A.textContent = "كمّل من حيث وقفت"; A.onclick = () => { banner.hidden = true; resumeJob(job.id); };
    B.textContent = "ابدأ من الأول"; B.onclick = () => { banner.hidden = true; startLive(); };
  } else {
    return;
  }
  banner.hidden = false;
}

// ---------------------------------------------------------------- video text track + transcript list
function ensureTrack() {
  const v = $("video");
  if (!state.track) state.track = v.addTextTrack("subtitles", "الترجمة", "ar");
  state.track.mode = "showing";
  return state.track;
}

function resetTranscript() {
  state.cues = [];
  state.trackCues = [];
  const t = ensureTrack();
  if (t.cues) [...t.cues].forEach((c) => t.removeCue(c));
  $("lines").innerHTML = "";
  $("transcript").hidden = true;
}

function seekTo(sec) {
  const v = $("video");
  if (!state.videoUrl || $("playerWrap").hidden) { toast("اختار الفيديو الأول عشان تتنقل فيه."); return; }
  try { v.currentTime = sec; v.play?.().catch(() => {}); v.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (_) { /* ignore */ }
}

function addLine(cue) {
  const idx = state.cues.push({ start: cue.start, end: cue.end, text: cue.text }) - 1;
  try {
    const vc = new VTTCue(cue.start, cue.end, cue.text);
    vc.align = "center";
    ensureTrack().addCue(vc);
    state.trackCues[idx] = vc;
  } catch (_) { /* ignore */ }

  const li = document.createElement("li");
  const t = document.createElement("button");
  t.type = "button";
  t.className = "ts";
  t.textContent = fmtClock(cue.start);
  t.addEventListener("click", () => seekTo(cue.start));
  const p = document.createElement("span");
  p.className = "tx";
  p.contentEditable = "true";
  p.spellcheck = false;
  p.textContent = cue.text;
  p.addEventListener("input", () => {
    state.cues[idx].text = p.textContent;
    if (state.trackCues[idx]) state.trackCues[idx].text = p.textContent;
  });
  li.append(t, p);

  const ul = $("lines");
  const nearBottom = ul.scrollHeight - ul.scrollTop - ul.clientHeight < 80;
  li.dataset.start = String(cue.start);
  let before = null;
  for (let n = ul.lastElementChild; n && parseFloat(n.dataset.start) > cue.start; n = n.previousElementSibling) before = n;
  if (before) ul.insertBefore(li, before); else ul.appendChild(li);
  if (nearBottom && state.running && !before) ul.scrollTop = ul.scrollHeight;
  $("transcript").hidden = false;
  $("trCount").textContent = `${state.cues.length} سطر`;
}

// ---------------------------------------------------------------- run card
function setOverall(f) {
  f = Math.max(0, Math.min(1, f));
  $("ringVal").style.strokeDashoffset = String(CIRC * (1 - f));
  $("ringPct").textContent = Math.round(f * 100) + "%";
}
const setStatus = (t) => { $("runStatus").textContent = t; };
const setSub = (t) => { $("runSub").textContent = t; };
function setStage(n) {
  state.stage = n;
  document.querySelectorAll("#steps li").forEach((li) => {
    const s = Number(li.dataset.s);
    li.className = s < n ? "done" : s === n ? "active" : "";
  });
}

function showRun({ steps = true, title = "جاري الشغل" } = {}) {
  $("run").hidden = false;
  $("result").hidden = true;
  $("runErr").hidden = true;
  $("runTitle").textContent = title;
  $("runEta").textContent = "";
  $("runSub").textContent = "";
  $("steps").hidden = !steps;
  $("btnCancel").hidden = false;
  $("runTip").hidden = false;
  setOverall(0);
  setStage(steps ? 1 : 2);
  $("run").scrollIntoView({ behavior: "smooth", block: "start" });
}

function showRunError(msg, canResume) {
  $("runTitle").textContent = "الشغل وقف";
  $("runStatus").textContent = "";
  $("runSub").textContent = "";
  $("runEta").textContent = "";
  $("runErrText").textContent = msg;
  $("btnResume").hidden = !canResume;
  $("runErr").hidden = false;
  $("btnCancel").hidden = true;
  $("runTip").hidden = true;
}

function updateEta(f2) {
  if (!state.s2) { state.s2 = { t0: Date.now(), f0: f2 }; return; }
  const dt = (Date.now() - state.s2.t0) / 1000;
  const df = f2 - state.s2.f0;
  if (dt > 15 && df > 0.02) $("runEta").textContent = fmtEta((dt / df) * (1 - f2));
}

// ---------------------------------------------------------------- result card
function showResult(job, { audio = false } = {}) {
  $("run").hidden = true;
  $("result").hidden = false;
  $("resSub").hidden = audio;
  $("resAudio").hidden = true; // revealed once the part list is loaded, to avoid an empty flash
  $("btnNew").hidden = false;
  state.resultBase = job.base || "subtitles";

  if (audio) {
    $("resTitle").textContent = "الصوت جاهز";
    $("resName").textContent = `${job.nParts} ${job.nParts === 1 ? "ملف" : "أجزاء"} MP3`;
    $("resInfo").textContent = "ده الصوت بس من غير ترجمة. تقدر تنزّله أو تكمّل الترجمة.";
    renderAudioParts(job).then(() => { $("resAudio").hidden = false; });
  } else {
    const name = `${state.resultBase}.srt`;
    $("resTitle").textContent = job.kind === "srt" ? "الملف اتترجم" : "الترجمة جاهزة";
    $("resName").textContent = name;
    $("vlcName").textContent = name;
    $("resInfo").textContent = `${state.cues.length} سطر مترجم. اتأكد من النص تحت وعدّل أي غلطة قبل التحميل.`;
    $("dlAudio").hidden = job.kind !== "video";
    $("shareSrt").hidden = !(native() || (navigator.share && navigator.canShare));
  }
  $("result").scrollIntoView({ behavior: "smooth", block: "start" });
}

async function renderAudioParts(job) {
  const ol = $("audioParts");
  ol.innerHTML = "";
  const parts = await store.getAllParts(job.id);
  parts.forEach((blob, i) => {
    const name = partName(job, i, parts.length);
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.textContent = `${name} (${fmtSize(blob.size)})`;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn ghost sm";
    b.textContent = "تحميل";
    b.addEventListener("click", () => dlBlob(name, blob));
    li.append(span, b);
    ol.appendChild(li);
  });
  $("dlAllAudio").hidden = parts.length < 2;
}
const partName = (job, i, n) => (n === 1 ? `${job.base}.mp3` : `${job.base}_part${pad2(i + 1)}.mp3`);

async function downloadAllAudio(jobId_) {
  const job = await store.getJob(jobId_);
  const parts = await store.getAllParts(jobId_);
  for (let i = 0; i < parts.length; i++) {
    dlBlob(partName(job, i, parts.length), parts[i]);
    await new Promise((r) => setTimeout(r, 700));
  }
}

$("dlSrt").addEventListener("click", () => dlText(`${state.resultBase}.srt`, toSrt(normalizeCues(state.cues)), "application/x-subrip"));
$("dlVtt").addEventListener("click", () => dlText(`${state.resultBase}.vtt`, toVtt(normalizeCues(state.cues)), "text/vtt"));
$("shareSrt").addEventListener("click", async () => {
  const name = `${state.resultBase}.srt`;
  const file = new File([toSrt(normalizeCues(state.cues))], name, { type: "application/x-subrip" });
  if (native()) return dlBlob(name, file);
  try {
    if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: name });
    else toast("المشاركة مش مدعومة هنا. استخدم زرار التحميل.");
  } catch (e) { if (e.name !== "AbortError") toast("المشاركة ما نفعتش. استخدم زرار التحميل."); }
});
$("dlAudio").addEventListener("click", () => { if (state.job) downloadAllAudio(state.job.id); });
$("dlAllAudio").addEventListener("click", () => { if (state.job) downloadAllAudio(state.job.id); });
$("btnTranslateNow").addEventListener("click", () => { if (state.job) resumeJob(state.job.id); });
$("btnNew").addEventListener("click", () => {
  $("result").hidden = true;
  window.scrollTo({ top: 0, behavior: "smooth" });
});

// ---------------------------------------------------------------- engine
// Wraps every kind of run: UI state, wake lock, notification permission, and error / cancel handling.
async function withRun(job, ui, body) {
  if (state.running) return false;
  state.running = true;
  state.cancel = false;
  state.job = job;
  state.s2 = null;
  refreshButtons();
  showRun(ui);
  if (settings.notify) askNotify();
  try { navigator.storage?.persist?.(); } catch (_) { /* ignore */ }
  await acquireWL();
  try {
    await body();
    return true;
  } catch (e) {
    console.error(e);
    const cancelled = state.cancel;
    const persisted = job.kind !== "srt";
    if (persisted) {
      job.status = cancelled ? "paused" : "error";
      job.error = cancelled ? "" : String(e.message || e);
      try { await store.putJob(job); } catch (_) { /* ignore */ }
    }
    showRunError(
      cancelled ? "اتوقف. اللي خلص اتحفظ وتقدر تكمّل من نفس النقطة." : (e.message || "حصل خطأ غير متوقع."),
      persisted
    );
    renderSaved();
    return false;
  } finally {
    state.running = false;
    refreshButtons();
    releaseWL();
  }
}

function newJob(over) {
  return {
    id: "", kind: "video", name: "", base: "", size: 0, createdAt: Date.now(), updatedAt: Date.now(),
    lang: settings.lang, quality: settings.quality, target: settings.target,
    status: "running", nParts: 0, done: 0, durs: [], offsetMode: "nominal", segSec: SEG_SEC, totalSec: 0,
    startOffset: 0, lineCount: 0, error: "",
    ...over,
  };
}

async function startVideo() {
  const f = state.videoFile;
  if (!f || state.running) return;
  const id = jobId(f);
  try { await store.deleteJob(id); } catch (_) { /* ignore */ }
  const job = newJob({ id, kind: "video", name: f.name, base: baseName(f.name), size: f.size });
  return runJob(job, { file: f });
}

async function startAudioOnly() {
  const f = state.videoFile;
  if (!f || state.running) return;
  const id = jobId(f);
  try { await store.deleteJob(id); } catch (_) { /* ignore */ }
  const job = newJob({ id, kind: "video", name: f.name, base: baseName(f.name), size: f.size });
  return runJob(job, { file: f }, { audioOnly: true });
}

async function startAudio() {
  if (!state.audioFiles.length || state.running) return;
  const files = state.audioFiles.slice();
  const first = files[0].name;
  const base = baseName(stripPart(baseName(first))) || "subtitles";
  const job = newJob({
    id: `a${Date.now().toString(36)}`, kind: "audio",
    name: `${base} (${files.length} ${files.length === 1 ? "ملف" : "ملفات"} صوت)`,
    base,
    size: files.reduce((a, f) => a + f.size, 0),
    offsetMode: "cumulative",
    startOffset: Math.max(0, parseFloat($("aOffset").value) || 0) * 60,
  });
  return runJob(job, { files });
}

async function runJob(job, src, { audioOnly = false } = {}) {
  return withRun(job, { steps: true, title: audioOnly ? "بحوّل الفيديو لصوت" : job.live ? "بترجم وانت بتتفرج" : "جاري الترجمة" }, async () => {
    resetTranscript();

    if (job.nParts === 0) {
      if (job.kind === "video") {
        if (!src?.file) throw new Error("اختار الفيديو الأول.");
        setStage(1);
        const res = await converter.convert(src.file, { segSec: job.segSec, kbps: KBPS });
        job.nParts = res.blobs.length;
        job.totalSec = res.durationSec;
        await store.putParts(job.id, res.blobs);
      } else {
        await store.putParts(job.id, src.files);
        job.nParts = src.files.length;
      }
      job.status = audioOnly ? "audio" : "running";
      await store.putJob(job);
      if (audioOnly) { showResult(job, { audio: true }); renderSaved(); return; }
    } else {
      job.status = "running";
      await store.putJob(job);
    }

    await (job.live ? processLive(job) : processParts(job));
  });
}

async function processParts(job) {
  setStage(2);
  const model = MODELS[job.quality] || MODELS.balanced;

  // Lines that were already translated in an earlier session.
  const prev = await store.loadCues(job.id);
  prev.forEach(addLine);

  for (let i = job.done; i < job.nParts; i++) {
    if (state.cancel) throw new Error("cancelled");
    setStatus(`جزء ${i + 1} من ${job.nParts}: بفك الصوت...`);
    const blob = await store.getPart(job.id, i);
    if (!blob) throw new Error("ملف الصوت المحفوظ مش موجود. ابدأ من الأول.");

    let audio;
    try { audio = await decodeAudio(blob); }
    catch (_) { throw new Error(`ما قدرتش أفك صوت الجزء ${i + 1}.`); }
    const dur = audio.length / SR;
    const offset = job.offsetMode === "nominal"
      ? i * job.segSec
      : job.startOffset + job.durs.slice(0, i).reduce((a, b) => a + b, 0);

    const partCues = [];
    const partLen = job.totalSec > 0 ? Math.min(job.segSec, Math.max(1, job.totalSec - i * job.segSec)) : 0;
    const base = job.kind === "video" ? CONV_W : 0;
    const overall = (p) => {
      const f2 = job.totalSec > 0 && job.offsetMode === "nominal"
        ? (i * job.segSec + (p / 100) * partLen) / job.totalSec
        : (i + p / 100) / job.nParts;
      return { f2, f: base + (1 - base) * Math.min(1, f2) };
    };
    setOverall(overall(0).f);

    await runWorker(
      { type: "run", audio, lang: job.lang, model, target: job.target, device: hasWebGPU ? "webgpu" : "wasm", offset, key: job.id },
      [audio.buffer],
      {
        onStatus: (t) => setSub(t),
        onDownload: (m) => setSub(`تحميل ${m.label} (أول مرة بس): ${Math.round(m.pct)}%`),
        onCue: (c) => { partCues.push({ start: c.start, end: c.end, text: c.text }); addLine(c); },
        onProgress: (p) => {
          const o = overall(p);
          setOverall(o.f);
          setSub("");
          setStatus(`جزء ${i + 1} من ${job.nParts}: ${Math.round(p)}%`);
          updateEta(o.f2);
        },
      }
    );

    job.durs[i] = dur;
    job.done = i + 1;
    job.lineCount = state.cues.length;
    await store.putCues(job.id, i, partCues);
    await store.putJob(job);
  }

  job.status = "done";
  job.lineCount = state.cues.length;
  await store.putJob(job);
  setStage(3);
  setOverall(1);
  showResult(job);
  renderSaved();
  notifyDone("الترجمة جاهزة", `${job.base}: ${state.cues.length} سطر`);
}

// ---------------------------------------------------------------- live mode (play + translate like YouTube captions)
const LIVE_SEG = 60;

async function startLive() {
  const f = state.videoFile;
  if (!f || state.running) return;
  const id = jobId(f);
  try { await store.deleteJob(id); } catch (_) { /* ignore */ }
  const job = newJob({ id, kind: "video", name: f.name, base: baseName(f.name), size: f.size, segSec: LIVE_SEG, live: true, doneParts: [] });
  try { $("playerWrap").scrollIntoView({ behavior: "smooth", block: "start" }); } catch (_) { /* ignore */ }
  return runJob(job, { file: f });
}

// Next part to translate: the one under the playhead, then the ones after it, then the earlier ones.
function pickNextPart(job, done) {
  const cur = Math.max(0, Math.min(job.nParts - 1, Math.floor(($("video").currentTime || 0) / job.segSec)));
  for (let k = cur; k < job.nParts; k++) if (!done.has(k)) return k;
  for (let k = 0; k < cur; k++) if (!done.has(k)) return k;
  return -1;
}

function liveTick() {
  const L = state.live;
  if (!L) return;
  const v = $("video");
  const job = L.job;
  const idx = Math.max(0, Math.min(job.nParts - 1, Math.floor((v.currentTime || 0) / job.segSec)));
  const ready = L.done.has(idx);
  const stat = $("liveStat");
  const pct = Math.round((L.done.size / job.nParts) * 100);
  if (ready) {
    stat.textContent = `الترجمة شغالة ✓ · اترجم ${pct}% من الفيديو`;
    stat.classList.add("ok");
  } else {
    stat.classList.remove("ok");
    stat.textContent = L.busy === idx ? `بترجم المقطع ده... ${Math.round(L.pct || 0)}%` : `المقطع ده مستني دوره · اترجم ${pct}% من الفيديو`;
  }
  if (!ready && !v.paused && !v.ended && $("optAutoPause").checked && L.override !== idx) {
    L.selfPause = true;
    L.pausedByUs = true;
    v.pause();
  }
  const waiting = L.pausedByUs && !ready;
  $("liveWait").hidden = !waiting;
  if (ready && L.pausedByUs) {
    L.pausedByUs = false;
    $("liveWait").hidden = true;
    v.play?.().catch(() => {});
  }
}

function liveStart(L) {
  const v = $("video");
  L.onPause = () => { if (L.selfPause) L.selfPause = false; else L.pausedByUs = false; liveTick(); };
  L.onPlay = () => {
    if (L.pausedByUs) { // user insists on playing without translation
      L.pausedByUs = false;
      L.override = Math.floor((v.currentTime || 0) / L.job.segSec);
    }
    liveTick();
  };
  L.onSeek = () => { L.override = -1; liveTick(); };
  v.addEventListener("pause", L.onPause);
  v.addEventListener("play", L.onPlay);
  v.addEventListener("seeked", L.onSeek);
  L.timer = setInterval(liveTick, 400);
  $("liveBar").hidden = false;
  liveTick();
}

function liveStop() {
  const L = state.live;
  if (!L) return;
  const v = $("video");
  v.removeEventListener("pause", L.onPause);
  v.removeEventListener("play", L.onPlay);
  v.removeEventListener("seeked", L.onSeek);
  clearInterval(L.timer);
  $("liveWait").hidden = true;
  $("liveBar").hidden = true;
  state.live = null;
}

async function processLive(job) {
  setStage(2);
  const model = MODELS[job.quality] || MODELS.balanced;
  const prev = await store.loadCues(job.id);
  prev.forEach(addLine);

  const L = { job, done: new Set(job.doneParts || []), busy: -1, pct: 0, override: -1 };
  state.live = L;
  liveStart(L);
  try {
    for (;;) {
      if (state.cancel) throw new Error("cancelled");
      const i = pickNextPart(job, L.done);
      if (i < 0) break;
      L.busy = i;
      L.pct = 0;
      setStatus(`بترجم المقطع ${i + 1} من ${job.nParts}...`);
      const blob = await store.getPart(job.id, i);
      if (!blob) throw new Error("ملف الصوت المحفوظ مش موجود. ابدأ من الأول.");
      let audio;
      try { audio = await decodeAudio(blob); }
      catch (_) { throw new Error(`ما قدرتش أفك صوت المقطع ${i + 1}.`); }
      const partCues = [];
      await runWorker(
        { type: "run", audio, lang: job.lang, model, target: job.target, device: hasWebGPU ? "webgpu" : "wasm", offset: i * job.segSec, key: job.id },
        [audio.buffer],
        {
          onStatus: (t) => setSub(t),
          onDownload: (m) => setSub(`تحميل ${m.label} (أول مرة بس): ${Math.round(m.pct)}%`),
          onCue: (c) => { partCues.push({ start: c.start, end: c.end, text: c.text }); addLine(c); },
          onProgress: (p) => {
            L.pct = p;
            const f2 = (L.done.size + p / 100) / job.nParts;
            setOverall(CONV_W + (1 - CONV_W) * f2);
            setSub("");
            updateEta(f2);
            liveTick();
          },
        }
      );
      L.done.add(i);
      L.busy = -1;
      job.doneParts = [...L.done];
      job.done = L.done.size;
      job.lineCount = state.cues.length;
      await store.putCues(job.id, i, partCues);
      await store.putJob(job);
      liveTick();
    }
  } finally {
    liveStop();
  }

  job.status = "done";
  job.lineCount = state.cues.length;
  await store.putJob(job);
  setStage(3);
  setOverall(1);
  showResult(job);
  renderSaved();
  notifyDone("الترجمة جاهزة", `${job.base}: ${state.cues.length} سطر`);
}

async function startSrt() {
  const f = state.srtFile;
  if (!f || state.running) return;
  const job = newJob({
    id: `s${Date.now().toString(36)}`, kind: "srt", name: f.name,
    base: baseName(f.name).replace(/\.(en|eng|english)$/i, ""),
  });
  return withRun(job, { steps: false, title: "بترجم الملف" }, async () => {
    resetTranscript();
    const items = parseSubs(await f.text());
    if (!items.length) throw new Error("ما لقيتش أسطر ترجمة في الملف. اتأكد إنه SRT أو VTT.");
    setStage(2);
    let n = 0;
    await runWorker({ type: "srt", items }, [], {
      onStatus: (t) => setSub(t),
      onDownload: (m) => setSub(`تحميل ${m.label} (أول مرة بس): ${Math.round(m.pct)}%`),
      onCue: (c) => { n++; addLine(c); },
      onProgress: (p) => { setOverall(p / 100); setStatus(`سطر ${n} من ${items.length}`); setSub(""); updateEta(p / 100); },
    });
    setOverall(1);
    showResult(job);
    notifyDone("الملف اتترجم", `${job.base}: ${state.cues.length} سطر`);
  });
}

function cancelRun() {
  if (!state.running) return;
  state.cancel = true;
  converter.cancel();
  if (worker) { worker.terminate(); worker = null; }
  if (current) { const c = current; current = null; c.reject(new Error("cancelled")); }
}

async function resumeJob(id) {
  if (state.running) return;
  let job = null;
  try { job = await store.getJob(id); } catch (_) { /* ignore */ }
  if (!job) { toast("الشغل ده مش موجود."); return; }
  let file = null;
  if (job.kind === "video" && job.nParts === 0) {
    if (state.videoFile && jobId(state.videoFile) === job.id) file = state.videoFile;
    else { setTab("video"); toast("اختار نفس الفيديو تاني عشان نكمّل."); return; }
  }
  job.error = "";
  return runJob(job, { file });
}

async function openJob(id) {
  const job = await store.getJob(id);
  if (!job) { toast("الشغل ده مش موجود."); return; }
  state.job = job;
  resetTranscript();
  const cues = await store.loadCues(id);
  cues.forEach(addLine);
  $("run").hidden = true;
  showResult(job, { audio: job.status === "audio" });
}

async function removeJob(id) {
  try { await store.deleteJob(id); } catch (_) { /* ignore */ }
  if (state.job?.id === id) { $("result").hidden = true; }
  renderSaved();
}

$("goLive").addEventListener("click", startLive);
$("goVideo").addEventListener("click", startVideo);
$("goAudioOnly").addEventListener("click", startAudioOnly);
$("goAudio").addEventListener("click", startAudio);
$("goSrt").addEventListener("click", startSrt);
$("btnCancel").addEventListener("click", cancelRun);
$("btnResume").addEventListener("click", () => { if (state.job) resumeJob(state.job.id); });
$("btnErrClose").addEventListener("click", () => { $("run").hidden = true; });

// ---------------------------------------------------------------- saved work list
function iconBtn(icon, label, onClick, cls = "ghost") {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `btn sm ${cls}`;
  b.innerHTML = `<svg class="ic"><use href="#i-${icon}"/></svg><span></span>`;
  b.querySelector("span").textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

async function renderSaved() {
  let jobs = [];
  try { jobs = (await store.listJobs()).filter((j) => j.kind !== "srt"); } catch (_) { /* ignore */ }
  const ul = $("savedList");
  ul.innerHTML = "";
  $("saved").hidden = jobs.length === 0;
  for (const j of jobs) {
    const li = document.createElement("li");
    const nm = document.createElement("div");
    nm.className = "nm";
    nm.textContent = j.name;
    const meta = document.createElement("div");
    meta.className = "meta";
    const when = new Date(j.updatedAt).toLocaleDateString("ar-EG", { day: "numeric", month: "short" });
    const pct = j.nParts ? Math.round((j.done / j.nParts) * 100) : 0;
    let status;
    if (j.status === "done") status = `جاهزة · ${j.lineCount || 0} سطر`;
    else if (j.status === "audio") status = "الصوت جاهز (من غير ترجمة)";
    else if (!j.nParts) status = "تحويل الصوت ما خلصش";
    else status = `${j.status === "error" ? "وقف" : "متوقف"} عند ${pct}%`;
    meta.textContent = `${status} · ${when}`;
    li.append(nm, meta);

    if (j.nParts && j.status !== "done" && j.status !== "audio") {
      const bar = document.createElement("div");
      bar.className = "bar";
      bar.innerHTML = `<div style="width:${pct}%"></div>`;
      li.appendChild(bar);
    }

    const acts = document.createElement("div");
    acts.className = "acts";
    if (j.status === "done") {
      acts.append(iconBtn("eye", "عرض", () => openJob(j.id)));
      acts.append(iconBtn("download", "SRT", async () => {
        const cues = await store.loadCues(j.id);
        dlText(`${j.base}.srt`, toSrt(normalizeCues(cues)), "application/x-subrip");
      }));
    } else if (j.status === "audio") {
      acts.append(iconBtn("play", "ترجم", () => resumeJob(j.id), ""));
      acts.append(iconBtn("download", "الصوت", () => downloadAllAudio(j.id)));
    } else {
      acts.append(iconBtn("resume", "كمّل", () => resumeJob(j.id), ""));
    }
    acts.append(iconBtn("trash", "حذف", () => removeJob(j.id), "ghost danger"));
    li.appendChild(acts);
    ul.appendChild(li);
  }
}

// ---------------------------------------------------------------- PWA
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW failed", e));
  // First visit: once the service worker controls the page, reload once so the page becomes
  // cross-origin isolated (multi-threaded AI = faster). Never reloads while a job is running.
  navigator.serviceWorker.ready.then(() => {
    try {
      if (self.crossOriginIsolated || sessionStorage.getItem("mtj.coi") || state.running) return;
      sessionStorage.setItem("mtj.coi", "1");
      if (navigator.serviceWorker.controller) location.reload();
      else navigator.serviceWorker.addEventListener("controllerchange", () => { if (!state.running) location.reload(); }, { once: true });
    } catch (_) { /* ignore */ }
  });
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
window.addEventListener("appinstalled", () => { $("install").hidden = true; });

// ---------------------------------------------------------------- init
applySettingsToUI();
setTab("video");
renderSaved();
