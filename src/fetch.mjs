#!/usr/bin/env node
// Pulls open roles straight from company career portals (Greenhouse, Lever, Ashby,
// SmartRecruiters, Amazon) plus LinkedIn's and Wellfound's public job search, keeps the software-engineer roles in your locations,
// scores each against profile.json, and writes public/jobs.js for the page.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { loadPublished } from "./published.mjs";

const root = new URL(".", import.meta.url);
// `--cloud` (GitHub Actions, every 2 hours): only the companies' own job boards. LinkedIn, Wellfound and Gmail stay on
// the Mac; the roles they found are carried over from the list already on the site.
const CLOUD = process.argv.includes("--cloud");
const { alertJobs, hasToken } = CLOUD ? { hasToken: async () => false } : await import("./gmail.mjs");
const profile = JSON.parse(process.env.JOB_RADAR_PROFILE || await readFile(new URL("profile.json", root)));
const companies = JSON.parse(await readFile(new URL("companies.json", root)));
const seenFile = new URL("data/seen.json", root);
const seen = JSON.parse(await readFile(seenFile).catch(() => "{}"));
// what the site shows now: when each role was first seen, whichever machine saw it
const published = await loadPublished(process.env.JOB_RADAR_PUBLISHED ?? `${process.env.HOME}/Documents/Code/job-radar-pages/jobs-data.js`);
for (const [k, v] of Object.entries(published?.seen ?? {})) if (!seen[k] || v < seen[k]) seen[k] = v;

const UA = "job-radar/1.0 (personal job search)";
const now = new Date();
const [sy, sm] = profile.careerStart.split("-").map(Number);
const myYears = Math.round(((now.getFullYear() - sy) * 12 + (now.getMonth() + 1 - sm)) / 1.2) / 10;

const titleIn = new RegExp(profile.titleInclude, "i");
const titleOut = new RegExp(profile.titleExclude, "i");
const locRe = new RegExp(profile.locations.join("|"), "i");
// whole words only, so "oci" no longer matches "associate"
const word = (re) => new RegExp(`(?<![a-z0-9])(?:${re})(?![a-z0-9+#])`, "i");
const skills = Object.entries(profile.skills).map(([k, [w, re]]) => [k, word(re), w]);
const missingSkills = Object.entries(profile.notOnResume).map(([k, re]) => [k, k === "Go" /* also an everyday word: needs its capital and a list or job context */ ? /(?<![A-Za-z0-9])(?:[Gg]olang|GoLang|Go(?=\s*[,/)]|\s+(?:programming|language|developer|engineer|or\s+(?:Java|Python|Rust))))/ : word(re)]);
const maxSkill = skills.reduce((s, [, , w]) => s + w, 0);

// ---------- helpers ----------
async function get(url, opts = {}, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, headers: { "user-agent": UA, accept: "application/json", ...opts.headers }, signal: AbortSignal.timeout(30000) });
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      if (!r.ok) return null;
      return await r.json();
    } catch (e) {
      if (i === tries - 1) { console.warn(`  ! ${url.slice(0, 90)} — ${e.message}`); return null; }
      await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
    }
  }
}
// HTML pages (LinkedIn, Wellfound). A 429/403 means the site wants us to back off: every later
// request to that host in this run is skipped instead of retried.
const blocked = new Set();
async function getText(url) {
  const host = new URL(url).host;
  if (blocked.has(host)) return null;
  try {
    const r = await fetch(url, { headers: { "user-agent": `Mozilla/5.0 (Macintosh) ${UA}`, accept: "text/html" }, signal: AbortSignal.timeout(30000) });
    if (r.status === 429 || r.status === 403 || r.status === 999) {
      blocked.add(host); console.warn(`  ! ${host} asked us to slow down (HTTP ${r.status}); skipping it for the rest of this run`); return null;
    }
    if (!r.ok) { console.warn(`  ! ${url.slice(0, 90)} — HTTP ${r.status}`); return null; }
    return await r.text();
  } catch (e) { console.warn(`  ! ${url.slice(0, 90)} — ${e.message}`); return null; }
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}
const decode = (s = "") => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
const strip = (html = "") => decode(decode(html)).replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const titleOk = (t) => titleIn.test(t) && !titleOut.test(t);
const locOk = (loc, remote) => locRe.test(loc) || (profile.allowRemoteAnywhere && remote);

// ---------- sources ----------
// Each returns [{company, title, location, url, posted, remote, text}] with text loaded
// only for roles that passed the title + location filters.
const sources = {
  async greenhouse(token, name) {
    const j = await get(`https://boards-api.greenhouse.io/v1/boards/${token}/jobs?content=true`);
    return (j?.jobs ?? []).map((x) => ({
      company: name, title: x.title, location: x.location?.name ?? "", url: x.absolute_url,
      posted: x.first_published || x.updated_at, remote: /remote/i.test(x.location?.name), text: strip(x.content),
    }));
  },
  async lever(token, name) {
    const j = await get(`https://api.lever.co/v0/postings/${token}?mode=json`);
    return (Array.isArray(j) ? j : []).map((x) => ({
      company: name, title: x.text, url: x.hostedUrl, posted: new Date(x.createdAt).toISOString(),
      location: [x.categories?.location, ...(x.categories?.allLocations ?? [])].filter(Boolean).join(" · "),
      remote: x.workplaceType === "remote",
      text: [x.descriptionPlain, ...(x.lists ?? []).map((l) => `${l.text} ${strip(l.content)}`), x.additionalPlain].join(" "),
    }));
  },
  async ashby(token, name) {
    const j = await get(`https://api.ashbyhq.com/posting-api/job-board/${token}`);
    return (j?.jobs ?? []).filter((x) => x.isListed !== false).map((x) => ({
      company: name, title: x.title, url: x.jobUrl, posted: x.publishedAt, remote: !!x.isRemote,
      location: [x.location, ...(x.secondaryLocations ?? []).map((s) => s.location), x.address?.postalAddress?.addressCountry].filter(Boolean).join(" · "),
      text: x.descriptionPlain ?? strip(x.descriptionHtml),
    }));
  },
  async smartrecruiters(token, name) {
    const list = [];
    for (let off = 0; off < 1000; off += 100) {
      const j = await get(`https://api.smartrecruiters.com/v1/companies/${token}/postings?country=in&limit=100&offset=${off}`);
      list.push(...(j?.content ?? []));
      if (!j || off + 100 >= j.totalFound) break;
    }
    const keep = list.filter((x) => titleOk(x.name));
    return pool(keep, 4, async (x) => {
      const d = await get(`https://api.smartrecruiters.com/v1/companies/${token}/postings/${x.id}`);
      const sec = d?.jobAd?.sections ?? {};
      return {
        company: name, title: x.name, posted: x.releasedDate, remote: !!x.location?.remote,
        location: [x.location?.city, x.location?.region, "India"].filter(Boolean).join(", "),
        url: d?.postingUrl || `https://jobs.smartrecruiters.com/${token}/${x.id}`,
        text: strip(Object.values(sec).map((s) => s?.text ?? "").join(" ")),
      };
    });
  },
  // LinkedIn's logged-out job search. Kept small and slow on purpose: a few searches,
  // one request at a time, and descriptions only for roles that pass the filters.
  async linkedin({ queries, locations, pastDays = 7, pages = 4, maxDetails = 80 }) {
    const byId = new Map();
    for (const q of queries) for (const loc of locations) {
      for (let p = 0; p < pages; p++) {
        const html = await getText(`https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(q)}&location=${encodeURIComponent(loc)}&f_TPR=r${pastDays * 86400}&start=${p * 10}`);
        if (!html) break;
        const cards = html.split(/<li>/).slice(1);
        for (const c of cards) {
          const id = c.match(/jobPosting:(\d+)/)?.[1];
          if (!id || byId.has(id)) continue;
          const pick = (cls) => strip(c.match(new RegExp(`class="${cls}[^"]*"[^>]*>([\\s\\S]*?)</(?:h3|h4|span)>`))?.[1] ?? "");
          byId.set(id, {
            id, title: pick("base-search-card__title"), company: pick("base-search-card__subtitle"),
            location: pick("job-search-card__location"), posted: c.match(/datetime="([^"]+)"/)?.[1] ?? null,
            // only a real company logo; LinkedIn's grey placeholder lives on static.licdn.com
            logo: c.match(/data-delayed-url="(https:\/\/media\.licdn\.com\/[^"]*company-logo[^"]*)"/)?.[1]?.replace(/&amp;/g, "&") ?? null,
          });
        }
        if (cards.length < 10) break;
        await sleep(3000);
      }
    }
    const keep = [...byId.values()].filter((x) => x.title && titleOk(x.title) && locOk(x.location, /remote/i.test(x.location))).slice(0, maxDetails);
    const out = [];
    for (const x of keep) {
      const html = blocked.has("www.linkedin.com") ? null : await getText(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${x.id}`);
      const text = strip(html?.match(/class="description__text[^"]*"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "");
      out.push({ ...x, via: "LinkedIn", remote: /remote/i.test(x.location), url: `https://www.linkedin.com/jobs/view/${x.id}/`, text });
      if (html) await sleep(2500);
    }
    return out;
  },
  // Wellfound's public role/location pages carry their results as an Apollo cache in the HTML.
  // There is no description there, so years asked come from yearsExperienceMin.
  async wellfound({ roles, cities }) {
    const byId = new Map(), firms = new Map();
    const objects = (html, type) => {
      const out = [];
      for (const m of html.matchAll(new RegExp(`"${type}:(\\d+)":\\{`, "g"))) {
        let i = m.index + m[0].length - 1, depth = 0, inStr = false;
        for (let k = i; k < html.length; k++) {
          const ch = html[k];
          if (inStr) { if (ch === "\\") k++; else if (ch === '"') inStr = false; continue; }
          if (ch === '"') inStr = true; else if (ch === "{") depth++;
          else if (ch === "}" && --depth === 0) { try { out.push(JSON.parse(html.slice(i, k + 1))); } catch {} break; }
        }
      }
      return out;
    };
    for (const role of roles) for (const city of cities) {
      const html = await getText(`https://wellfound.com/role/l/${role}/${city}`);
      if (!html) continue;
      for (const f of objects(html, "StartupResult")) for (const r of f.highlightedJobListings ?? []) firms.set(r.__ref?.split(":")[1], f);
      for (const j of objects(html, "JobListingSearchResult")) byId.set(j.id, j);
      await sleep(2000);
    }
    return [...byId.values()].map((j) => {
      const f = firms.get(j.id) ?? {};
      const yrs = j.yearsExperienceMin ? `${j.yearsExperienceMin}${j.yearsExperienceMax ? `-${j.yearsExperienceMax}` : "+"} years. ` : "";
      return {
        company: f.name ?? "Startup", title: j.title?.trim() ?? "", via: "Wellfound", logo: f.logoUrl ?? null,
        location: [...new Set(j.locationNames ?? [])].join(" · ") || (j.remote ? "Remote" : ""),
        remote: !!j.remote, posted: j.liveStartAt ? new Date(j.liveStartAt * 1000).toISOString() : null,
        url: `https://wellfound.com/jobs/${j.id}-${j.slug ?? "job"}`,
        text: `${yrs}${f.highConcept ?? ""} ${j.compensation ?? ""} ${j.primaryRoleTitle ?? ""}`,
      };
    });
  },
  async amazon({ queries }) {
    const byId = new Map();
    for (const q of queries) {
      for (let off = 0; off < 600; off += 100) {
        const j = await get(`https://www.amazon.jobs/en/search.json?base_query=${encodeURIComponent(q)}&country%5B%5D=IND&result_limit=100&offset=${off}&sort=recent`);
        for (const x of j?.jobs ?? []) byId.set(x.id_icims, x);
        if (!j?.jobs?.length || off + 100 >= j.hits) break;
      }
    }
    return [...byId.values()].map((x) => ({
      company: "Amazon", title: x.title, location: x.normalized_location || x.location, remote: false,
      url: `https://www.amazon.jobs${x.job_path}`, posted: new Date(x.posted_date).toISOString(),
      text: strip(`${x.description} ${x.basic_qualifications} ${x.preferred_qualifications}`),
    }));
  },
};

// ---------- scoring ----------
// Every "N years" that is about experience, ignoring wish lists ("preferred", "nice to have") and company history.
// Requirements add up ("3+ years of Java, 2+ years of design"), so the highest one is what they really ask.
function experience(text) {
  const must = text.split(/preferred qualifications|preferred skills|nice[- ]to[- ]haves?|good to have|bonus points|(?:it'?s )?a plus if|preferred:/i)[0];
  const read = (t) => {
    let best = null, plain = null;
    const re = /(\d{1,2})(?:\.\d)?\s*(?:\+|plus)?\s*(?:(?:-|–|—|to)\s*(\d{1,2})(?:\.\d)?)?\s*\+?\s*(?:years?|yrs?)\b/gi;
    for (const m of t.matchAll(re)) {
      const lo = +m[1], hi = m[2] ? +m[2] : null;
      if (lo > 15 || (lo === 0 && !hi) || (hi && hi < lo)) continue;
      const before = t.slice(Math.max(0, m.index - 45), m.index), after = t.slice(m.index + m[0].length, m.index + m[0].length + 90);
      if (/\b(?:last|past|previous|founded|over the|in just|within|next|for (?:over|more than)|every|first)\s*(?:about\s*)?$/i.test(before) || /^\s*(?:ago|old|in (?:business|a row)|of (?:innovation|history|growth))/i.test(after)) continue;
      const hit = { min: lo, max: hi };
      if (/experience|exp\b|hands[- ]on|expertise|track record/i.test(after) || /experience|require|qualification|minimum|at least/i.test(before)) { if (!best || lo > best.min) best = hit; }
      else plain ??= hit;
    }
    return best ?? plain;
  };
  return read(must) ?? null;
}
function level(title) {
  if (/\b(senior|sr\.?|expert)\b|\b(iii|iv|3|4)\b|(?:sde|mts|swe)[- ]?[34]\b/i.test(title)) return "senior";
  if (/\b(ii|2)\b|sde[- ]?2|mts[- ]?2/i.test(title)) return "mid";
  if (/\b(i|1)\b|(?:sde|mts|swe)[- ]?1\b|associate|junior|jr\.?|entry/i.test(title)) return "junior";
  return "unspecified";
}
// Older postings are more often filled or forgotten. No date on the posting: count from the day it was first seen.
function agePoints(job, firstSeen) {
  const days = (now - new Date(job.posted || firstSeen || now)) / 864e5;
  return days <= 7 ? 5 : days <= 14 ? 3 : days <= 30 ? 0 : days <= 60 ? -8 : days <= 90 ? -15 : days <= 180 ? -30 : -45;
}
function score(job) {
  const t = `${job.title} ${job.text}`;
  const matched = skills.filter(([, re]) => re.test(t)).sort((a, b) => b[2] - a[2]);
  const skillPts = matched.reduce((s, [, , w]) => s + w, 0);
  const exp = experience(job.text ?? "");
  const lvl = level(job.title);
  let fit = "unknown";
  if (exp) fit = exp.min <= myYears ? "fits" : exp.min <= myYears + profile.experienceSlackYears ? "stretch" : "over";
  else if (lvl === "mid" || lvl === "junior") fit = "fits";
  if (lvl === "senior" && fit !== "over") fit = "stretch"; // a senior title is a stretch even when the years look right

  const why = {
    skills: Math.round(Math.min(1, skillPts / (maxSkill * 0.32)) * 55), // up to 55
    experience: { fits: 25, unknown: 15, stretch: 10, over: -15 }[fit], // up to 25
    level: { mid: 12, unspecified: 7, junior: 4, senior: -8 }[lvl], // up to 12
    role: /backend|back-end|distributed|platform|infrastructure|java|microservice/i.test(job.title) ? 3 : 0,
  };
  return { base: why.skills + why.experience + why.level + why.role, why, skills: matched.map(([k]) => k),
    missing: missingSkills.filter(([, re]) => re.test(t)).map(([k]) => k), exp, fit, level: lvl };
}
// the age part is worked out again on every run, also for roles carried over
function finish(j) {
  j.why.age = agePoints(j, j.firstSeen);
  j.score = Math.max(0, Math.min(100, j.base + j.why.age));
  return j;
}

// ---------- run ----------
const tasks = [];
for (const [kind, map] of Object.entries(companies)) {
  if (CLOUD && (kind === "linkedin" || kind === "wellfound")) continue;
  if (kind === "amazon") tasks.push(["Amazon", () => sources.amazon(map)]);
  else if (kind === "linkedin") tasks.push(["LinkedIn", () => sources.linkedin(map)]);
  else if (kind === "wellfound") tasks.push(["Wellfound", () => sources.wellfound(map)]);
  else for (const [token, name] of Object.entries(map)) tasks.push([name, () => sources[kind](token, name)]);
}
// Job-alert emails (Naukri, Instahyre, LinkedIn, Wellfound) from Gmail, once `node gmail.mjs auth` has run.
if (await hasToken()) tasks.push(["Job alerts (Gmail)", async () => {
  let r;
  try { r = await alertJobs({ days: 7, cacheFile: new URL("data/gmail-cache.json", root) }); }
  catch (e) {
    // The Google app stays in "Testing", so its sign-in lapses every 7 days: say so instead of failing quietly.
    if (process.argv.includes("--notify") && /expired|revoked|invalid_grant/i.test(e.message)) {
      const { execFileSync } = await import("node:child_process");
      try { execFileSync("osascript", ["-e", 'display notification "Run: cd ~/Documents/Code/job-radar && npm run gmail:auth" with title "Job Radar: Gmail sign-in expired"']); } catch {}
    }
    throw e;
  }
  const { jobs, messages, counts } = r;
  console.log(`  Gmail: ${messages} alert emails → ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(", ") || "no roles"}`);
  return jobs;
}]);
else if (!CLOUD) console.log("  (Gmail job alerts off: run `node gmail.mjs auth` to turn them on)");
console.log(`Fetching ${tasks.length} career portals… (you have ~${myYears} yrs experience)`);
const stats = [];
const results = await pool(tasks, 6, async ([name, fn]) => {
  const all = (await fn().catch((e) => (console.warn(`  ! ${name}: ${e.message}`), []))) ?? [];
  const kept = all.filter((j) => j && titleOk(j.title) && locOk(j.location, j.remote));
  stats.push({ company: name, total: all.length, kept: kept.length, ok: all.length > 0 });
  console.log(`  ${name.padEnd(16)} ${String(all.length).padStart(4)} roles → ${kept.length} match`);
  return kept.map((j) => ({ ...j, src: name }));
});

const runAt = now.toISOString();
const dedupe = new Map();
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const direct = new Set(results.flat().filter((j) => !j.via).map((j) => `${norm(j.company)}|${norm(j.title)}`));
const urls = new Set();
for (const j of results.flat()) {
  if (j.via && direct.has(`${norm(j.company)}|${norm(j.title)}`)) continue;
  if (urls.has(j.url)) continue; // the same LinkedIn/Wellfound role from search and from an alert email
  urls.add(j.url);
  j.location = [...new Set(j.location.split(/\s*·\s*/))].join(" · ");
  const k = `${j.company}|${j.title.trim().toLowerCase()}|${j.location.toLowerCase()}`;
  const prev = dedupe.get(k);
  if (prev) prev.openings = (prev.openings ?? 1) + 1; else dedupe.set(k, j);
}
const listed = [...dedupe.values()].map((j) => {
  const key = j.url;
  seen[key] ??= runAt;
  return finish({
    id: Buffer.from(key).toString("base64url").slice(-16),
    company: j.company, title: j.title.trim(), location: j.location, url: j.url, remote: j.remote, via: j.via ?? null, src: j.src, checked: runAt,
    posted: j.posted ? new Date(j.posted).toISOString() : null, firstSeen: seen[key], openings: j.openings ?? 1, ...score(j),
    // a short excerpt of the posting for the detail pane
    logo: j.logo ?? null,
    summary: (j.text ?? "").replace(/\s+/g, " ").trim().slice(0, 900),
  });
});
// Carried over from the site: roles whose source wasn't checked this run (LinkedIn, Wellfound and Gmail in the cloud) or
// didn't answer. They drop out a week after they were last confirmed.
const answered = new Set(stats.filter((s) => s.ok).map((s) => s.company));
const have = new Set(listed.flatMap((j) => [j.url, `${norm(j.company)}|${norm(j.title)}`]));
const carried = (published?.jobs ?? []).filter((j) => j.base != null && j.src && !answered.has(j.src) && now - new Date(j.checked) < 7 * 864e5
  && !have.has(j.url) && !(j.via && have.has(`${norm(j.company)}|${norm(j.title)}`))).map(finish);
if (carried.length) console.log(`  carried over ${carried.length} roles from the last list`);
for (const s of published?.stats ?? []) if (!stats.some((x) => x.company === s.company) && carried.some((j) => j.src === s.company)) stats.push({ ...s, kept: carried.filter((j) => j.src === s.company).length });
const jobs = [...listed, ...carried].filter((j) => j.fit !== "over" || j.score >= 40).sort((a, b) => b.score - a.score);
if (!answered.size) { console.error("No source answered: keeping the last list"); process.exit(1); }

// forget jobs not seen in ~60 days so seen.json doesn't grow forever
const live = new Set(jobs.map((j) => j.url));
for (const [k, v] of Object.entries(seen)) if (!live.has(k) && now - new Date(v) > 60 * 864e5) delete seen[k];

// the channel the page's "Search now" button uses (listen.mjs on the Mac); a cloud run passes on the one it finds
const signal = (await readFile(`${process.env.HOME}/.config/job-radar/search-signal`, "utf8").catch(() => "")).trim() || published?.signal || null;
const payload = { generatedAt: runAt, myYears, signal, stats: stats.sort((a, b) => b.kept - a.kept), jobs, seen };
await mkdir(new URL("public/", root), { recursive: true });
await mkdir(new URL("data/", root), { recursive: true });
await writeFile(new URL("public/jobs.js", root), `window.JOB_DATA = ${JSON.stringify(payload)};\n`);
await writeFile(seenFile, JSON.stringify(seen));
const fresh = jobs.filter((j) => j.firstSeen === runAt).length;
console.log(`\n${jobs.length} matching roles (${fresh} new this run) → public/jobs.js`);

// `--notify` (the Mac's launchd job): one notification a day, only for strong roles that appeared since the last one.
if (process.argv.includes("--notify")) {
  const alertFile = new URL("data/alert.json", root);
  const last = JSON.parse(await readFile(alertFile, "utf8").catch(() => "null")) ?? { at: new Date(now - 864e5).toISOString() };
  const day = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const strong = jobs.filter((j) => j.firstSeen > last.at && j.score >= 60 && j.fit !== "over" && (!j.posted || now - new Date(j.posted) < 30 * 864e5));
  const hour = +now.toLocaleString("en-GB", { hour: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });
  if (strong.length && day(last.at) !== day(now) && hour >= 9) {
    const { execFileSync } = await import("node:child_process");
    const q = (s) => JSON.stringify(s.replace(/["\\]/g, ""));
    const top = strong[0];
    try {
      execFileSync("osascript", ["-e", `display notification ${q(`Top: ${top.title}, ${top.company} (${top.score})`)} with title ${q(`Job Radar: ${strong.length} strong new match${strong.length > 1 ? "es" : ""}`)}`]);
      await writeFile(alertFile, JSON.stringify({ at: runAt }));
    } catch (e) { console.warn(`  ! notification failed: ${e.message}`); }
  }
}
