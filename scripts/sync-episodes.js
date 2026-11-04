// ============================================================================
// Ask Haviv Anything index: daily RSS sync
//
// 1. Adds any new numbered episodes to RAW_EPISODES in index.html
// 2. Rewrites episode-meta.json: publish date, length and cleaned description for
//    every numbered episode, the feed's unnumbered bonus items, and "collabs"
//    (Haviv's appearances on other shows, from the channel's Collabs playlist)
//
// Run from the repo root:
//   node scripts/sync-episodes.js                        (fetches the live feeds)
//   node scripts/sync-episodes.js --rss-file feed.xml    (saved podcast feed)
//   node scripts/sync-episodes.js --collabs-file pl.xml  (saved playlist feed)
//
// Used by .github/workflows/update-episodes.yml. No dependencies beyond Node.
// ============================================================================
const fs = require("fs");
const https = require("https");

const RSS_URL = "https://anchor.fm/s/100cf5c64/podcast/rss";
const INDEX_PATH = "index.html";
const META_PATH = "episode-meta.json";
const DETAILS_MAX_CHARS = 1100;
// The Ask Haviv Anything channel's "Collabs" playlist. Its feed lists only the 15
// most recent videos, so collabs seen on earlier runs are kept, not replaced.
const COLLABS_PLAYLIST_ID = "PLGy7UzKsFiEg";
const COLLABS_FEED_URL = `https://www.youtube.com/feeds/videos.xml?playlist_id=${COLLABS_PLAYLIST_ID}`;

// Sentences that are promotion, sponsorship or housekeeping, not episode content.
// Filtering is per sentence because some descriptions mix promo and content in one
// paragraph. Each line covers a pattern seen in the real feed.
const PROMO_PATTERNS = [
  /patreon|substack|buy ?me ?a ?coffee|buymeacoffee/i,
  /\bmerch\b|shop\.askhaviv|shirts|\bmugs?\b|\bhats?\b/i,
  /instagram|tiktok|our youtube channel|subscribe/i,
  /sponsor|dedicat|in honou?r of|in memory of|thank you to/i,
  /email us|@askhavivanything\.com/i,
  /amazon\.|available (on|at|from|wherever)/i,
  /helps us keep the lights on|musical intro|welcome to our new short-form/i,
  /there you can ask the questions|monthly livestream/i,
  // Recurring Technion ad read (episodes 133, 141, 150, 156), which never says "sponsor"
  /technion|startup nation|ats\.org|^join us\.?$|^israel\.$|^engineered by|^ideas into industries/i,
  // Partner plugs and event ads (episodes 11, 12, 46)
  /\bsapir\b|sapirjournal|92ny|sent to you absolutely free|go follow|will debate the topic/i,
  /^a podcast by haviv/i,
  /please use the link|it helps the podcast|free annual subscription|print publication is|every issue is devoted/i
];
// Extra boilerplate found only in other shows' YouTube descriptions (credits,
// social links, chapter lists). Not applied to podcast notes, where sentences with
// links are often real content ("His travelogue can be read here: ...").
const COLLAB_BOILERPLATE = [
  /follow us|listen live|twitter|facebook|x\.com\/|get more of|full episodes on|watch the full|chapters:|https?:\/\//i,
  /producer|editor:|director:|get extra episodes|ad-free|subscribe/i
];
// Whole paragraphs that are housekeeping notes (e.g. apologies for video problems)
const HOUSEKEEPING_PARAGRAPH = /^a note from/i;

function fetchText(url, headers = { "User-Agent": "aha-index-rss-sync" }) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(fetchText(res.headers.location, headers));
      }
      if (res.statusCode !== 200) return reject(new Error(`RSS fetch failed: HTTP ${res.statusCode}`));
      let data = "";
      res.setEncoding("utf8");
      res.on("data", chunk => (data += chunk));
      res.on("end", () => resolve(data));
    }).on("error", reject);
  });
}

function decodeEntities(str) {
  return str
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

function stripCdata(str) {
  return (str || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

function tagText(item, tag) {
  const m = item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
  return m ? stripCdata(m[1]) : "";
}

// Description HTML -> clean content paragraphs, promo sentences and separators removed.
// extraPatterns adds source-specific sentence filters (see COLLAB_BOILERPLATE).
function contentParagraphs(descriptionHtml, extraPatterns = []) {
  const patterns = [...PROMO_PATTERNS, ...extraPatterns];
  return stripCdata(descriptionHtml)
    .split(/<\/p>|<br\s*\/?>/i)
    .map(p => decodeEntities(p.replace(/<[^>]+>/g, " "))
      .replace(/[⁠​]/g, "")
      .replace(/\s+/g, " ")
      // Recording notes on bonus items: "Recorded Thursday, February 20th",
      // "*Recorded Saturday night, February 8, 2025*"
      .replace(/\*?\s*Recorded\s+(?:on\s+)?(?:Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day[^*.]*?(?:\d{4}|\d{1,2}(?:st|nd|rd|th))\b\*?\s*/gi, "")
      // "--" before a capital is a section break ("...).--Welcome"); mid-sentence it is a dash
      .replace(/\s*-{2,}\s*(?=[A-Z“"])/g, " ")
      .replace(/\s*-{2,}\s*/g, ", ")
      // Restore missing spaces like "the end.Next sentence" (lowercase before the
      // full stop, so abbreviations such as "U.S" are left alone). A straight quote
      // after the full stop is a closing quote ('October 7."'), so it is not matched.
      .replace(/([a-z0-9)"'”’][.?!])([A-Z“])/g, "$1 $2")
      .replace(/^[\s,–—-]+/, "")
      .trim())
    .filter(p => p && !HOUSEKEEPING_PARAGRAPH.test(p))
    .map(p => p
      // Sentence ends may carry a closing quote or bracket: 'a rich country." If you...'
      .split(/(?<=[.?!]["”’)]?)\s+(?=[A-Z“"(])/)
      .filter(s => !patterns.some(rx => rx.test(s)))
      .join(" ")
      .replace(/^(?:Episode\s*)?\d+\s*:\s*/i, "")
      .trim())
    .filter(p => p.length > 0);
}

// Keep whole paragraphs up to DETAILS_MAX_CHARS (always at least the first one)
function detailsFrom(paragraphs) {
  const out = [];
  let total = 0;
  for (const p of paragraphs) {
    if (out.length && total + p.length > DETAILS_MAX_CHARS) break;
    out.push(p);
    total += p.length;
  }
  return out;
}

// First one or two sentences of the first content paragraph, for new card summaries
function summaryFrom(paragraphs) {
  if (!paragraphs.length) return "New episode of Ask Haviv Anything.";
  const sentences = paragraphs[0].split(/(?<=[.?!])\s+/);
  let summary = sentences[0];
  if (sentences[1] && summary.length + sentences[1].length < 320) summary += " " + sentences[1];
  return summary;
}

// itunes:duration comes as "HH:MM:SS", "MM:SS" or plain seconds
function durationMinutes(raw) {
  const v = (raw || "").trim();
  if (!v) return null;
  const parts = v.split(":").map(Number);
  if (parts.some(Number.isNaN)) return null;
  const seconds = parts.length === 1 ? parts[0] : parts.reduce((acc, n) => acc * 60 + n, 0);
  return Math.max(1, Math.round(seconds / 60));
}

function isoDate(pubDate) {
  const d = new Date(pubDate);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function extractTags(title, summary) {
  const combined = `${title} ${summary}`;
  const tags = new Set();

  // Guest name if the title includes "with [Guest Name]"
  const guestMatch = title.match(/\bwith\s+(?:Prof\.|Dr\.|Rabbi|Amb\.|Rep\.)?\s*([A-Z][a-zA-Z\-]+(?:\s+[A-Z][a-zA-Z\-]+){1,2})/);
  if (guestMatch) tags.add(guestMatch[1].trim());

  const keywordRules = [
    [/gaza/i, "Gaza War"],
    [/hamas/i, "Hamas"],
    [/hostage/i, "Hostage Negotiations"],
    [/iran|tehran|ayatollah|irgc/i, "Iran"],
    [/hezbollah|lebanon/i, "Hezbollah"],
    [/netanyahu/i, "Benjamin Netanyahu"],
    [/election|coalition|knesset/i, "2026 Elections"],
    [/haredi|ultra-orthodox|draft|conscription/i, "Haredi Integration"],
    [/trump|biden|white house|america|democrat|republican/i, "US-Israel Relations"],
    [/antisemit|diaspora|campus/i, "Antisemitism"],
    [/zionis/i, "Zionism"],
    [/passover|seder|exodus/i, "Passover"],
    [/judicial|supreme court/i, "Judicial Reform"],
    [/syria|joulani/i, "Syria"],
    [/turkey|erdogan/i, "Turkey"],
    [/qatar|doha/i, "Qatar"],
    [/egypt/i, "Egypt"],
    [/unrwa|united nations|\bun\b/i, "United Nations"]
  ];
  for (const [regex, label] of keywordRules) {
    if (regex.test(combined) && tags.size < 4) tags.add(label);
  }
  if (tags.size === 0) tags.add("Israeli History & Politics");
  return Array.from(tags).slice(0, 4);
}

// Returns numbered episodes and unnumbered bonus items ("Extra:", "Bonus episode:",
// "Comment:") separately. Bonus items get a stable id from their publish date.
function parseFeed(xml) {
  const episodes = [];
  const bonus = [];
  for (const item of xml.split("<item>").slice(1)) {
    const fullTitle = decodeEntities(tagText(item, "title")).replace(/\s+/g, " ").trim();
    const common = {
      link: decodeEntities(tagText(item, "link")).trim() || null,
      date: isoDate(tagText(item, "pubDate")),
      minutes: durationMinutes(tagText(item, "itunes:duration")),
      paragraphs: contentParagraphs(tagText(item, "description"))
    };
    const numMatch = fullTitle.match(/^(?:Episode\s*)?(\d+)\s*[:\-–]\s*(.+)$/i);
    if (numMatch) {
      episodes.push({ ep: Number(numMatch[1]), title: numMatch[2].trim(), ...common });
    } else if (common.date) {
      // Drop the "Extra:" / "Bonus episode:" prefix; the site shows a Bonus badge instead
      const title = fullTitle.replace(/^(?:bonus episode|bonus|extra episode|extra|comment)\s*:\s*/i, "").trim();
      bonus.push({ id: `bonus-${common.date}`, title, ...common });
    }
  }
  return { episodes, bonus };
}

function addNewEpisodes(html, feedEpisodes) {
  const existing = new Set();
  const epRegex = /\[\s*(\d+)\s*,\s*"/g;
  let m;
  while ((m = epRegex.exec(html)) !== null) existing.add(Number(m[1]));

  const newEntries = feedEpisodes
    .filter(e => !existing.has(e.ep))
    .sort((a, b) => b.ep - a.ep)
    .map(e => {
      const summary = summaryFrom(e.paragraphs);
      const tags = extractTags(e.title, summary);
      return e.link ? [e.ep, e.title, summary, tags, e.link] : [e.ep, e.title, summary, tags];
    });
  if (!newEntries.length) return { html, added: [] };

  const marker = "const RAW_EPISODES = [";
  if (!html.includes(marker)) throw new Error("Could not find RAW_EPISODES marker in index.html");
  const eol = html.includes("\r\n") ? "\r\n" : "\n"; // keep the file's own line endings
  const lines = newEntries.map(e => `      ${JSON.stringify(e)},`).join(eol);
  return { html: html.replace(marker, `${marker}${eol}${lines}`), added: newEntries.map(e => e[0]) };
}

// ---------------------------------------------------------------------------
// Collabs playlist (YouTube Atom feed)
// ---------------------------------------------------------------------------

// Other shows put the guest's name in the title in many ways; the card already
// says it is Haviv, so drop the name from the title
function cleanCollabTitle(title) {
  return title
    .replace(/\s*\|\s*feat\.?\s*Haviv Rettig Gur\s*/i, " ")
    .replace(/\s*\(feat\.?\s*Haviv Rettig Gur\)\s*/i, " ")
    .replace(/\s*[|\-–—]\s*Haviv Rettig Gur\s*$/i, "")
    .replace(/,?\s*with Haviv Rettig Gur\s*$/i, "")
    .replace(/^Haviv Rettig Gur:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseCollabsFeed(xml) {
  return xml.split("<entry>").slice(1).map(entry => {
    const videoId = (entry.match(/<yt:videoId>([^<]+)/) || [])[1];
    const rawTitle = decodeEntities((entry.match(/<title>([^<]*)/) || [])[1] || "");
    const show = decodeEntities((entry.match(/<author>\s*<name>([^<]*)/) || [])[1] || "").trim();
    const published = (entry.match(/<published>([^<]+)/) || [])[1] || "";
    // Plain-text description; blank lines separate paragraphs
    const description = decodeEntities((entry.match(/<media:description>([\s\S]*?)<\/media:description>/) || [])[1] || "");
    // Drop a first sentence that just repeats the title ("Why don't Palestinians have a state?")
    const norm = s => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const paragraphs = contentParagraphs(description.split(/\n\s*\n/).map(p => `<p>${p}</p>`).join(""), COLLAB_BOILERPLATE)
      .map(p => p.split(/(?<=[.?!])\s+/).filter(s => norm(s) !== norm(rawTitle)).join(" "))
      .filter(Boolean);
    return { videoId, rawTitle, show, date: published.slice(0, 10), paragraphs };
  }).filter(c => c.videoId && c.date);
}

// Length is not in the playlist feed; read it from the video page once and reuse it
async function videoMinutes(videoId) {
  try {
    const html = await fetchText(`https://www.youtube.com/watch?v=${videoId}`, {
      "User-Agent": "Mozilla/5.0", "Accept-Language": "en-US"
    });
    const m = html.match(/"lengthSeconds":"(\d+)"/);
    return m ? Math.max(1, Math.round(Number(m[1]) / 60)) : null;
  } catch (err) {
    return null; // Card simply shows no length
  }
}

async function buildCollabs(feedItems, previous) {
  const byId = new Map((previous || []).map(c => [c.id, c])); // keep collabs from earlier runs
  for (const item of feedItems) {
    const id = `yt-${item.videoId}`;
    const known = byId.get(id);
    const summary = item.paragraphs.length ? summaryFrom(item.paragraphs) : `Haviv joins ${item.show}.`;
    const title = cleanCollabTitle(item.rawTitle);
    byId.set(id, {
      id, show: item.show, title, date: item.date,
      minutes: (known && known.minutes) || await videoMinutes(item.videoId),
      url: `https://www.youtube.com/watch?v=${item.videoId}`,
      summary, tags: extractTags(title, summary)
    });
  }
  return [...byId.values()].sort((a, b) => b.date.localeCompare(a.date));
}

function buildMeta(feedEpisodes, bonusItems) {
  const episodes = {};
  for (const e of [...feedEpisodes].sort((a, b) => b.ep - a.ep)) {
    // link: the public episode page from the feed, used for sharing when the
    // index has no direct link of its own
    episodes[e.ep] = { date: e.date, minutes: e.minutes, link: e.link, details: detailsFrom(e.paragraphs) };
  }
  // Bonus items are not in RAW_EPISODES, so they carry their own summary and tags
  const bonus = [...bonusItems].sort((a, b) => b.date.localeCompare(a.date)).map(b => {
    const summary = summaryFrom(b.paragraphs);
    return {
      id: b.id, title: b.title, date: b.date, minutes: b.minutes, link: b.link,
      summary, tags: extractTags(b.title, summary), details: detailsFrom(b.paragraphs)
    };
  });
  return { source: RSS_URL, episode_count: feedEpisodes.length, episodes, bonus };
}

async function main() {
  const fileArg = process.argv.indexOf("--rss-file");
  const xml = fileArg > -1 ? fs.readFileSync(process.argv[fileArg + 1], "utf8") : await fetchText(RSS_URL);
  const { episodes: feedEpisodes, bonus: bonusItems } = parseFeed(xml);
  if (feedEpisodes.length < 100) throw new Error(`Only ${feedEpisodes.length} numbered episodes parsed; refusing to overwrite`);

  const { html, added } = addNewEpisodes(fs.readFileSync(INDEX_PATH, "utf8"), feedEpisodes);
  if (added.length) {
    fs.writeFileSync(INDEX_PATH, html, "utf8");
    console.log(`Added ${added.length} new episode(s) to index.html:`, added);
  } else {
    console.log("No new episodes for index.html.");
  }

  const meta = buildMeta(feedEpisodes, bonusItems);

  // Collabs: a failure here must never block the episode sync, so keep what we had
  let previous = [];
  try { previous = JSON.parse(fs.readFileSync(META_PATH, "utf8")).collabs || []; } catch (err) {}
  try {
    const collabsArg = process.argv.indexOf("--collabs-file");
    const collabsXml = collabsArg > -1
      ? fs.readFileSync(process.argv[collabsArg + 1], "utf8")
      : await fetchText(COLLABS_FEED_URL);
    meta.collabs = await buildCollabs(parseCollabsFeed(collabsXml), previous);
  } catch (err) {
    console.warn(`Collabs playlist not updated (${err.message}); keeping ${previous.length} known collabs.`);
    meta.collabs = previous;
  }

  // No timestamp in the file, so it only changes (and only gets committed) when a feed does
  fs.writeFileSync(META_PATH, JSON.stringify(meta, null, 1) + "\n", "utf8");
  console.log(`Wrote ${META_PATH}: ${feedEpisodes.length} episodes, ${bonusItems.length} bonus items, ${meta.collabs.length} collabs.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
