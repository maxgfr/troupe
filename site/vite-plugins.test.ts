import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { build } from "vite";

import {
  actorPictures,
  actorPicturesMiddleware,
  fontPreloads,
  landingPage,
  licenseFiles,
  metaContentSecurityPolicy,
  pagesNotFoundMiddleware,
  parseBasePath,
  parseLandingConfig,
  serverGuard,
} from "./vite-plugins";

// A throwaway project: an entry that imports one fake dependency.
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(dependency: string, source: string) {
  const dir = mkdtempSync(join(tmpdir(), "troupe-guard-"));
  dirs.push(dir);
  const pkg = join(dir, "node_modules", dependency);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: dependency, type: "module", main: "index.js" }));
  writeFileSync(join(pkg, "index.js"), source);
  writeFileSync(join(dir, "index.js"), `import value from "${dependency}";\nconsole.log(value);\n`);
  return dir;
}

function bundle(root: string, guard = serverGuard()) {
  return build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [guard],
    build: { write: false, rollupOptions: { input: join(root, "index.js") } },
  });
}

describe("server guard", () => {
  it("fails the build when a dependency imports a node: module", async () => {
    const root = project("leaky", `import { readFileSync } from "node:fs";\nexport default readFileSync;\n`);
    await expect(bundle(root)).rejects.toThrow(/node:fs is a Node built-in \(imported by leaky\)/);
  });

  it("fails the build on a bare built-in such as fs, too", async () => {
    const root = project("leaky-bare", `import fs from "fs";\nexport default fs;\n`);
    await expect(bundle(root)).rejects.toThrow(/fs is a Node built-in \(imported by leaky-bare\)/);
  });

  it("lets a dependency use the built-ins it is allowed, and only those", async () => {
    const root = project("guarded", `import fs from "fs";\nexport default fs;\n`);
    await expect(
      bundle(root, serverGuard({ nodeBuiltinsAllowedIn: { guarded: { builtins: ["fs"], reason: "test" } } })),
    ).resolves.toBeTruthy();

    const other = project("guarded", `import zlib from "zlib";\nexport default zlib;\n`);
    await expect(
      bundle(other, serverGuard({ nodeBuiltinsAllowedIn: { guarded: { builtins: ["fs"], reason: "test" } } })),
    ).rejects.toThrow(/zlib is a Node built-in/);
  });
});

describe("actor pictures", () => {
  function cast() {
    const dir = mkdtempSync(join(tmpdir(), "troupe-cast-"));
    dirs.push(dir);
    mkdirSync(join(dir, "cast", "lea-01", "v1"), { recursive: true });
    writeFileSync(join(dir, "cast", "lea-01", "v1", "front.webp"), "RIFF-front");
    writeFileSync(join(dir, "cast", "lea-01", "v1", "voice.webm"), "webm-voice");
    writeFileSync(join(dir, "cast", "lea-01", "v1", "voice.m4a"), "m4a-voice");
    writeFileSync(join(dir, "cast", "lea-01", "v1", "notes.txt"), "not for the site");
    writeFileSync(join(dir, "index.js"), "console.log(1);\n");
    return dir;
  }

  it("copies the pictures and voice samples, and only them, into the build at <base>actors/", async () => {
    const root = cast();
    const outDir = join(root, "dist");
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [actorPictures({ base: "/troupe/", dir: join(root, "cast") })],
      build: { outDir, rollupOptions: { input: join(root, "index.js") } },
    });
    expect(readFileSync(join(outDir, "actors", "lea-01", "v1", "front.webp"), "utf8")).toBe("RIFF-front");
    expect(readFileSync(join(outDir, "actors", "lea-01", "v1", "voice.webm"), "utf8")).toBe("webm-voice");
    expect(readFileSync(join(outDir, "actors", "lea-01", "v1", "voice.m4a"), "utf8")).toBe("m4a-voice");
    expect(existsSync(join(outDir, "actors", "lea-01", "v1", "notes.txt"))).toBe(false);
  });

  it("stops the build when the pictures folder is missing", async () => {
    const root = cast();
    const outDir = join(root, "dist");
    await expect(
      build({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [actorPictures({ base: "/troupe/", dir: join(root, "nowhere") })],
        build: { outDir, rollupOptions: { input: join(root, "index.js") } },
      }),
    ).rejects.toThrow(/pictures folder .*nowhere does not exist/);
  });
});

describe("license files and the page's Content-Security-Policy", () => {
  function page(html: string) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "troupe-licenses-")));
    dirs.push(root);
    writeFileSync(join(root, "index.html"), html);
    return root;
  }

  it("copies the licenses into the build, wherever --outDir puts it", async () => {
    const root = page("<!doctype html><html><head></head><body></body></html>");
    // A relative outDir, as `vite build --outDir` passes it.
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [licenseFiles()],
      build: { outDir: "elsewhere", rollupOptions: { input: join(root, "index.html") } },
    });
    expect(readFileSync(join(root, "elsewhere", "licenses", "LICENSE.txt"), "utf8")).toMatch(/^MIT License/);
    expect(readFileSync(join(root, "elsewhere", "licenses", "THIRD_PARTY_NOTICES.txt"), "utf8")).toMatch(
      /^# Third-party notices/,
    );
    expect(readFileSync(join(root, "elsewhere", "licenses", "GPL-3.0.txt"), "utf8")).toContain(
      "GNU GENERAL PUBLIC LICENSE\n                       Version 3, 29 June 2007",
    );
  });

  it("puts the policy after the charset, with the hash of each inline script and no frame-ancestors", async () => {
    const root = page(
      '<!doctype html><html><head><title>t</title><meta charset="utf-8" /><script>window.x = 1;</script><script type="application/ld+json">{}</script></head><body></body></html>',
    );
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [metaContentSecurityPolicy()],
      build: { outDir: "dist", rollupOptions: { input: join(root, "index.html") } },
    });
    const html = readFileSync(join(root, "dist", "index.html"), "utf8");
    expect(html).toMatch(/<head>\s*<meta charset="utf-8" \/>\s*<meta http-equiv="Content-Security-Policy"/);
    const policy = /content="([^"]+)"/.exec(html)![1]!;
    expect(policy.match(/'sha256-/g)).toHaveLength(1);
    expect(policy).toContain("'sha256-");
    expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval' 'sha256-");
    expect(policy).not.toContain("frame-ancestors");
    expect(html.match(/charset/g)).toHaveLength(1);
  });
});

describe("actor pictures in vite dev", () => {
  function serve(url: string, headers: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), "troupe-cast-dev-"));
    dirs.push(root);
    mkdirSync(join(root, "lea-01", "v1"), { recursive: true });
    writeFileSync(join(root, "lea-01", "v1", "front.webp"), "RIFF-front");
    writeFileSync(join(root, "lea-01", "v1", "voice.webm"), "0123456789");
    writeFileSync(join(root, "secret.txt"), "no");
    const sent: { type?: string; body?: string; status?: number; range?: string; next: boolean } = { next: false };
    const res = {
      statusCode: 200,
      setHeader: (name: string, v: string) => {
        if (name === "Content-Type") sent.type = v;
        if (name === "Content-Range") sent.range = v;
      },
      end(b: Buffer) {
        sent.body = b.toString();
        if (this.statusCode !== 200) sent.status = this.statusCode;
      },
    };
    actorPicturesMiddleware("/troupe/", root)({ url, headers } as never, res as never, () => (sent.next = true));
    return sent;
  }

  it("serves a picture with its type", () => {
    expect(serve("/troupe/actors/lea-01/v1/front.webp?x=1")).toEqual({
      type: "image/webp",
      body: "RIFF-front",
      next: false,
    });
  });

  it("serves a voice sample, in byte ranges when asked as Safari does", () => {
    expect(serve("/troupe/actors/lea-01/v1/voice.webm")).toEqual({
      type: "audio/webm",
      body: "0123456789",
      next: false,
    });
    expect(serve("/troupe/actors/lea-01/v1/voice.webm", { range: "bytes=0-1" })).toEqual({
      type: "audio/webm",
      body: "01",
      status: 206,
      range: "bytes 0-1/10",
      next: false,
    });
    expect(serve("/troupe/actors/lea-01/v1/voice.webm", { range: "bytes=4-" })).toMatchObject({
      body: "456789",
      range: "bytes 4-9/10",
    });
  });

  it("passes anything else on: other paths, other files, escapes and malformed URLs", () => {
    for (const url of [
      "/troupe/app/",
      "/troupe/actors/secret.txt",
      "/troupe/actors/..%2F..%2Fetc%2Fpasswd.webp",
      "/troupe/actors/%E0%A4%A.webp",
    ]) {
      expect(serve(url), url).toEqual({ next: true });
    }
  });
});

describe("vite preview, answering like GitHub Pages", () => {
  function serve(url: string) {
    const out = mkdtempSync(join(tmpdir(), "troupe-pages-"));
    dirs.push(out);
    writeFileSync(join(out, "404.html"), "<p>the app</p>");
    writeFileSync(join(out, "sw.js"), "");
    mkdirSync(join(out, "app"));
    writeFileSync(join(out, "app", "index.html"), "");
    const sent: { status?: number; body?: string; next?: boolean } = {};
    const res = {
      statusCode: 200,
      setHeader() {},
      end: (body: Buffer) => Object.assign(sent, { status: res.statusCode, body: body.toString() }),
    };
    pagesNotFoundMiddleware("/troupe/", out)({ url } as never, res as never, () => (sent.next = true));
    return sent;
  }

  it("passes files and folders with an index on, and paths outside the base", () => {
    for (const url of ["/troupe/sw.js", "/troupe/app/", "/troupe/app?x=1", "/elsewhere/%E0%A4%A"])
      expect(serve(url), url).toEqual({ next: true });
  });

  it("answers anything else with 404.html and a 404, malformed URLs included", () => {
    for (const url of ["/troupe/app/projects/123", "/troupe/%E0%A4%A", "/troupe/app/%"])
      expect(serve(url), url).toEqual({ status: 404, body: "<p>the app</p>" });
  });
});

describe("landing page", () => {
  // A landing page and another page, built the way the site builds them.
  async function site(html: string) {
    // The real path: Vite names pages from it (macOS's tmpdir is a symlink).
    const root = realpathSync(mkdtempSync(join(tmpdir(), "troupe-landing-")));
    dirs.push(root);
    writeFileSync(join(root, "index.html"), html);
    mkdirSync(join(root, "app"));
    writeFileSync(
      join(root, "app", "index.html"),
      "<!doctype html><html><head><title>%SITE_URL%</title></head><body><!--troupe:cast--></body></html>",
    );
    // Léa has thumbnails, Sam only the full picture.
    const portraits = join(root, "cast");
    mkdirSync(join(portraits, "lea-01", "v1"), { recursive: true });
    mkdirSync(join(portraits, "sam-13", "v1"), { recursive: true });
    for (const file of ["front.webp", "front-160.webp", "front-320.webp"])
      writeFileSync(join(portraits, "lea-01", "v1", file), "RIFF");
    writeFileSync(join(portraits, "sam-13", "v1", "front.webp"), "RIFF");
    const outDir = join(root, "dist");
    await build({
      root,
      base: "/troupe/",
      configFile: false,
      logLevel: "silent",
      plugins: [
        landingPage({
          base: "/troupe/",
          siteUrl: "https://example.org/troupe/",
          repoUrl: "https://git.example.org/me/troupe",
          portraitsDir: portraits,
          cast: [
            { slug: "lea-01", name: "Léa" },
            { slug: "sam-13", name: "Sam & <co>" },
          ],
        }),
      ],
      build: {
        outDir,
        rollupOptions: { input: { landing: join(root, "index.html"), app: join(root, "app", "index.html") } },
      },
    });
    return {
      landing: readFileSync(join(outDir, "index.html"), "utf8"),
      app: readFileSync(join(outDir, "app", "index.html"), "utf8"),
      robots: readFileSync(join(outDir, "robots.txt"), "utf8"),
      sitemap: readFileSync(join(outDir, "sitemap.xml"), "utf8"),
    };
  }

  it("fills in the site's address and the repository's, on the landing page only", async () => {
    const { landing, app } = await site(
      '<!doctype html><html><head><meta property="og:image" content="%SITE_URL%social.png" /><link rel="canonical" href="%SITE_URL%" /></head><body><a href="%REPO_URL%/blob/main/docs/SELF-HOSTING.md">Guide</a><a href="%BASE%app/">App</a></body></html>',
    );
    expect(landing).toContain('<meta property="og:image" content="https://example.org/troupe/social.png" />');
    expect(landing).toContain('<link rel="canonical" href="https://example.org/troupe/" />');
    expect(landing).toContain('href="https://git.example.org/me/troupe/blob/main/docs/SELF-HOSTING.md"');
    expect(landing).toContain('href="/troupe/app/"');
    expect(app).toContain("<title>%SITE_URL%</title>");
  });

  it("describes the site to search engines at the configured address", async () => {
    const page = readFileSync(join(import.meta.dirname, "index.html"), "utf8");
    const { landing, robots, sitemap } = await site(
      page.replace(
        /<link rel="(?:icon|preload)"[^>]*>|<script type="module"[^>]*><\/script>|<body>[\s\S]*<\/body>/g,
        "",
      ),
    );
    for (const tag of [/<title>/g, /name="description"/g, /rel="canonical"/g, /"og:title"/g])
      expect(landing.match(tag)).toHaveLength(1);
    const [json] = [...landing.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((m) => m[1]!);
    expect(JSON.parse(json!)).toMatchObject({
      url: "https://example.org/troupe/",
      sameAs: "https://git.example.org/me/troupe",
    });
    expect(robots).toContain("Sitemap: https://example.org/troupe/sitemap.xml\n");
    expect(sitemap).toContain("<loc>https://example.org/troupe/</loc>");
    expect(sitemap).toContain("<loc>https://example.org/troupe/fr/</loc>");
  });

  it.each(["index.html", "public/fr/index.html", "app/index.html"])(
    "%s has one h1 and a description short enough to be shown whole",
    (path) => {
      const page = readFileSync(join(import.meta.dirname, path), "utf8");
      expect(page.match(/<h1[ >]/g)).toHaveLength(1);
      const description = /<meta name="description" content="([^"]*)"/.exec(page)?.[1] ?? "";
      expect(description.length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(155);
    },
  );

  it("names the French page and the landing page as translations of each other", () => {
    const landing = readFileSync(join(import.meta.dirname, "index.html"), "utf8");
    const french = readFileSync(join(import.meta.dirname, "public/fr/index.html"), "utf8");
    for (const [lang, path] of [
      ["en", ""],
      ["fr", "fr/"],
      ["x-default", ""],
    ]) {
      expect(landing).toContain(`<link rel="alternate" hreflang="${lang}" href="%SITE_URL%${path}" />`);
      expect(french).toContain(`<link rel="alternate" hreflang="${lang}" href="https://troupe.maxgfr.fr/${path}">`);
    }
    expect(french).toContain('<link rel="canonical" href="https://troupe.maxgfr.fr/fr/">');
  });

  it("lists the cast from the catalog, with the pictures the site serves", async () => {
    const { landing, app } = await site(
      "<!doctype html><html><head></head><body><ul><!--troupe:cast--></ul></body></html>",
    );
    // Thumbnails when the cast folder has them, the full picture otherwise.
    expect(landing).toContain(
      '<img src="/troupe/actors/lea-01/v1/front-320.webp" srcset="/troupe/actors/lea-01/v1/front-160.webp 160w, /troupe/actors/lea-01/v1/front-320.webp 320w, /troupe/actors/lea-01/v1/front.webp 768w" sizes="(min-width: 1240px) 106px, (min-width: 720px) 14vw, 30vw" alt="" width="768" height="768" loading="lazy" decoding="async" />',
    );
    expect(landing).toContain(
      '<img src="/troupe/actors/sam-13/v1/front.webp" alt="" width="768" height="768" loading="lazy" decoding="async" />',
    );
    expect(landing).toContain("<span>Léa</span>");
    // Names are text, never markup.
    expect(landing).toContain("<span>Sam &amp; &lt;co&gt;</span>");
    expect(landing.match(/<li>/g)).toHaveLength(2);
    expect(app).toContain("<!--troupe:cast-->");
  });

  it("points %ACTOR_THUMB:<slug>% at the smallest picture the cast folder has", async () => {
    const { landing } = await site(
      '<!doctype html><html><head></head><body><img src="%ACTOR_THUMB:lea-01%" alt="" /><img src="%ACTOR_THUMB:sam-13%" alt="" /></body></html>',
    );
    expect(landing).toContain('<img src="/troupe/actors/lea-01/v1/front-160.webp" alt="" />');
    expect(landing).toContain('<img src="/troupe/actors/sam-13/v1/front.webp" alt="" />');
  });
});

describe("landing page settings", () => {
  it("defaults to the project's own addresses", () => {
    expect(parseLandingConfig({})).toEqual({
      siteUrl: "https://troupe.maxgfr.fr/",
      repoUrl: "https://github.com/maxgfr/troupe",
    });
  });

  it("takes a fork's addresses, normalised", () => {
    expect(
      parseLandingConfig({
        VITE_SITE_URL: "https://me.github.io/studio",
        VITE_REPO_URL: "https://github.com/me/studio/",
      }),
    ).toEqual({
      siteUrl: "https://me.github.io/studio/",
      repoUrl: "https://github.com/me/studio",
    });
  });

  it("refuses an address that is not an absolute http(s) URL", () => {
    expect(() => parseLandingConfig({ VITE_SITE_URL: "/troupe/" })).toThrow(/VITE_SITE_URL/);
    expect(() => parseLandingConfig({ VITE_REPO_URL: "javascript:alert(1)" })).toThrow(/VITE_REPO_URL/);
  });
});

describe("base path", () => {
  it("serves the site under /troupe/ unless told otherwise", () => {
    expect(parseBasePath(undefined)).toBe("/troupe/");
    expect(parseBasePath("")).toBe("/troupe/");
  });

  it("takes another path, with the slashes it needs", () => {
    expect(parseBasePath("/")).toBe("/");
    expect(parseBasePath("studio")).toBe("/studio/");
    expect(parseBasePath("/my-studio/web/")).toBe("/my-studio/web/");
  });

  it("refuses anything but a plain path", () => {
    for (const bad of ["https://example.com/", "/a b/", "/../", "/a//b/", "/a?b/", "/$x/"]) {
      expect(() => parseBasePath(bad)).toThrow(/VITE_BASE/);
    }
  });
});

describe("font preloads", () => {
  type Hook = (html: string, ctx: { bundle?: Record<string, { fileName: string }> }) => unknown;
  const run = (plugin: ReturnType<typeof fontPreloads>, files: string[]) =>
    (plugin.transformIndexHtml as unknown as { handler: Hook }).handler("", {
      bundle: Object.fromEntries(files.map((f) => [f, { fileName: f }])),
    });

  it("preloads the built files of the faces the first paint uses, under the base, and nothing else", () => {
    const tags = run(
      fontPreloads({ base: "/troupe/", match: [/geist-latin-wght/, /bricolage-grotesque-latin-wght/] }),
      [
        "assets/geist-latin-wght-normal-abc.woff2",
        "assets/geist-latin-ext-wght-normal-def.woff2",
        "assets/bricolage-grotesque-latin-wght-normal-ghi.woff2",
        "assets/jetbrains-mono-latin-wght-normal-jkl.woff2",
        "assets/app.js",
      ],
    );
    expect(tags).toEqual([
      {
        tag: "link",
        attrs: {
          rel: "preload",
          as: "font",
          type: "font/woff2",
          crossorigin: "",
          href: "/troupe/assets/geist-latin-wght-normal-abc.woff2",
        },
        injectTo: "head",
      },
      {
        tag: "link",
        attrs: {
          rel: "preload",
          as: "font",
          type: "font/woff2",
          crossorigin: "",
          href: "/troupe/assets/bricolage-grotesque-latin-wght-normal-ghi.woff2",
        },
        injectTo: "head",
      },
    ]);
  });

  it("adds nothing in development, where nothing is bundled", () => {
    expect(
      (fontPreloads({ base: "/", match: [/geist/] }).transformIndexHtml as unknown as { handler: Hook }).handler(
        "",
        {},
      ),
    ).toEqual([]);
  });
});
