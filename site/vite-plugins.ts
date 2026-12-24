import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { extname, join, relative, resolve, sep } from "node:path";
import type { Connect, Plugin, ResolvedConfig } from "vite";

import { contentSecurityPolicy, inlineScriptHashes } from "./docker/csp.mjs";

// Vite plugins for the browser edition: keep server code out of the bundle,
// swap the few Node-only modules for browser stand-ins, and serve deep links
// the way GitHub Pages does.

const REPO = resolve(import.meta.dirname, "..");
const ours = (file: string) => file.startsWith(REPO) && !file.includes("/node_modules/");
const show = (file: string) => relative(REPO, file);
// Where the build writes, `--outDir` included, for the plugins that add files.
const buildOutDir = (config: ResolvedConfig) => resolve(config.root, config.build.outDir);

// Packages that only make sense on a server. `server-only` marks a module
// that must never reach a browser, so importing it is an error here too.
const SERVER_PACKAGES = new Set(["postgres", "@supabase/supabase-js", "@t3-oss/env-nextjs", "server-only"]);

// The package a file in node_modules belongs to ("@scope/name" or "name").
function packageOf(file: string): string {
  const parts = file.slice(file.lastIndexOf("/node_modules/") + "/node_modules/".length).split("/");
  return parts[0]!.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0]!;
}

export interface ServerGuardOptions {
  // Dependencies allowed to import some Node built-ins, each with the reason.
  nodeBuiltinsAllowedIn?: Record<string, { builtins: string[]; reason: string }>;
}

// Fails the build when anything bundled for the browser imports a Node
// built-in (`node:fs` or bare `fs`), unless that dependency is allowed that
// built-in. Vite would otherwise swap it for an empty `__vite-browser-external`
// stub that throws only when used, and say nothing. Code from src/ or site/
// is also refused server packages, Next modules other than the shimmed
// link/navigation, and modules marked `import "server-only"`.
export function serverGuard({ nodeBuiltinsAllowedIn = {} }: ServerGuardOptions = {}): Plugin {
  return {
    name: "troupe:server-guard",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer) return null;
      if (!ours(importer)) {
        if (!isBuiltin(source)) return null;
        const owner = packageOf(importer);
        const allowed = nodeBuiltinsAllowedIn[owner]?.builtins.includes(source.replace(/^node:/, ""));
        if (!allowed)
          this.error(
            `${source} is a Node built-in (imported by ${owner}). Allow it in site/vite.config.ts with a reason, or keep the dependency out of the browser bundle.`,
          );
        return null;
      }
      const name = source.startsWith("@") ? source.split("/").slice(0, 2).join("/") : source.split("/")[0]!;
      const reason = isBuiltin(source)
        ? "is a Node built-in"
        : SERVER_PACKAGES.has(name)
          ? "is a server package"
          : name === "next"
            ? "is a Next.js module without a shim"
            : null;
      if (reason)
        this.error(
          `${source} ${reason} (imported by ${show(importer)}). Shim it in site/vite.config.ts or pass it through the request context.`,
        );
      return null;
    },
    transform(code, id) {
      if (ours(id) && /^\s*import\s+["']server-only["']/m.test(code)) {
        this.error(`${show(id)} is marked server-only and cannot be bundled for the browser.`);
      }
      return null;
    },
  };
}

// Replaces whole modules, matched by resolved file so that relative imports
// (`./secrets`) are caught as well as `~/server/settings/secrets`.
export function shimModules(shims: Record<string, string>): Plugin {
  const byFile = new Map(Object.entries(shims).map(([from, to]) => [resolve(REPO, from), resolve(REPO, to)]));
  return {
    name: "troupe:shim-modules",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || !ours(importer)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      const shim = resolved && byFile.get(resolved.id.split("?")[0]!);
      return shim && shim !== importer ? shim : null;
    },
  };
}

// Inlines a script at the top of <head>, before any stylesheet or paint.
export function headScript(script: string): Plugin {
  return {
    name: "troupe:head-script",
    transformIndexHtml: () => [{ tag: "script", children: script, injectTo: "head-prepend" }],
  };
}

// <link rel="preload"> for the font files the first paint draws with (Geist
// for the text, Bricolage for titles and the wordmark), so the browser fetches
// them with the page instead of after its stylesheet. Only in a build: the
// files and their hashed names exist once bundled.
export function fontPreloads({ base, match }: { base: string; match: RegExp[] }): Plugin {
  return {
    name: "troupe:font-preloads",
    transformIndexHtml: {
      order: "post",
      handler: (_html, ctx) => {
        const files = Object.values(ctx.bundle ?? {}).map((chunk) => chunk.fileName);
        return match
          .map((pattern) => files.find((file) => file.endsWith(".woff2") && pattern.test(file)))
          .filter((file): file is string => Boolean(file))
          .map((file) => ({
            tag: "link",
            attrs: { rel: "preload", as: "font", type: "font/woff2", crossorigin: "", href: `${base}${file}` },
            injectTo: "head" as const,
          }));
      },
    },
  };
}

// `vite preview`: a path under `base` with no file (or folder with an
// index.html) in `outDir` gets 404.html with a 404, as on GitHub Pages; so
// does a URL that does not decode. Anything else goes on to Vite.
export function pagesNotFoundMiddleware(base: string, outDir: string): Connect.NextHandleFunction {
  return (req, res, next) => {
    const raw = (req.url ?? "/").split("?")[0]!;
    if (!raw.startsWith(base)) return next();
    let path: string | null;
    try {
      path = decodeURIComponent(raw);
    } catch {
      path = null;
    }
    const file = path === null ? null : join(outDir, path.slice(base.length));
    const exists =
      file !== null && existsSync(file) && (statSync(file).isFile() || existsSync(join(file, "index.html")));
    if (exists) return next();
    res.statusCode = 404;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(readFileSync(join(outDir, "404.html")));
  };
}

// GitHub Pages has no rewrites: an unknown path such as
// /troupe/app/projects/<id> gets 404.html, so 404.html is the app itself.
// `vite dev` rewrites app paths to the app; `vite preview` answers like Pages.
export function pagesFallback({ base }: { base: string }): Plugin {
  const app = `${base}app/`;
  const isAppRoute = (url: string) => url.startsWith(app) && !/\.[a-z0-9]+$/i.test(url.split("?")[0]!);
  let outDir = "";
  return {
    name: "troupe:pages-fallback",
    configResolved(config) {
      outDir = buildOutDir(config);
    },
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url && isAppRoute(req.url) && req.url.split("?")[0] !== app) req.url = `${app}index.html`;
        next();
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use(pagesNotFoundMiddleware(base, outDir));
    },
    closeBundle() {
      const index = join(outDir, "app", "index.html");
      if (existsSync(index)) copyFileSync(index, join(outDir, "404.html"));
    },
  };
}

// The cast folder's files the site serves: the pictures and the voice
// samples (scripts/actors/voices.ts).
const CAST_TYPES: Record<string, string> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webm": "audio/webm",
  ".m4a": "audio/mp4",
};
const castType = (file: string): string | undefined => CAST_TYPES[extname(file).toLowerCase()];

// `vite dev`: answers <base>actors/<file> with that picture or sample from
// `dir`, in a byte range when asked (Safari plays audio only from servers
// that answer ranges), and passes everything else (other paths and files,
// escapes, malformed URLs) on.
export function actorPicturesMiddleware(base: string, dir: string): Connect.NextHandleFunction {
  const prefix = `${base}actors/`;
  const root = resolve(dir);
  return (req, res, next) => {
    let path: string;
    try {
      path = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    } catch {
      return next();
    }
    if (!path.startsWith(prefix)) return next();
    const file = resolve(root, path.slice(prefix.length));
    const type = castType(file);
    if (!type || !file.startsWith(`${root}${sep}`) || !existsSync(file) || !statSync(file).isFile()) return next();
    const body = readFileSync(file);
    res.setHeader("Content-Type", type);
    res.setHeader("Accept-Ranges", "bytes");
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers?.range ?? ""));
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
    if (!range || start > end) return res.end(body);
    res.statusCode = 206;
    res.setHeader("Content-Range", `bytes ${start}-${end}/${body.length}`);
    res.end(body.subarray(start, end + 1));
  };
}

// The actors' pictures and voice samples live once in the repository, in
// public/actors (the self-hosted app serves them from there). The site serves
// the same folder, or `dir` when set, at <base>actors/: `vite dev` reads it in
// place and the build copies it into the output.
export function actorPictures({ base, dir }: { base: string; dir: string }): Plugin {
  let outDir = "";
  return {
    name: "troupe:actor-pictures",
    configResolved(config) {
      outDir = buildOutDir(config);
    },
    configureServer(server) {
      server.middlewares.use(actorPicturesMiddleware(base, dir));
    },
    writeBundle() {
      if (!existsSync(dir)) this.error(`The actors' pictures folder ${dir} does not exist (VITE_PORTRAITS_DIR).`);
      // Pictures and samples only: no stray notes or .DS_Store files on the site.
      cpSync(dir, join(outDir, "actors"), {
        recursive: true,
        filter: (from) => statSync(from).isDirectory() || castType(from) !== undefined,
      });
    },
  };
}

// Where the site is served from: /troupe/, or another path (VITE_BASE,
// site/.env.example; the `web` Docker image's TROUPE_WEB_BASE), such as / on
// a domain of its own. Always starts and ends with a slash.
export function parseBasePath(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) return "/troupe/";
  const path = `/${value.replace(/^\/+|\/+$/g, "")}/`.replace(/^\/\/$/, "/");
  if (!/^\/([A-Za-z0-9._~-]+\/)*$/.test(path) || path.split("/").some((part) => part === "." || part === "..")) {
    throw new Error(`VITE_BASE must be a URL path such as /troupe/ or /, got "${raw}".`);
  }
  return path;
}

// The landing page's addresses: where the site is published (canonical link,
// social preview) and the repository its docs links point at. A fork sets
// VITE_SITE_URL and VITE_REPO_URL (site/.env.example).
export interface LandingConfig {
  siteUrl: string;
  repoUrl: string;
}

function absoluteUrl(name: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL, got "${value}".`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error(`${name} must be an absolute http(s) URL, got "${value}".`);
  return url;
}

export function parseLandingConfig(env: Record<string, string | undefined>): LandingConfig {
  const site = absoluteUrl("VITE_SITE_URL", env.VITE_SITE_URL || "https://troupe.maxgfr.fr/");
  const repo = absoluteUrl("VITE_REPO_URL", env.VITE_REPO_URL || "https://github.com/maxgfr/troupe");
  return { siteUrl: site.href.endsWith("/") ? site.href : `${site.href}/`, repoUrl: repo.href.replace(/\/+$/, "") };
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// The landing page (the site's root index.html). Before Vite reads the page,
// %SITE_URL%, %REPO_URL% and %BASE% become the configured addresses and
// %ACTOR_THUMB:<slug>% that actor's smallest picture. After Vite's asset pass
// (which would look for the pictures among the sources), <!--troupe:cast-->
// becomes the cast, one <li> per actor. Pictures come from <base>actors/: the
// thumbnails (front-160.webp, front-320.webp, made by
// scripts/actors/thumbnails.sh) when the cast folder has them, the full front
// picture otherwise. Other pages are left alone. A build also gets robots.txt
// and sitemap.xml, with the configured address.
const THUMBS = [160, 320] as const;
// The cast grid's tile width (site/src/landing/landing.css).
const CAST_SIZES = "(min-width: 1240px) 106px, (min-width: 720px) 14vw, 30vw";

export function landingPage({
  base,
  siteUrl,
  repoUrl,
  portraitsDir,
  cast,
}: LandingConfig & { base: string; portraitsDir: string; cast: { slug: string; name: string }[] }): Plugin[] {
  const isLanding = (path: string) => path === "/index.html";
  const url = (slug: string, file: string) => `${base}actors/${encodeURIComponent(slug)}/v1/${file}`;
  const hasThumbs = (slug: string) =>
    THUMBS.every((w) => existsSync(join(portraitsDir, slug, "v1", `front-${w}.webp`)));
  const picture = (slug: string) =>
    hasThumbs(slug)
      ? `<img src="${url(slug, "front-320.webp")}" srcset="${THUMBS.map((w) => `${url(slug, `front-${w}.webp`)} ${w}w`).join(", ")}, ${url(slug, "front.webp")} 768w" sizes="${CAST_SIZES}" alt="" width="768" height="768" loading="lazy" decoding="async" />`
      : `<img src="${url(slug, "front.webp")}" alt="" width="768" height="768" loading="lazy" decoding="async" />`;
  return [
    {
      name: "troupe:landing-addresses",
      transformIndexHtml: {
        order: "pre",
        handler: (html, { path }) =>
          isLanding(path)
            ? html
                .replaceAll("%SITE_URL%", siteUrl)
                .replaceAll("%REPO_URL%", repoUrl)
                .replaceAll("%BASE%", base)
                .replace(/%ACTOR_THUMB:([a-z0-9-]+)%/g, (_, slug: string) =>
                  url(slug, hasThumbs(slug) ? "front-160.webp" : "front.webp"),
                )
            : html,
      },
    },
    {
      name: "troupe:landing-cast",
      transformIndexHtml: {
        order: "post",
        handler: (html, { path }) =>
          isLanding(path)
            ? html.replace(
                "<!--troupe:cast-->",
                cast.map(({ slug, name }) => `<li>${picture(slug)}<span>${escapeHtml(name)}</span></li>`).join(""),
              )
            : html,
      },
    },
    {
      name: "troupe:landing-search",
      apply: "build",
      generateBundle() {
        for (const [fileName, source] of Object.entries(searchFiles(siteUrl)))
          this.emitFile({ type: "asset", fileName, source });
      },
    },
  ];
}

// What a search engine reads first. The landing page and its French
// counterpart (site/public/fr/) are the only pages of text: the studio's own
// pages are empty until the visitor makes something.
function searchFiles(siteUrl: string): Record<string, string> {
  return {
    "robots.txt": `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}sitemap.xml\n`,
    "sitemap.xml": `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${escapeHtml(siteUrl)}</loc></url>
  <url><loc>${escapeHtml(siteUrl)}fr/</loc></url>
</urlset>
`,
  };
}

// The licenses ship with the site, at <base>licenses/: Troupe's, the
// third-party notices and the GNU GPL's text (the render worker bundles eSpeak
// NG, THIRD_PARTY_NOTICES.md). Saved as .txt so a browser shows them rather
// than downloading them.
export const LICENSE_FILES: Record<string, string> = {
  "LICENSE.txt": "LICENSE",
  "THIRD_PARTY_NOTICES.txt": "THIRD_PARTY_NOTICES.md",
  "GPL-3.0.txt": "LICENSES/GPL-3.0.txt",
};

export function licenseFiles(): Plugin {
  let outDir = "";
  return {
    name: "troupe:license-files",
    apply: "build",
    configResolved(config) {
      outDir = buildOutDir(config);
    },
    writeBundle() {
      mkdirSync(join(outDir, "licenses"), { recursive: true });
      for (const [name, from] of Object.entries(LICENSE_FILES))
        copyFileSync(join(REPO, from), join(outDir, "licenses", name));
    },
  };
}

// GitHub Pages sends no headers of its own: each built page carries the
// policy site/docker/csp.mjs gives nginx, as a <meta> at the top of <head>
// (after the charset, which must stay in the first 1024 bytes), with the
// hashes of that page's inline scripts. A <meta> policy cannot set
// frame-ancestors, so it is left out here. Only in a build: `vite dev`
// injects scripts of its own. Keep this plugin last, so it sees every script.
export function metaContentSecurityPolicy(): Plugin {
  return {
    name: "troupe:meta-csp",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler: (html) => {
        const policy = contentSecurityPolicy(inlineScriptHashes(html), { frameAncestors: false });
        const charset = /<meta charset="[^"]*"\s*\/?>/i.exec(html)?.[0] ?? "";
        const tags = `${charset}\n    <meta http-equiv="Content-Security-Policy" content="${escapeHtml(policy)}" />`;
        return html.replace(charset, "").replace(/<head>/i, `<head>\n    ${tags.trim()}`);
      },
    },
  };
}
