export interface Passage {
  text: string;
  start: number;
  end: number;
  chapter: number;
}

export interface Article {
  passages: Passage[];
  chapters: { title: string; start: number }[];
  seconds: number;
}

export function isReply(text: string) {
  return !!text.trim() && !/^Info: Operation cancel{1,2}ed by user\.?$/i.test(text.trim());
}

export function plain(text: string) {
  return text
    .replace(/!\[[^\]]*\]\([^\n]*?\)/g, "")
    .replace(/\[([^\]]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/(?:https?:\/\/|www\.)[^\s，。；！？、）<>]+/gi, "")
    .replace(/```[^`]*```|`[A-Za-z]:\\[^`]+`|[A-Za-z]:\\[^\s，。；！？]+/g, "")
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>\n]{0,120})?\/?>/g, "")
    .replace(/<>/g, "")
    .replace(/\[?\b\d{1,2}:\d{2}(?::\d{2})?\s*[-–—~至]\s*\d{1,2}:\d{2}(?::\d{2})?\]?/g, "")
    .replace(/^[>\s]+|^[-+*]\s+/g, "")
    .replace(/[`*_~#]+/g, "")
    .replace(/[|｜]+/g, " ")
    .replace(/[\u200d\ufe0f\u2600-\u27bf\u{1f000}-\u{1faff}]/gu, "")
    .replace(/→|⇒/g, " to ")
    .replace(/\s+/g, " ")
    .trim();
}

function cells(line: string) {
  return line.replace(/^\||\|$/g, "").split("|").map((s) => s.trim());
}

function value(cell: string) {
  switch (cell) {
    case "✅": return "Yes";
    case "🟡": return "Partial";
    case "⚠️": return "Warning";
    case "❌": return "No";
    default: return plain(cell);
  }
}

// Estimate a stable length from speech, not Markdown bytes. Learning a clip's real
// duration must not move the rest of the seek bar underneath the listener's finger.
export function speechUnits(text: string) {
  const units = text.replace(/[A-Za-z]+/g, (word) =>
    "字".repeat(/^[A-Z]+$/.test(word) ? word.length : Math.ceil(word.length / 3)));
  return units.replace(/\s/g, "").length;
}

// Estimate spoken duration in seconds at 1x speed. CJK stays at ~0.22s/char;
// English uses word/number/acronym length plus punctuation pauses (~140-165 wpm)
// rather than the 3-letter CJK proxy, which inflates English totals by ~30-50%.
export function estimateDuration(text: string): number {
  let seconds = 0;
  const tokens =
    text.match(/[\u3400-\u9fff]|[A-Za-z]+(?:['’][A-Za-z]+)?|\d+(?:[.,]\d+)*|[.!?。！？;；]|[,，、:：—–]/gu) ??
    [];
  for (const tok of tokens) {
    if (/^[\u3400-\u9fff]$/.test(tok)) {
      seconds += 0.22;
    } else if (/^[A-Z]{2,}$/.test(tok)) {
      seconds += tok.length * 0.18;
    } else if (/^[A-Za-z]/.test(tok)) {
      seconds += 0.16 + Math.min(tok.length, 14) * 0.036;
    } else if (/^\d/.test(tok)) {
      const digits = tok.replace(/\D/g, "").length;
      seconds += 0.22 + digits * 0.12;
    } else if (/^[.!?。！？;；]$/.test(tok)) {
      seconds += 0.25;
    } else {
      seconds += 0.12;
    }
  }
  return Math.max(0.5, seconds);
}

const ENGLISH_ABBREVIATIONS = new Set([
  "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "st.", "vs.", "etc.",
  "e.g.", "i.e.", "u.s.", "u.k.", "u.n.", "ph.d.", "no.", "fig.", "vol.",
  "inc.", "ltd.", "corp.", "co.", "dept.", "est.", "a.m.", "p.m.",
  "jan.", "feb.", "mar.", "apr.", "jun.", "jul.", "aug.", "sep.", "sept.", "oct.", "nov.", "dec.",
]);

export function isAbbreviationToken(token: string) {
  const lower = token.toLowerCase().replace(/^["'(“‘]+|["')”’]+$/g, "");
  return ENGLISH_ABBREVIATIONS.has(lower) || /^(?:[a-z]\.){1,4}$/.test(lower);
}

export function prepare(markdown: string): Article {
  const passages: Passage[] = [];
  const chapters: Article["chapters"] = [];
  let seconds = 0;
  function split(text: string) {
    const cjkChars = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
    const isMostlyLatin = cjkChars < text.length * 0.25;
    // Give neural English TTS full multi-sentence paragraph context so intonation,
    // emphasis, and breath pacing sound like a natural native speaker.
    const maxPart = isMostlyLatin ? 460 : 180;
    const softBreak = isMostlyLatin ? 380 : 145;
    const commaBreak = isMostlyLatin ? 280 : 85;
    const mergeLimit = isMostlyLatin ? 420 : 125;

    // Split cleanly at sentence boundaries first; only split inside an overly long run-on sentence.
    const sentences: string[] = [];
    let part = "";
    function flushSentence() {
      const clean = part.trim();
      part = "";
      if (!clean) return;
      const last = sentences.length - 1;
      if (last >= 0 && clean.length < 8 && sentences[last].length + clean.length <= maxPart) {
        const sep = /[A-Za-z0-9]$/.test(sentences[last]) && /^[A-Za-z0-9]/.test(clean) ? " " : "";
        sentences[last] += sep + clean;
      } else if (/[a-zA-Z0-9\u3400-\u9fff]/.test(clean)) {
        sentences.push(clean);
      }
    }
    const tokens = text.match(/[A-Za-z0-9.'’%-]{1,40}|./gu) ?? [];
    for (let ti = 0; ti < tokens.length; ti++) {
      const token = tokens[ti];
      if (part.length + token.length > maxPart || (part.length >= softBreak && !/[a-z0-9'’]/i.test(token))) {
        flushSentence();
      }
      part += token;
      const nextToken = tokens[ti + 1] ?? "";
      const nextIsCloser = /^[)"'”’\]]$/.test(nextToken);
      const afterSentence = !nextToken || /^\s$/.test(nextToken);
      const isEnglishSentenceEnd =
        isMostlyLatin &&
        afterSentence &&
        part.length >= 24 &&
        (
          (token.endsWith(".") && !/^\d+\.$/.test(token) && !/\.\.$/.test(token) && !isAbbreviationToken(token)) ||
          (/^[)"'”’\]]$/.test(token) && /[.!?][)"'”’\]]*$/.test(part) && !isAbbreviationToken(tokens[ti - 1] ?? ""))
        );
      if (
        (/[。！？!?；;]/u.test(token) && !nextIsCloser) ||
        isEnglishSentenceEnd ||
        (part.length >= commaBreak && /[，、,:：]/u.test(token))
      ) {
        flushSentence();
      }
    }
    flushSentence();

    // Merge adjacent short sentences into smooth audiobook passages for natural prosody.
    const chunks: string[] = [];
    for (const sentence of sentences) {
      const last = chunks.length - 1;
      if (last >= 0 && chunks[last].length + sentence.length + 1 <= mergeLimit) {
        const sep = isMostlyLatin && !/[\u3400-\u9fff]$/.test(chunks[last]) ? " " : "";
        chunks[last] += sep + sentence;
      } else {
        chunks.push(sentence);
      }
    }

    for (const chunk of chunks) {
      const start = seconds;
      seconds += estimateDuration(chunk);
      passages.push({ text: chunk, start, end: seconds, chapter: chapters.length - 1 });
    }
  }
  const lines = markdown.split(/\r?\n/).map((line) => line.trim());
  let fence = "";
  let header: string[] | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (line.startsWith(fence)) fence = "";
      continue;
    }
    const open = line.match(/^(`{3,}|~{3,})/);
    if (open) {
      fence = open[1];
      continue;
    }
    if (header && line.includes("|")) {
      const row = cells(line).map(value);
      split(row.map((cell, j) => cell && j && header?.[j] ? `${header[j]}: ${cell}` : cell)
        .filter(Boolean).join(", ") + ".");
      continue;
    }
    header = undefined;
    if (line.includes("|") && /^\|?\s*:?-{2,}:?\s*\|[\s|:-]+$/.test(lines[i + 1] ?? "")) {
      header = cells(line).map(plain);
      i++;
      continue;
    }
    if (/^`?\d{1,2}:\d{2}[\d:、,，. ~至—–-]*`?$/.test(line)) continue;
    const text = plain(line);
    if (!/[a-zA-Z0-9\u3400-\u9fff]/.test(text)) continue;
    if (/^#{1,6}\s+|^\*\*\d{1,3}[.、｜|]/.test(line)) {
      chapters.push({ title: text, start: seconds });
    }
    split(text);
  }
  return { passages, chapters, seconds };
}

export function locate(article: Article, fraction: number) {
  const target = article.seconds * fraction;
  let low = 0;
  let high = article.passages.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (article.passages[mid].end <= target + 1e-7) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function clock(seconds: number) {
  const n = Math.max(0, Math.round(seconds));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
}
