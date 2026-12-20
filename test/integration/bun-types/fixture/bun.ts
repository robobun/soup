import type { BunFile, BunPlugin, FileBlob } from "bun";
import * as tsd from "./utilities";
{
  const _plugin: BunPlugin = {
    name: "asdf",
    setup() {},
  };
  _plugin;
}

{
  // tslint:disable-next-line:no-void-expression
  const arg = Bun.plugin({
    name: "arg",
    setup() {},
  });

  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
  tsd.expectType<void>(arg);
}

{
  // tslint:disable-next-line:no-void-expression
  const arg = Bun.plugin({
    name: "arg",
    async setup() {},
  });

  tsd.expectType<Promise<void>>(arg);
}

{
  const f = Bun.file("asdf");
  tsd.expectType<BunFile>(f);
  tsd.expectType<FileBlob>(f);
}
{
  const f = Bun.file("asdf.lock");
  tsd.expectType(f.lock()).is<Promise<Bun.FileLock>>();
  tsd.expectType(f.lock({ signal: AbortSignal.timeout(1000) })).is<Promise<Bun.FileLock>>();
  tsd.expectType(f.tryLock()).is<Promise<Bun.FileLock | null>>();
  const lock = {} as Bun.FileLock;
  tsd.expectType(lock.unlock()).is<void>();
  lock[Symbol.dispose]();
  // @ts-expect-error signal is an AbortSignal
  f.lock({ signal: 1000 });
  // @ts-expect-error tryLock() does not wait, so it has no signal
  f.tryLock({ signal: AbortSignal.timeout(1000) });
  // @ts-expect-error a Blob that is no file has no lock
  new Blob(["bytes"]).lock();
}
{
  Bun.spawn(["anything"], {
    env: process.env,
  });
  Bun.spawn(["anything"], {
    env: { ...process.env },
  });
  Bun.spawn(["anything"], {
    env: { ...process.env, dummy: "" },
  });
}
{
  Bun.TOML.parse("asdf = asdf");
}

DOMException;

tsd
  .expectType(
    Bun.secrets.get({
      service: "hey",
      name: "hey",
    }),
  )
  .is<Promise<string | null>>();

tsd
  .expectType(
    Bun.secrets.set({
      service: "hey",
      name: "hey",
      value: "hey",
      allowUnrestrictedAccess: true,
    }),
  )
  .is<Promise<void>>();

Bun.secrets.set({ service: "hey", name: "hey", value: "hey", persist: "local" });
Bun.secrets.set({ service: "hey", name: "hey", value: "hey", persist: "enterprise" });
Bun.secrets.set({ service: "hey", name: "hey", value: "hey", persist: undefined });
// @ts-expect-error - Bun does not expose CRED_PERSIST_SESSION
Bun.secrets.set({ service: "hey", name: "hey", value: "hey", persist: "session" });

tsd
  .expectType(
    Bun.secrets.delete({
      service: "hey",
      name: "hey",
    }),
  )
  .is<Promise<boolean>>();

tsd
  .expectType(
    Bun.mmap("./data.bin", {
      shared: true,
      sync: false,
      offset: 4096,
      size: 1024,
    }),
  )
  .is<Uint8Array<ArrayBuffer>>();

tsd.expectType(Bun.mmap("./data.bin", { offset: 4096 })).is<Uint8Array<ArrayBuffer>>();
tsd.expectType(Bun.mmap("./data.bin", { size: 1024 })).is<Uint8Array<ArrayBuffer>>();

declare const webview: Bun.WebView;
tsd.expectType(webview.goBack()).is<Promise<void>>();
tsd.expectType(webview.goForward()).is<Promise<void>>();

tsd.expectType(Bun.semver.parse("1.2.3")).is<Bun.semver.Version | null>();
tsd.expectType(Bun.semver.parse(undefined)).is<Bun.semver.Version | null>();
tsd.expectType(Bun.semver.parse("1.2.3")!.prerelease).is<(string | number)[]>();
tsd.expectType(Bun.semver.parse("1.2.3")!.build).is<string[]>();
tsd.expectType(Bun.semver.parse("1.2.3")!.version).is<string>();
tsd.expectType(Bun.semver.inc("1.2.3", "minor")).is<string | null>();
tsd.expectType(Bun.semver.inc("1.2.3", "prerelease", "beta", "1")).is<string | null>();
tsd.expectType(Bun.semver.inc("1.2.3", "prerelease", "beta", false)).is<string | null>();
// @ts-expect-error release must be one of the node-semver release types
Bun.semver.inc("1.2.3", "bump");
tsd.expectType(Bun.semver.maxSatisfying(["1.2.3", "1.3.0"], "^1.0.0")).is<string | null>();
tsd.expectType(Bun.semver.minSatisfying(["1.2.3", "1.3.0"], "^1.0.0")).is<string | null>();
tsd.expectType(Bun.semver.valid("v1.2.3")).is<string | null>();
tsd.expectType(Bun.semver.clean("=v1.2.3")).is<string | null>();
tsd.expectType(Bun.semver.clean(undefined)).is<string | null>();
tsd.expectType(Bun.semver.coerce("v2")).is<string | null>();
tsd.expectType(Bun.semver.coerce(2)).is<string | null>();
tsd.expectType(Bun.semver.coerce("1.2.3.4-rc", { rtl: true, includePrerelease: true })).is<string | null>();
// @ts-expect-error there is no `loose` option
Bun.semver.coerce("v2", { loose: true });

new Bun.Glob("**/*.ts").scan({ ignore: "node_modules/**" }) satisfies AsyncIterableIterator<string>;
new Bun.Glob("**/*.ts").scanSync({ ignore: ["node_modules/**", "dist/**"] }) satisfies IterableIterator<string>;
// @ts-expect-error ignore takes glob pattern strings
new Bun.Glob("**/*.ts").scanSync({ ignore: /node_modules/ });
new Bun.Glob(["**/*.ts", "package.json", "!**/*.test.ts"]).match("src/index.ts") satisfies boolean;
new Bun.Glob(["**/*.ts", "package.json"]).scan(".") satisfies AsyncIterableIterator<string>;
new Bun.Glob([] as string[]).scanSync({ cwd: "." }) satisfies IterableIterator<string>;
new Bun.Glob(["**/*.ts", "package.json"] as const) satisfies Bun.Glob;
declare const oneOrSeveralPatterns: string | readonly string[];
new Bun.Glob(oneOrSeveralPatterns) satisfies Bun.Glob;
// @ts-expect-error every pattern of the list is a string
new Bun.Glob(["**/*.ts", 1]);
// @ts-expect-error the patterns are an array, not any iterable
new Bun.Glob(new Set(["**/*.ts"]));

tsd.expectType(Bun.unescapeHTML("&lt;b&gt;")).is<string>();
tsd.expectType(Bun.unescapeHTML("/search?q=1&copy=2", { attribute: true })).is<string>();
// @ts-expect-error options is an object
Bun.unescapeHTML("&amp;", true);

tsd.expectType(Bun.ms("2 days")).is<number | undefined>();
tsd.expectType(Bun.ms(process.env.TIMEOUT || "30s") ?? 30_000).is<number>();
tsd.expectType(Bun.ms(60_000)).is<string>();
tsd.expectType(Bun.ms(60_000, { long: true })).is<string>();
({ long: true }) satisfies Bun.MsOptions;
// The overload for a string is declared last, which is the one that a callback is read as.
tsd.expectType(["1s", "2m"].map(Bun.ms)).is<(number | undefined)[]>();
// @ts-expect-error a string has no options
Bun.ms("2 days", { long: true });
// @ts-expect-error long is a boolean
Bun.ms(60_000, { long: "yes" });
// @ts-expect-error the value is a string or a number
Bun.ms(60_000n);

tsd.expectType(Bun.markdown.frontmatter("---\ntitle: a\n---\n# b\n")).is<Bun.markdown.Frontmatter>();
tsd.expectType(Bun.markdown.frontmatter(new Uint8Array()).data).is<Record<string, unknown>>();
tsd.expectType(Bun.markdown.frontmatter("").content).is<string>();
tsd.expectType(Bun.markdown.html("# b", { frontmatter: true })).is<string>();
Bun.markdown.react("# b", undefined, { frontmatter: true, reactVersion: 18 });
// @ts-expect-error frontmatter is a boolean
Bun.markdown.html("# b", { frontmatter: "yaml" });
// @ts-expect-error the input is a string or a buffer
Bun.markdown.frontmatter(1);

tsd.expectType(Bun.Cookie.sign("value", "secret")).is<string>();
tsd.expectType(Bun.Cookie.sign("value", new Uint8Array(32))).is<string>();
tsd.expectType(Bun.Cookie.unsign("value.signature", "secret")).is<string | null>();
tsd.expectType(Bun.Cookie.unsign(new Bun.CookieMap().get("session"), new ArrayBuffer(32))).is<string | null>();
tsd.expectType(new Bun.CookieMap().getSigned("session", "secret")).is<string | null>();
new Bun.CookieMap().setSigned("session", "value", "secret", { httpOnly: true, maxAge: 3600 });
// @ts-expect-error a secret is needed
Bun.Cookie.sign("value");
// @ts-expect-error a secret is a string or a buffer
new Bun.CookieMap().getSigned("session", 1);
