export interface WikiCarResult {
  title: string;
  url: string;
  summary: string;
  imageUrl: string | null;
  /** A few real photos of the model from Wikimedia Commons (includes imageUrl as the first one, when present). */
  photos: string[];
  engine: string | null;
  power: string | null;
  production: string | null;
  assembly: string | null;
}

interface WikiPage {
  title: string;
  extract?: string;
  original?: { source: string };
  revisions?: { slots: { main: { ["*"]: string } } }[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One retry on transient failures (network blip, momentary 5xx) — a single dropped request shouldn't turn into "not found" for the user. */
async function fetchJson(url: string): Promise<any> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "AutoZoneX-Telegram-Bot/1.0" } });
      if (!res.ok) throw new Error(`Wikipedia API ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt === 1) throw err;
      await sleep(300);
    }
  }
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Counts how many query tokens appear in the title, order-independent (handles "superfast 812" vs "812 Superfast"). */
function overlapScore(queryTokens: string[], title: string): number {
  const titleTokens = new Set(tokenize(title));
  let score = 0;
  for (const t of queryTokens) {
    if (titleTokens.has(t)) score += 1;
  }
  return score;
}

interface SearchCandidate {
  lang: "ru" | "en";
  title: string;
  score: number;
}

/** Fetches several search results and picks the one whose title best overlaps the query — not blindly the first hit. */
async function bestSearchCandidate(query: string, lang: "ru" | "en"): Promise<SearchCandidate | null> {
  const url = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
    query
  )}&format=json&srlimit=6&origin=*`;
  const data = await fetchJson(url);
  const hits: { title: string }[] = data?.query?.search ?? [];
  if (hits.length === 0) return null;

  const queryTokens = tokenize(query);
  let best = hits[0];
  let bestScore = overlapScore(queryTokens, hits[0].title);
  for (const hit of hits.slice(1)) {
    const score = overlapScore(queryTokens, hit.title);
    if (score > bestScore) {
      bestScore = score;
      best = hit;
    }
  }
  return { lang, title: best.title, score: bestScore };
}

/**
 * Reads a field value starting at `startIdx`, stopping at the next "|" or newline — but a "|" inside
 * a still-open [[link]] or {{template}} doesn't count (that's what previously truncated values like
 * "4,4 л [[Оппозитный двигатель|оппозитный]]" into a mangled, unclosed fragment).
 */
function scanFieldValue(text: string, startIdx: number): string {
  let i = startIdx;
  let squareDepth = 0;
  let curlyDepth = 0;
  let out = "";
  while (i < text.length) {
    const two = text.slice(i, i + 2);
    if (two === "[[") {
      squareDepth++;
      out += two;
      i += 2;
      continue;
    }
    if (two === "]]") {
      squareDepth = Math.max(0, squareDepth - 1);
      out += two;
      i += 2;
      continue;
    }
    if (two === "{{") {
      curlyDepth++;
      out += two;
      i += 2;
      continue;
    }
    if (two === "}}") {
      curlyDepth = Math.max(0, curlyDepth - 1);
      out += two;
      i += 2;
      continue;
    }
    const ch = text[i];
    if (ch === "\n") break;
    if (ch === "|" && squareDepth === 0 && curlyDepth === 0) break;
    out += ch;
    i++;
  }
  return out;
}

function extractInfoboxField(wikitext: string, fieldNames: string[]): string | null {
  for (const field of fieldNames) {
    const startRe = new RegExp(`\\|\\s*${field}\\s*=\\s*`, "i");
    const m = wikitext.match(startRe);
    if (!m || m.index === undefined) continue;

    let raw = scanFieldValue(wikitext, m.index + m[0].length).trim();
    if (!raw) continue;

    const templateCall = raw.match(/^\{\{([^{}|]+)((?:\|[^{}]*)*)\}\}$/);
    if (templateCall) {
      const args = templateCall[2]
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      // A simple range/value template (e.g. {{Годы автомобиля|2017|2023}}) is safe to flatten.
      // A template full of named key=value params is a nested sub-infobox — skip rather than dump raw junk.
      const looksLikeSubInfobox = args.some((a) => a.includes("=")) || args.length > 4;
      if (looksLikeSubInfobox) continue;
      raw = args.length > 0 ? args.join("–") : templateCall[1].trim();
    }

    const value = raw
      .replace(/\{\{[^{}]*\}\}/g, "") // strip any remaining simple nested templates
      .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, "$1") // [[link|text]] -> text
      .replace(/<[^>]+>/g, "") // strip html tags
      .replace(/'''?/g, "")
      .trim();
    if (value) return value;
  }
  return null;
}

function commonsFilePathUrl(fileTitle: string): string {
  const name = fileTitle.replace(/^File:/i, "").replace(/ /g, "_");
  return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(name)}`;
}

/** The same Commons file can appear as a direct upload.wikimedia.org URL or a Special:FilePath URL — compare by filename, not the full string. */
function commonsFileKey(url: string): string {
  const decoded = decodeURIComponent(url);
  const match = decoded.match(/([^/]+\.\w+)$/);
  return (match?.[1] ?? decoded).toLowerCase();
}

/** Broad file-namespace search on Wikimedia Commons — used to offer a few real photos when no specific year was given. */
async function fetchCommonsPhotos(query: string, max: number): Promise<string[]> {
  try {
    const url = `https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      query
    )}&srnamespace=6&format=json&srlimit=${max * 2}&origin=*`;
    const data = await fetchJson(url);
    const hits: { title: string }[] = data?.query?.search ?? [];
    const seen = new Set<string>();
    const urls: string[] = [];
    for (const hit of hits) {
      // Telegram's sendPhoto only accepts real raster images — skip SVG/PDF/GIF/video/etc.
      if (!/\.(jpe?g|png|webp)$/i.test(hit.title)) continue;
      const url = commonsFilePathUrl(hit.title);
      if (seen.has(url)) continue;
      seen.add(url);
      urls.push(url);
      if (urls.length >= max) break;
    }
    return urls;
  } catch {
    return [];
  }
}

function firstSentences(text: string, maxSentences: number, maxChars: number): string {
  const sentences = text.split(/(?<=[.!?])\s+/).slice(0, maxSentences);
  let out = sentences.join(" ").trim();
  if (out.length > maxChars) out = out.slice(0, maxChars).trim() + "…";
  return out;
}

async function fetchPage(title: string, lang: "ru" | "en"): Promise<WikiCarResult | null> {
  const url = `https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts|pageimages|revisions&exintro=1&explaintext=1&piprop=original&rvprop=content&rvslots=main&titles=${encodeURIComponent(
    title
  )}&format=json&origin=*`;
  const data = await fetchJson(url);
  const pages = data?.query?.pages;
  if (!pages) return null;
  const page = Object.values(pages)[0] as WikiPage | undefined;
  if (!page || !page.extract) return null;

  const wikitext = page.revisions?.[0]?.slots?.main?.["*"] ?? "";
  const imageUrl = page.original?.source ?? null;

  const commonsPhotos = await fetchCommonsPhotos(page.title, 4);
  const photos = imageUrl
    ? [imageUrl, ...commonsPhotos.filter((p) => commonsFileKey(p) !== commonsFileKey(imageUrl))].slice(0, 4)
    : commonsPhotos;

  return {
    title: page.title,
    url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, "_"))}`,
    summary: firstSentences(page.extract, 3, 500),
    imageUrl,
    photos,
    engine: extractInfoboxField(wikitext, ["engine", "двигатель"]),
    // Prefer an explicitly-labeled hp field — a bare "мощность"/"power" inside a nested engine
    // sub-template is often in kW, not hp, and showing it unitless would be misleading.
    power: (() => {
      const hp = extractInfoboxField(wikitext, ["мощность лс", "power hp"]);
      if (hp) return `${hp} л.с.`;
      return extractInfoboxField(wikitext, ["power", "мощность"]);
    })(),
    production: extractInfoboxField(wikitext, ["production", "годы производства", "производство"]),
    assembly: extractInfoboxField(wikitext, ["assembly", "сборка"]),
  };
}

/**
 * Best-effort live lookup across Russian and English Wikipedia. Picks whichever candidate's title
 * best overlaps the query's words (order-independent), rather than blindly trusting the top search
 * hit — that's what previously let something like "superfast 812" latch onto an unrelated article.
 * Returns null if nothing with genuine word overlap is found in either language.
 */
export async function searchWikiCar(query: string): Promise<WikiCarResult | null> {
  const candidates: SearchCandidate[] = [];
  for (const lang of ["ru", "en"] as const) {
    try {
      const found = await bestSearchCandidate(query, lang);
      if (found) candidates.push(found);
    } catch {
      // try the other language
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (best.score === 0) return null; // no real word overlap in either language — don't guess

  try {
    return await fetchPage(best.title, best.lang);
  } catch {
    return null;
  }
}
