// Helpers around Whisper that transformers.js does not provide:
//  - language auto-detection (transformers.js silently falls back to English)
//  - detection + cleanup of the "same sentence forever" hallucination loops

const LANG0 = 50259; // <|en|>
const N_LANG = 99;
const SOT = 50258n;

// Returns [{ lang: "en", p: 0.72 }, ...] sorted by probability (top 3).
export async function detectLanguage(asr, Tensor, slice) {
  const inputs = await asr.processor(slice);
  const out = await asr.model({
    ...inputs,
    decoder_input_ids: new Tensor("int64", BigInt64Array.from([SOT]), [1, 1]),
  });
  const lg = out.logits.data;
  const arr = [];
  for (let i = 0; i < N_LANG; i++) arr.push([lg[LANG0 + i], LANG0 + i]);
  arr.sort((a, b) => b[0] - a[0]);
  const mx = arr[0][0];
  const ex = arr.map((x) => Math.exp(x[0] - mx));
  const z = ex.reduce((p, c) => p + c, 0);
  return arr.slice(0, 3).map((x, i) => {
    const tok = asr.tokenizer.decode([x[1]], { skip_special_tokens: false }); // "<|en|>"
    return { lang: tok.replace(/[<|>]/g, ""), p: ex[i] / z };
  });
}

const norm = (t) => (t || "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

// True when Whisper got stuck repeating itself.
export function isLooping(chunks) {
  const texts = (chunks || []).map((c) => norm(c.text)).filter(Boolean);
  let run = 1;
  for (let i = 1; i < texts.length; i++) {
    run = texts[i] === texts[i - 1] ? run + 1 : 1;
    if (run >= 4) return true;
  }
  for (const t of texts) {
    const w = t.split(" ");
    if (w.length >= 24) {
      const grams = new Set();
      for (let i = 0; i + 3 <= w.length; i++) grams.add(w.slice(i, i + 3).join(" "));
      if (grams.size / (w.length - 2) < 0.35) return true;
    }
  }
  return false;
}

// Merge consecutive identical chunks into one (keeps first start, last end).
export function dedupeChunks(chunks) {
  const out = [];
  for (const c of chunks || []) {
    const prev = out[out.length - 1];
    if (prev && norm(prev.text) === norm(c.text)) {
      if (c.timestamp?.[1] != null) prev.timestamp = [prev.timestamp[0], c.timestamp[1]];
      continue;
    }
    out.push({ ...c, timestamp: [...(c.timestamp || [0, null])] });
  }
  return out;
}

export const REPEAT_FIX = { repetition_penalty: 1.3, no_repeat_ngram_size: 4 };
