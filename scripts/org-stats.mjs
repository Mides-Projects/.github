// Counts repos, commits and languages of the Mides GitHub organizations and draws
// one SVG card with the global total and the detail of each organization.
//
// Usage: node scripts/org-stats.mjs <out-dir>
// Env:   STATS_ORGS   comma-separated organizations (default: Mides-Projects,Mides-Games)
//        STATS_TOKEN_<ORG>  read-only token for that org, ORG upper-cased with non
//                           alphanumerics as "_" (STATS_TOKEN_MIDES_PROJECTS); falls
//                           back to STATS_TOKEN.
//
// Only aggregated numbers go into the card: private repository names never leave
// the script, because the card is served on the public organization profile.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const API = "https://api.github.com";
const ORGS = (process.env.STATS_ORGS || "Mides-Projects,Mides-Games")
  .split(",").map((s) => s.trim()).filter(Boolean);
const OUT = process.argv[2] || "site";

const now = new Date();
const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
const monthAgo = new Date(now.getTime() - 30 * 86400e3);

function tokenFor(org) {
  const key = "STATS_TOKEN_" + org.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  // GITHUB_TOKEN is not a fallback: it only sees public repositories and would
  // publish a card with a few repos as if it were the whole organization.
  const token = process.env[key] || process.env.STATS_TOKEN;
  if (!token) throw new Error(`no token for ${org}: set ${key} or STATS_TOKEN`);
  return token;
}

async function gh(token, path, { raw = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(API + path, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "mides-org-stats",
      },
    });
    if ((res.status === 403 || res.status === 429 || res.status >= 500) && attempt < 4) {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    if (raw) return res;
    if (!res.ok) throw new Error(`${res.status} ${path}: ${await res.text()}`);
    return res.json();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function paginate(token, path) {
  const all = [];
  for (let page = 1; ; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const items = await gh(token, `${path}${sep}per_page=100&page=${page}`);
    all.push(...items);
    if (items.length < 100) return all;
  }
}

// Number of commits on a branch, read from the last page of a per_page=1 listing.
async function countCommits(token, repo, branch, since) {
  const q = `sha=${encodeURIComponent(branch)}&per_page=1` + (since ? `&since=${since.toISOString()}` : "");
  const res = await gh(token, `/repos/${repo}/commits?${q}`, { raw: true });
  if (res.status === 409 || res.status === 404) return 0; // empty repo
  if (!res.ok) throw new Error(`${res.status} commits ${repo}`);
  const link = res.headers.get("link") || "";
  const last = link.match(/[?&]page=(\d+)>;\s*rel="last"/);
  if (last) return Number(last[1]);
  return (await res.json()).length;
}

// Weekly commits of the last 52 weeks. GitHub computes it lazily and answers 202
// until it is ready, so it is retried a few times; a repo that never answers adds zeros.
async function weekly(token, repo) {
  for (let i = 0; i < 6; i++) {
    const res = await gh(token, `/repos/${repo}/stats/commit_activity`, { raw: true });
    if (res.status === 200) {
      const data = await res.json();
      if (Array.isArray(data) && data.length) return data.map((w) => w.total);
      return [];
    }
    if (res.status !== 202) return [];
    await sleep(3000);
  }
  return [];
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

async function orgStats(org) {
  const token = tokenFor(org);
  const repos = (await paginate(token, `/orgs/${org}/repos?type=all`)).filter((r) => !r.fork);
  // Both organizations are mostly private: a token that sees no private repository
  // is still pending approval or was made for public repositories only, and its
  // card would pass a few repos off as the whole organization.
  if (!repos.some((r) => r.private) && process.env.STATS_ALLOW_PUBLIC_ONLY !== "1") {
    throw new Error(`the token for ${org} sees no private repository: approve it in the organization or give it "All repositories"`);
  }
  const perRepo = await mapLimit(repos, 6, async (r) => {
    const branch = r.default_branch;
    const [total, year, month, langs, weeks] = await Promise.all([
      countCommits(token, r.full_name, branch),
      countCommits(token, r.full_name, branch, yearStart),
      countCommits(token, r.full_name, branch, monthAgo),
      gh(token, `/repos/${r.full_name}/languages`).catch(() => ({})),
      weekly(token, r.full_name),
    ]);
    return { total, year, month, langs, weeks, pushed: new Date(r.pushed_at) };
  });
  const sum = (k) => perRepo.reduce((a, r) => a + r[k], 0);
  const languages = {};
  const weeks = new Array(52).fill(0);
  for (const r of perRepo) {
    for (const [l, b] of Object.entries(r.langs)) languages[l] = (languages[l] || 0) + b;
    r.weeks.slice(-52).forEach((n, i, a) => { weeks[52 - a.length + i] += n; });
  }
  return {
    org,
    repos: repos.length,
    active: perRepo.filter((r) => r.pushed >= monthAgo).length,
    commits: sum("total"),
    year: sum("year"),
    month: sum("month"),
    languages,
    weeks,
  };
}

// ---------- SVG ----------

const C = {
  bg: "#0d1117", panel: "#161b22", line: "#30363d", text: "#e6edf3", muted: "#8b949e",
};
const LANG = {
  Kotlin: "#A97BFF", Java: "#B07219", TypeScript: "#3178C6", JavaScript: "#F1E05A",
  Rust: "#DEA584", Python: "#3572A5", Shell: "#89E051", HTML: "#E34C26", CSS: "#663399",
  Groovy: "#4298B8", Lua: "#000080", Go: "#00ADD8", "C++": "#F34B7D", C: "#555555",
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmt = (n) => n.toLocaleString("en-US");
const font = `font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif"`;

function render(all, theme) {
  const W = 860;
  const g = {
    repos: all.reduce((a, o) => a + o.repos, 0),
    active: all.reduce((a, o) => a + o.active, 0),
    commits: all.reduce((a, o) => a + o.commits, 0),
    year: all.reduce((a, o) => a + o.year, 0),
    month: all.reduce((a, o) => a + o.month, 0),
    weeks: new Array(52).fill(0),
    languages: {},
  };
  for (const o of all) {
    o.weeks.forEach((n, i) => { g.weeks[i] += n; });
    for (const [l, b] of Object.entries(o.languages)) g.languages[l] = (g.languages[l] || 0) + b;
  }

  const parts = [];
  let y = 0;

  // Header
  parts.push(`<text x="32" y="46" fill="${C.text}" font-size="22" font-weight="700">${esc(theme.title)}</text>`);
  parts.push(`<text x="32" y="70" fill="${C.muted}" font-size="13">${esc(theme.subtitle)}</text>`);
  y = 96;

  // Big numbers
  const tiles = [
    ["Repositories", fmt(g.repos), `${fmt(g.active)} active in 30 days`],
    ["Total commits", fmt(g.commits), "on default branches"],
    [`Commits in ${now.getUTCFullYear()}`, fmt(g.year), "since January 1"],
    ["Last 30 days", fmt(g.month), `â‰ˆ ${fmt(Math.round(g.month / 30))} per day`],
  ];
  const tw = (W - 64 - 3 * 12) / 4;
  tiles.forEach(([label, value, sub], i) => {
    const x = 32 + i * (tw + 12);
    parts.push(`<rect x="${x}" y="${y}" width="${tw}" height="92" rx="10" fill="${C.panel}" stroke="${C.line}"/>`);
    parts.push(`<text x="${x + 16}" y="${y + 26}" fill="${C.muted}" font-size="12">${esc(label)}</text>`);
    parts.push(`<text x="${x + 16}" y="${y + 60}" fill="${C.text}" font-size="28" font-weight="700">${esc(value)}</text>`);
    parts.push(`<text x="${x + 16}" y="${y + 80}" fill="${C.muted}" font-size="11">${esc(sub)}</text>`);
  });
  y += 92 + 28;

  // Weekly bars, last 52 weeks
  parts.push(`<text x="32" y="${y}" fill="${C.text}" font-size="14" font-weight="600">Commits per week Â· last 52 weeks</text>`);
  y += 12;
  const chartH = 90;
  const max = Math.max(1, ...g.weeks);
  const bw = (W - 64) / 52;
  g.weeks.forEach((n, i) => {
    const h = Math.max(n ? 2 : 0, Math.round((n / max) * chartH));
    parts.push(`<rect x="${(32 + i * bw + 1).toFixed(1)}" y="${y + chartH - h}" width="${(bw - 2).toFixed(1)}" height="${h}" rx="1.5" fill="${theme.accent}"><title>${fmt(n)} commits</title></rect>`);
  });
  parts.push(`<line x1="32" y1="${y + chartH + 0.5}" x2="${W - 32}" y2="${y + chartH + 0.5}" stroke="${C.line}"/>`);
  parts.push(`<text x="32" y="${y + chartH + 16}" fill="${C.muted}" font-size="11">a year ago</text>`);
  parts.push(`<text x="${W - 32}" y="${y + chartH + 16}" fill="${C.muted}" font-size="11" text-anchor="end">this week Â· peak ${fmt(max)}</text>`);
  y += chartH + 40;

  // Languages
  parts.push(`<text x="32" y="${y}" fill="${C.text}" font-size="14" font-weight="600">Languages</text>`);
  y += 12;
  const langTotal = Object.values(g.languages).reduce((a, b) => a + b, 0) || 1;
  const langs = Object.entries(g.languages).sort((a, b) => b[1] - a[1]);
  const top = langs.slice(0, 6);
  const rest = langs.slice(6).reduce((a, [, b]) => a + b, 0);
  if (rest) top.push(["Other", rest]);
  let lx = 32;
  parts.push(`<clipPath id="lb"><rect x="32" y="${y}" width="${W - 64}" height="10" rx="5"/></clipPath><g clip-path="url(#lb)">`);
  for (const [l, b] of top) {
    const w = ((W - 64) * b) / langTotal;
    parts.push(`<rect x="${lx.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="10" fill="${LANG[l] || C.muted}"/>`);
    lx += w;
  }
  parts.push(`</g>`);
  y += 30;
  let kx = 32;
  for (const [l, b] of top) {
    const label = `${l} ${((100 * b) / langTotal).toFixed(1)}%`;
    parts.push(`<circle cx="${kx + 5}" cy="${y - 4}" r="5" fill="${LANG[l] || C.muted}"/>`);
    parts.push(`<text x="${kx + 15}" y="${y}" fill="${C.muted}" font-size="12">${esc(label)}</text>`);
    kx += 15 + label.length * 6.6 + 18;
  }
  y += 30;

  // Per organization table, only when the card adds several organizations
  if (all.length > 1) {
  parts.push(`<text x="32" y="${y}" fill="${C.text}" font-size="14" font-weight="600">Per organization</text>`);
  y += 14;
  const cols = [
    ["Organization", 32, "start"], ["Repos", 300, "end"], ["Active 30 d", 410, "end"],
    ["Commits", 520, "end"], [String(now.getUTCFullYear()), 620, "end"], ["30 days", 710, "end"], ["Language", 730, "start"],
  ];
  parts.push(`<rect x="24" y="${y}" width="${W - 48}" height="${30 + all.length * 30 + 34}" rx="10" fill="${C.panel}" stroke="${C.line}"/>`);
  y += 22;
  for (const [h, x, a] of cols) parts.push(`<text x="${x + 8}" y="${y}" fill="${C.muted}" font-size="12" text-anchor="${a}">${esc(h)}</text>`);
  y += 10;
  const row = (cells, bold) => {
    y += 26;
    cells.forEach((v, i) => {
      const [, x, a] = cols[i];
      parts.push(`<text x="${x + 8}" y="${y}" fill="${C.text}" font-size="13" ${bold ? 'font-weight="700"' : ""} text-anchor="${a}">${esc(v)}</text>`);
    });
    y += 4;
  };
  const topLang = (l) => (Object.entries(l).sort((a, b) => b[1] - a[1])[0] || ["â€”"])[0];
  for (const o of all) {
    parts.push(`<line x1="32" y1="${y + 0.5}" x2="${W - 32}" y2="${y + 0.5}" stroke="${C.line}"/>`);
    row([o.org, fmt(o.repos), fmt(o.active), fmt(o.commits), fmt(o.year), fmt(o.month), topLang(o.languages)]);
  }
  parts.push(`<line x1="32" y1="${y + 0.5}" x2="${W - 32}" y2="${y + 0.5}" stroke="${C.line}"/>`);
  row(["Global", fmt(g.repos), fmt(g.active), fmt(g.commits), fmt(g.year), fmt(g.month), topLang(g.languages)], true);
  y += 34;
  }

  const stamp = now.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  parts.push(`<text x="32" y="${y}" fill="${C.muted}" font-size="11">Commits on the default branch of every repository, forks excluded. Updated ${esc(stamp)}.</text>`);
  y += 22;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${y}" viewBox="0 0 ${W} ${y}" ${font}>
<rect width="${W}" height="${y}" rx="14" fill="${C.bg}" stroke="${C.line}"/>
${parts.join("\n")}
</svg>
`;
}

const all = [];
for (const org of ORGS) {
  console.log(`counting ${org}â€¦`);
  all.push(await orgStats(org));
}
await mkdir(OUT, { recursive: true });
// One card adding every organization, plus one card per organization for its own
// profile (mides-games-stats.svg, ...), each with that organization's accent.
const ACCENT = { "Mides-Projects": "#f0883e", "Mides-Games": "#a371f7", "Mides-Studio": "#3fb950" };
await writeFile(join(OUT, "mides-stats.svg"), render(all, {
  title: "Mides on GitHub",
  subtitle: `${all.map((o) => o.org).join(" Â· ")} â€” global work, added up`,
  accent: ACCENT["Mides-Projects"],
}));
for (const o of all) {
  await writeFile(join(OUT, `${o.org.toLowerCase()}-stats.svg`), render([o], {
    title: `${o.org.replace("-", " ")} on GitHub`,
    subtitle: `Activity of the ${o.org} organization`,
    accent: ACCENT[o.org] || "#58a6ff",
  }));
}
await writeFile(join(OUT, "mides-stats.json"), JSON.stringify({
  updated: now.toISOString(),
  orgs: all.map(({ languages, weeks, ...o }) => o),
}, null, 2));
for (const o of all) console.log(`${o.org}: ${o.repos} repos, ${o.commits} commits, ${o.year} this year, ${o.month} in 30 days`);
