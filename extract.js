// Video -> speech-friendly MP3 parts, entirely in the browser (ffmpeg.wasm, single-thread build,
// so it works on GitHub Pages without special headers). The input is mounted lazily (WORKERFS),
// so a large video is never copied into memory; only the small MP3 output is.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const CORE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm";
  const WORKER = "https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/umd/814.ffmpeg.js";

  const fileInput = $("file");
  const goBtn = $("go");
  const cancelBtn = $("cancel");
  const statusEl = $("status");
  const bar = $("bar");
  const barFill = $("barFill");
  const resultsEl = $("results");
  const partsEl = $("parts");
  const dlAllBtn = $("dlAll");

  let file = null;
  let ffmpeg = null;
  let loaded = false;
  let cancelled = false;
  let parts = []; // { name, blob, url }
  let duration = 0;
  let lastLog = "";

  const setStatus = (t) => { statusEl.textContent = t; };
  const setProgress = (p) => { bar.hidden = false; barFill.style.width = Math.max(0, Math.min(100, p)).toFixed(1) + "%"; };
  const pad = (n, l = 2) => String(n).padStart(l, "0");

  const hms = (s) => {
    const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
    return m ? +m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]) : 0;
  };

  function onLog({ message }) {
    lastLog += message + "\n";
    if (lastLog.length > 20000) lastLog = lastLog.slice(-10000);
    const d = /Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(message);
    if (d && !duration) duration = hms(d[1]);
    const t = /time=(\d+:\d+:\d+(?:\.\d+)?)/.exec(message);
    if (t && duration > 0) {
      const p = (hms(t[1]) / duration) * 100;
      setProgress(p);
      setStatus(`بحوّل الصوت... ${Math.min(100, Math.round(p))}%`);
    }
  }

  async function blobURL(url, type, label) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`فشل تحميل ${label} (${res.status})`);
    const total = +res.headers.get("content-length") || 0;
    if (!res.body || !total) {
      return URL.createObjectURL(new Blob([await res.blob()], { type }));
    }
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      const pct = Math.min(100, (got / total) * 100);
      setProgress(pct);
      setStatus(`تحميل ${label} (أول مرة بس): ${Math.round(pct)}%`);
    }
    return URL.createObjectURL(new Blob(chunks, { type }));
  }

  async function ensureLoaded() {
    if (loaded) return;
    if (!window.FFmpegWASM) {
      throw new Error("مكتبة التحويل ما اتحملتش. اتأكد من النت وحدّث الصفحة.");
    }
    ffmpeg = new window.FFmpegWASM.FFmpeg();
    ffmpeg.on("log", onLog);
    const classWorkerURL = await blobURL(WORKER, "text/javascript", "مكوّن التحويل");
    const coreURL = await blobURL(`${CORE}/ffmpeg-core.js`, "text/javascript", "نواة التحويل");
    const wasmURL = await blobURL(`${CORE}/ffmpeg-core.wasm`, "application/wasm", "نواة التحويل");
    setStatus("بجهّز أداة التحويل...");
    await ffmpeg.load({ classWorkerURL, coreURL, wasmURL });
    loaded = true;
  }

  function safeBase(name) {
    const base = name.replace(/\.[^.]+$/, "").replace(/[^\p{L}\p{N} ._-]/gu, "_").trim();
    return base || "audio";
  }

  function clearResults() {
    for (const p of parts) URL.revokeObjectURL(p.url);
    parts = [];
    partsEl.innerHTML = "";
    resultsEl.hidden = true;
  }

  function saveBlob(p) {
    const a = document.createElement("a");
    a.href = p.url;
    a.download = p.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function renderResults() {
    partsEl.innerHTML = "";
    for (const p of parts) {
      const li = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = `${p.name} (${(p.blob.size / 1048576).toFixed(1)} MB)`;
      const btn = document.createElement("button");
      btn.textContent = "تحميل";
      btn.className = "ghost";
      btn.addEventListener("click", () => saveBlob(p));
      li.append(label, btn);
      partsEl.appendChild(li);
    }
    dlAllBtn.hidden = parts.length < 2;
    resultsEl.hidden = parts.length === 0;
  }

  async function convert() {
    cancelled = false;
    duration = 0;
    lastLog = "";
    clearResults();
    goBtn.disabled = true;
    cancelBtn.hidden = false;
    setProgress(0);

    const segMin = +$("seg").value;
    const kbps = $("kbps").value;
    const base = safeBase(file.name);

    try {
      await ensureLoaded();
      setProgress(0);
      setStatus("بقرا الفيديو...");

      try { await ffmpeg.createDir("/in"); } catch (_) { /* already exists */ }
      await ffmpeg.mount("WORKERFS", { blobs: [{ name: "input", data: file }] }, "/in");

      const args = [
        "-hide_banner", "-i", "/in/input",
        "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-ac", "1", "-ar", "16000",
        "-c:a", "libmp3lame", "-b:a", `${kbps}k`,
      ];
      if (segMin > 0) {
        args.push("-f", "segment", "-segment_time", String(segMin * 60), "-reset_timestamps", "1", "out_%03d.mp3");
      } else {
        args.push("-f", "mp3", "out_000.mp3");
      }

      const code = await ffmpeg.exec(args);
      try { await ffmpeg.unmount("/in"); } catch (_) { /* ignore */ }

      if (cancelled) throw new Error("اتلغى.");
      if (code !== 0) {
        if (/matches no streams|does not contain any stream/i.test(lastLog)) {
          throw new Error("الملف ده مفيهوش صوت.");
        }
        throw new Error("التحويل فشل. جرّب ملف تاني أو صيغة تانية (MP4 مثلاً).");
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
      // The splitter can leave a last piece of a fraction of a second (a rounding artifact,
      // not real audio) that can confuse the translator. Drop it if it is under 0.5 s.
      const minBytes = Number(kbps) * 125 * 0.5;
      if (blobs.length > 1 && blobs[blobs.length - 1].size < minBytes) blobs.pop();

      blobs.forEach((blob, i) => {
        const name = blobs.length === 1 ? `${base}.mp3` : `${base}_part${pad(i + 1)}.mp3`;
        parts.push({ name, blob, url: URL.createObjectURL(blob) });
      });

      setProgress(100);
      setStatus(`خلصت: ${parts.length} ${parts.length === 1 ? "ملف" : "أجزاء"}.`);
      renderResults();
    } catch (e) {
      console.error(e);
      setStatus("حصل خطأ: " + (cancelled ? "اتلغى." : e.message));
      if (!loaded || cancelled) {
        // after terminate() the instance is unusable; start fresh next time
        loaded = false;
        ffmpeg = null;
      }
    } finally {
      goBtn.disabled = !file;
      cancelBtn.hidden = true;
    }
  }

  fileInput.addEventListener("change", (e) => {
    file = e.target.files[0] || null;
    if (!file) return;
    $("fileLabel").textContent = file.name;
    goBtn.disabled = false;
    bar.hidden = true;
    clearResults();
    setStatus("جاهز. دوس حوّل لصوت.");
  });

  goBtn.addEventListener("click", () => { if (file) convert(); });

  cancelBtn.addEventListener("click", () => {
    cancelled = true;
    if (ffmpeg) ffmpeg.terminate();
    loaded = false;
    ffmpeg = null;
  });

  dlAllBtn.addEventListener("click", async () => {
    for (const p of parts) {
      saveBlob(p);
      await new Promise((r) => setTimeout(r, 700));
    }
  });
})();
