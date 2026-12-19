// Video -> speech-friendly MP3 parts, entirely in the browser (ffmpeg.wasm, single-thread build, so it
// works on GitHub Pages without special headers). The input is mounted lazily (WORKERFS), so a large
// video is never copied into memory; only the small MP3 output is.

const LIB = "https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/umd/ffmpeg.js";
const WORKER = "https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/umd/814.ffmpeg.js";
// ESM core: required because a custom classWorkerURL makes the library start a *module* worker.
const CORE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm";

const hms = (s) => {
  const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
  return m ? +m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]) : 0;
};

function loadScript(src) {
  if (window.FFmpegWASM) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.crossOrigin = "anonymous"; // CORS-mode response, so the service worker can cache it for offline use
    s.onload = resolve;
    s.onerror = () => reject(new Error("مكتبة التحويل ما اتحملتش. اتأكد من النت وحاول تاني."));
    document.head.appendChild(s);
  });
}

export function createConverter(hooks = {}) {
  let ffmpeg = null;
  let loaded = false;
  let cancelled = false;
  let duration = 0;
  let lastLog = "";

  function onLog({ message }) {
    lastLog += message + "\n";
    if (lastLog.length > 20000) lastLog = lastLog.slice(-10000);
    const d = /Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(message);
    if (d && !duration) duration = hms(d[1]);
    const t = /time=(\d+:\d+:\d+(?:\.\d+)?)/.exec(message);
    if (t && duration > 0) hooks.onProgress?.(Math.min(100, (hms(t[1]) / duration) * 100));
  }

  async function blobURL(url, type, label) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`فشل تحميل ${label} (${res.status})`);
    const total = +res.headers.get("content-length") || 0;
    if (!res.body || !total) return URL.createObjectURL(new Blob([await res.blob()], { type }));
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      hooks.onDownload?.(label, Math.min(100, (got / total) * 100));
    }
    return URL.createObjectURL(new Blob(chunks, { type }));
  }

  async function ensureLoaded() {
    if (loaded) return;
    try {
      await loadScript(LIB);
      ffmpeg = new window.FFmpegWASM.FFmpeg();
      ffmpeg.on("log", onLog);
      const classWorkerURL = await blobURL(WORKER, "text/javascript", "مكوّن التحويل");
      const coreURL = await blobURL(`${CORE}/ffmpeg-core.js`, "text/javascript", "نواة التحويل");
      const wasmURL = await blobURL(`${CORE}/ffmpeg-core.wasm`, "application/wasm", "نواة التحويل");
      hooks.onStatus?.("بجهّز أداة التحويل...");
      await ffmpeg.load({ classWorkerURL, coreURL, wasmURL });
      loaded = true;
    } catch (e) {
      ffmpeg = null;
      loaded = false;
      throw e;
    }
  }

  // Returns { blobs: Blob[] (MP3 parts), durationSec }.
  async function convert(file, { segSec = 600, kbps = 48 } = {}) {
    cancelled = false;
    duration = 0;
    lastLog = "";
    await ensureLoaded();
    if (cancelled) throw new Error("cancelled");
    hooks.onStatus?.("بقرا الفيديو وبطلّع الصوت...");

    try { await ffmpeg.createDir("/in"); } catch (_) { /* already exists */ }
    await ffmpeg.mount("WORKERFS", { blobs: [{ name: "input", data: file }] }, "/in");

    const args = [
      "-hide_banner", "-i", "/in/input",
      "-map", "0:a:0", "-vn", "-sn", "-dn",
      "-ac", "1", "-ar", "16000",
      "-c:a", "libmp3lame", "-b:a", `${kbps}k`,
    ];
    if (segSec > 0) {
      args.push("-f", "segment", "-segment_time", String(segSec), "-reset_timestamps", "1", "out_%03d.mp3");
    } else {
      args.push("-f", "mp3", "out_000.mp3");
    }

    let code;
    try {
      code = await ffmpeg.exec(args);
    } catch (e) {
      if (cancelled) throw new Error("cancelled");
      throw e;
    }
    try { await ffmpeg.unmount("/in"); } catch (_) { /* ignore */ }

    if (cancelled) throw new Error("cancelled");
    if (code !== 0) {
      if (/matches no streams|does not contain any stream/i.test(lastLog)) {
        throw new Error("الملف ده مفيهوش صوت.");
      }
      throw new Error("تحويل الفيديو لصوت فشل. جرّب ملف تاني أو صيغة تانية (MP4 مثلاً).");
    }

    const names = (await ffmpeg.listDir("/"))
      .filter((n) => !n.isDir && /^out_\d+\.mp3$/.test(n.name))
      .map((n) => n.name)
      .sort();
    if (!names.length) throw new Error("ما طلعش أي صوت من الملف.");

    const blobs = [];
    for (const n of names) {
      const data = await ffmpeg.readFile(n);
      blobs.push(new Blob([data], { type: "audio/mpeg" }));
      await ffmpeg.deleteFile(n);
    }
    // The splitter can leave a last piece of a fraction of a second (a rounding artifact, not real
    // audio) that can confuse the recognizer. Drop it if it is under 0.5 s.
    const minBytes = kbps * 125 * 0.5;
    if (blobs.length > 1 && blobs[blobs.length - 1].size < minBytes) blobs.pop();

    return { blobs, durationSec: duration || blobs.length * segSec };
  }

  function cancel() {
    cancelled = true;
    if (ffmpeg) { try { ffmpeg.terminate(); } catch (_) { /* ignore */ } }
    ffmpeg = null;
    loaded = false; // a terminated instance is unusable; the next conversion starts a fresh one
  }

  return { convert, cancel };
}
