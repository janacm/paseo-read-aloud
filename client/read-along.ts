import type { AudioParts } from "../shared/reader";
import { isAbbreviationToken, locate, speechUnits, type Article, type Passage } from "./article";

export interface Span {
  start: number;
  end: number;
}

export interface ReadingWord extends Span {
  passage: number;
  sentence: Span;
  key: string;
  at: number;
}

export interface WordCue {
  at: number;
  word: ReadingWord;
}

const parsed = new WeakMap<Passage, ReadingWord[]>();
const token = /(?:[A-Za-z]\.){2,}|[\p{Script=Latin}\d]+(?:['’-][\p{Script=Latin}\d]+|[.,]\d+)*%?|[\p{L}\p{N}]/gu;
const sentenceEnd = /[。！？!?；;]+[”’」』）)"']*|\.["”’)]*(?=\s|[A-Z][a-z]|$)|$/gu;
const keyOf = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

// A passage is synthesized as a whole for natural speech. Split only its visual cursor.
function wordsFor(article: Article, passage: number) {
  const part = article.passages[passage];
  const saved = parsed.get(part);
  if (saved) return saved;
  const words: ReadingWord[] = [];
  const { text } = part;
  const total = speechUnits(text);
  let left = 0, units = 0, previous = 0;
  for (const stop of text.matchAll(sentenceEnd)) {
    const end = stop.index + stop[0].length;
    if (end <= left) continue;
    if (stop[0].startsWith(".") && end < text.length &&
        (/^\d+$/.test(text.slice(left, stop.index)) ||
         isAbbreviationToken(text.slice(left, end).match(/\S+$/u)?.[0] ?? ""))) continue;
    const sentence = { start: left, end };
    for (const match of text.slice(left, end).matchAll(token)) {
      const start = left + match.index;
      units += speechUnits(text.slice(previous, start));
      words.push({ passage, start, end: start + match[0].length, sentence, key: keyOf(match[0]), at: units / total });
      previous = start;
    }
    left = end;
    while (left < text.length && /\s/.test(text[left])) left++;
  }
  parsed.set(part, words);
  return words;
}

function atTime<T extends { at: number }>(items: T[], time: number): T | undefined {
  let lo = 0, hi = items.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (items[mid].at <= time) lo = mid;
    else hi = mid - 1;
  }
  return items[lo];
}

export function estimatedWord(article: Article, fraction: number) {
  const index = locate(article, fraction);
  const part = article.passages[index];
  if (!part) return;
  const at = (fraction * article.seconds - part.start) / (part.end - part.start);
  return atTime(wordsFor(article, index), at);
}

// The voice adds words for comparisons; the UI omits spoken list numbers and
// table headers. Don't jump to a later occurrence past the next matching word.
function matchKeys(keys: string[], text: string, offset: number, accept: (index: number, start: number) => void) {
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!key) continue;
    const pos = text.indexOf(key, offset);
    if (pos < 0) continue;
    if (pos > offset) {
      const skipped = text.slice(offset, pos);
      if (keys.slice(i + 1).some(k => k && skipped.includes(k))) continue;
    }
    accept(i, pos);
    offset = pos + key.length;
  }
  return offset;
}

// A Google request can fall back to Edge with several paragraphs in a single clip.
// Match in reading order, including across mobile clip boundaries and repeated words.
export function alignWords(article: Article, first: number, last: number) {
  let script = "";
  const letters: ReadingWord[] = [];
  for (let i = first; i <= last; i++) {
    for (const word of wordsFor(article, i)) {
      script += word.key;
      for (let j = 0; j < word.key.length; j++) letters.push(word);
    }
  }
  let offset = 0;
  return (events: NonNullable<AudioParts[number]["words"]>) => {
    const cues: WordCue[] = [];
    const keys = events.map(event => keyOf(event.text));
    offset = matchKeys(keys, script, offset, (index, start) => {
      const event = events[index];
      const key = keys[index];
      for (let i = 0; i < key.length; i++) {
        const word = letters[start + i];
        if (word !== cues[cues.length - 1]?.word) {
          cues.push({ at: event.start + event.duration * i / key.length, word });
        }
      }
    });
    return cues;
  };
}

export function timedWord(cues: WordCue[], seconds: number) {
  return atTime(cues, seconds)?.word;
}

// Page long sentences rather than sliding the line sideways on every syllable.
export function captionSpan(text: string, word: ReadingWord, lineWidth: number): Span {
  const { sentence } = word;
  const capacity = Math.max(8, Math.floor(lineWidth * 1.6) - 2);
  let start = sentence.start, size = 0;
  const pieces = text.slice(sentence.start, sentence.end).match(/[\p{Script=Latin}\d'’.,%-]+|./gu);
  let end = start;
  for (const piece of pieces ?? []) {
    const width = /^[\x00-\x7f]/.test(piece) ? piece.length * 0.62 : 1;
    if (size && size + width > capacity) {
      if (word.start < end) break;
      start = end;
      size = 0;
    }
    size += width;
    end += piece.length;
  }
  return { start, end };
}

// Map the spoken words to the rendered reply, not Markdown byte positions. Links,
// emphasis and other inline formatting can split a single word across several nodes.
export function indexReply(article: Article, rendered: string) {
  const spans = new Map<Span, Span>();
  let visible = "";
  const offsets: number[] = [];
  for (const match of rendered.matchAll(/[\p{L}\p{N}]/gu)) {
    const key = keyOf(match[0]);
    visible += key;
    for (let i = 0; i < key.length; i++) offsets.push(match.index + i);
  }
  let offset = 0;
  for (let i = 0; i < article.passages.length; i++) {
    const words = wordsFor(article, i);
    const keys = words.map(w => w.key);
    const line = keys.join("");
    const exact = visible.indexOf(line, offset);
    if (exact >= 0) offset = exact;
    const base = offset;
    const segment = visible.slice(base, base + line.length + 80);
    offset = base + matchKeys(keys, segment, 0, (index, pos) => {
      const word = words[index];
      const start = base + pos;
      const span = { start: offsets[start], end: offsets[start + word.key.length - 1] + 1 };
      const literal = article.passages[i].text.slice(word.start, word.end);
      if (rendered.startsWith(literal, span.start)) span.end = span.start + literal.length;
      spans.set(word, span);
      const sentence = spans.get(word.sentence);
      if (sentence) sentence.end = span.end;
      else spans.set(word.sentence, { ...span });
    });
  }
  for (const [key, span] of spans) {
    if ("passage" in key) continue;
    while (/[。！？!?；;，,.:：”’」』）)"']/.test(rendered[span.end] ?? "")) span.end++;
  }
  return spans;
}
