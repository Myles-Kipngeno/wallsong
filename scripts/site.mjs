// Builds the Wallsong website and puts it on Vercel, with the installer on the
// site itself, so friends download from the Wallsong site and never see GitHub.
//
//   npm run release   build a new installer, then publish the site with it
//   npm run site      publish the site again with the last installer (page changes only)
//   node scripts/site.mjs --local            only assemble website-dist/, don't publish
//   node scripts/site.mjs --preview <folder> assemble a copy to open without a server
//                                            (links point at .html files, no auto-download)
//
// What it does:
// 1. With --build: runs npm run tauri build and copies the new ...-setup.exe to
//    release/Wallsong-Setup.exe.
// 2. Copies website/ into website-dist/ (keeping website-dist/.vercel, the link
//    to the Vercel project), leaving out og.html and site.json.
// 3. Fills in __SITE_URL__, __VERSION__, __SIZE_MB__, __TODAY__ and __PREVIEW__.
// 4. Adds release/Wallsong-Setup.exe as /Wallsong-Setup.exe, and the Inter font
//    files from node_modules/@fontsource/inter as /fonts/.
// 5. The first time, links website-dist/ to the Vercel project named in
//    website/site.json (creating it if needed), then deploys to production.
// Needs the Vercel CLI (a dev dependency) signed in: npx vercel login.

import { execSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SRC = "website";
const NSIS_DIR = join("src-tauri", "target", "release", "bundle", "nsis");
const INSTALLER = join("release", "Wallsong-Setup.exe");
const SKIP = new Set(["og.html", "site.json"]);
const FILLED = /\.(html|xml|txt|json|js|css)$/i;

const args = process.argv.slice(2);
const build = args.includes("--build");
const local = args.includes("--local");
const previewAt = args.indexOf("--preview");
const preview = previewAt >= 0;
const OUT = preview ? args[previewAt + 1] || "website-preview" : "website-dist";

const site = JSON.parse(readFileSync(join(SRC, "site.json"), "utf8"));
const siteUrl = String(site.url).replace(/\/+$/, "");

function show(line) {
  console.log(`> ${line}`);
}

/** Runs a command line in the shell (npm and npx are .cmd files on Windows). */
function sh(line, opts = {}) {
  show(line);
  return execSync(line, { stdio: opts.capture ? ["inherit", "pipe", "inherit"] : "inherit", encoding: "utf8" });
}

function version() {
  const confPath = join("src-tauri", "tauri.conf.json");
  if (existsSync(confPath)) {
    const conf = JSON.parse(readFileSync(confPath, "utf8"));
    if (typeof conf.version === "string" && /^\d+\.\d+\.\d+/.test(conf.version)) return conf.version;
  }
  return JSON.parse(readFileSync("package.json", "utf8")).version;
}

/** The newest "...-setup.exe" the build wrote after `since` (ms), or null. */
function newestInstaller(since) {
  if (!existsSync(NSIS_DIR)) return null;
  const found = readdirSync(NSIS_DIR)
    .filter((f) => f.toLowerCase().endsWith("-setup.exe"))
    .map((f) => ({ path: join(NSIS_DIR, f), time: statSync(join(NSIS_DIR, f)).mtimeMs }))
    .filter((x) => x.time >= since)
    .sort((a, b) => b.time - a.time);
  return found.length ? found[0].path : null;
}

function sizeMb(bytes) {
  const mb = bytes / 1048576;
  return mb >= 10 ? String(Math.round(mb)) : mb.toFixed(1);
}

// ---------------------------------------------------------------- 1. installer

const v = version();
if (build) {
  const started = Date.now();
  console.log(`Wallsong ${v}: building the installer...`);
  sh("npm run tauri build");
  const built = newestInstaller(started - 2000);
  if (!built) {
    console.error(`No new installer in ${NSIS_DIR}. Check that "nsis" (or "all") is in bundle.targets in src-tauri/tauri.conf.json.`);
    process.exit(1);
  }
  mkdirSync("release", { recursive: true });
  copyFileSync(built, INSTALLER);
  show(`copy ${built} ${INSTALLER}`);
}
const haveInstaller = existsSync(INSTALLER);
if (!haveInstaller && !preview) {
  console.error(`${INSTALLER} is missing. Run npm run release to build it first.`);
  process.exit(1);
}

// ---------------------------------------------------------------- 2-4. assemble

mkdirSync(OUT, { recursive: true });
for (const name of readdirSync(OUT)) {
  if (name !== ".vercel") rmSync(join(OUT, name), { recursive: true, force: true });
}
for (const name of readdirSync(SRC)) {
  if (!SKIP.has(name)) cpSync(join(SRC, name), join(OUT, name), { recursive: true });
}

const values = {
  __SITE_URL__: siteUrl,
  __VERSION__: v,
  __SIZE_MB__: haveInstaller ? sizeMb(statSync(INSTALLER).size) : "8",
  __TODAY__: new Date().toISOString().slice(0, 10),
  __PREVIEW__: preview ? "true" : "false",
};

/** For --preview: "/download" becomes "download.html", "/styles.css" becomes "styles.css" and so on. */
function relativeLinks(html) {
  return html.replace(/(href|src|poster|data-video|data-poster)="\/([^"]*)"/g, (_, attr, path) => {
    if (path === "") return `${attr}="index.html"`;
    if (path.startsWith("#")) return `${attr}="index.html${path}"`;
    const [file, hash = ""] = path.split("#");
    const target = /\.[a-z0-9]+$/i.test(file) ? file : `${file}.html`;
    return `${attr}="${target}${hash ? `#${hash}` : ""}"`;
  });
}

for (const name of readdirSync(OUT)) {
  const path = join(OUT, name);
  if (!statSync(path).isFile() || !FILLED.test(name)) continue;
  let text = readFileSync(path, "utf8");
  for (const [key, value] of Object.entries(values)) text = text.split(key).join(value);
  if (preview && name.endsWith(".html")) text = relativeLinks(text);
  writeFileSync(path, text);
}
if (haveInstaller) copyFileSync(INSTALLER, join(OUT, "Wallsong-Setup.exe"));

// The app's own font (Inter, from the app's dependencies) so the site's type matches Wallsong.
const FONT_DIR = join("node_modules", "@fontsource", "inter", "files");
mkdirSync(join(OUT, "fonts"), { recursive: true });
for (const weight of [500, 600, 700, 800]) {
  const font = `inter-latin-${weight}-normal.woff2`;
  if (existsSync(join(FONT_DIR, font))) copyFileSync(join(FONT_DIR, font), join(OUT, "fonts", font));
  else console.warn(`Missing ${join(FONT_DIR, font)} (run npm install). The site falls back to Segoe UI.`);
}
console.log(`Assembled ${OUT}/ (Wallsong ${values.__VERSION__}, ${values.__SIZE_MB__} MB, ${siteUrl}).`);
if (preview || local) process.exit(0);

// ---------------------------------------------------------------- 5. publish

try {
  execSync("npx vercel whoami", { stdio: "ignore" });
} catch {
  console.error("Not signed in to Vercel. Run: npx vercel login");
  process.exit(1);
}
if (!existsSync(join(OUT, ".vercel", "project.json"))) {
  try {
    sh(`npx vercel project add ${site.project}`);
  } catch {
    // Already exists: fine.
  }
  sh(`npx vercel link --yes --project ${site.project} --cwd ${OUT}`);
}
const out = sh(`npx vercel deploy --prod --yes --cwd ${OUT}`, { capture: true }) || "";
// The CLI may answer in plain text or JSON; take the last https:// address either way.
const url = (out.match(/https:\/\/[^\s"',]+/g) || []).pop();
console.log(`Done. Live at ${siteUrl}${url ? ` (this deployment: ${url})` : ""}.`);
