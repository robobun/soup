// Prints what `module.findPackageJSON()` answers or throws for each case below, a line for each.
//
// It runs the same under Node.js, and that is how the file beside it was written, on Linux:
//
//   node find-package-json-fixture.cjs "$(mktemp -d)" > find-package-json-fixture.node-v26.12.1.txt
//
// `node-module-module.test.js` runs it with Bun and compares the two.
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { findPackageJSON } = require("node:module");

const root = fs.realpathSync(process.argv[2]);
const P = (...parts) => path.join(root, ...parts);
const write = (file, text = "") => {
  fs.mkdirSync(path.dirname(P(file)), { recursive: true });
  fs.writeFileSync(P(file), text);
};
const json = (file, value) => write(file, JSON.stringify(value));

json("package.json", { name: "root" });
json("app/package.json", { name: "app", exports: "./index.js" });
write("app/src/test.mjs");
write("app/src/index.js");
write("app/src/lib/util.js");
write("app/nested/deep/f.js");
json("app/node_modules/dep/package.json", { name: "dep", main: "lib/index.js" });
write("app/node_modules/dep/lib/index.js");
json("app/node_modules/dep/lib/package.json", {});
fs.mkdirSync(P("app/node_modules/nopkg"), { recursive: true });
write("app/node_modules/afile", "x");
write("app/node_modules/loose.js");
json("app/node_modules/@scope/types-only/package.json", { name: "@scope/types-only", types: "./i.d.ts" });
json("app/node_modules/exports-only/package.json", { name: "exports-only", exports: { "./sub": "./sub.js" } });
write("app/node_modules/broken/package.json", "{ not json");
write("app/node_modules/broken/lib/index.js");
json("app/node_modules/my pkg/package.json", { name: "my pkg" });
json("app/node_modules/pkgé/package.json", { name: "pkgé" });
json("node_modules/afile/package.json", { name: "afile" });
json("node_modules/outer/package.json", { name: "outer" });
json("real-pkgs/linked/package.json", { name: "linked" });
write("real-pkgs/linked/index.js");
fs.symlinkSync("../../real-pkgs/linked", P("app/node_modules/linked"));

// A package answers for its own name if its "exports" is a string, an array or an object.
for (const [name, exports] of Object.entries({
  true: true,
  false: false,
  zero: 0,
  null: null,
  emptystr: "",
  obj: {},
  arr: [],
  str: "./x.js",
  // An object that no `import` can use is an object.
  mixed: { "import": "./a.js", "./sub": "./b.js" },
  dotmixed: { ".": "./a.js", "types": "./a.d.ts" },
})) {
  json(`selfref/${name}/package.json`, { name: "sr", exports });
  write(`selfref/${name}/src/x.js`);
}
json("selfref/node_modules/sr/package.json", { name: "sr" });
json("nameless/package.json", { name: "outer-named", exports: "./x" });
json("nameless/inner/package.json", { exports: "./y" });
write("nameless/inner/x.js");

// What is in a `package.json`. Node.js refuses more of these than Bun's resolver does.
const manifests = {
  "plain": '{"name":"m"}',
  "bom": '\ufeff{"name":"m","exports":"./f.js"}',
  "name-number": '{"name":5}',
  "name-null": '{"name":null}',
  "type-number": '{"type":5}',
  "top-array": "[]",
  "top-null": "null",
  "top-string": '"str"',
  "top-number": "42",
  "nested-trailing-comma": '{"name":"m","foo":{"a":1,},"exports":"./f.js"}',
  "top-trailing-comma": '{"name":"m",}',
  "comment": '{"name":"m" /* c */ }',
  "garbage-after": '{"name":"m"} trailing',
  "empty": "",
  "ws": "   ",
  "dup-exports": '{"name":"m","exports":"./a.js","exports":null}',
  "exports-bad-nested": '{"name":"m","exports":{"a":1,}}',
  "invalid-utf8": Buffer.from('{"name":"m","x":"\xff"}', "latin1"),
  // Node.js looks at the values that it reads. Bun's resolver parses the file.
  "unquoted-version": '{"name":"m","version":1.0.0,"exports":"./f.js"}',
  // Node.js takes the last of two, Bun's resolver the first.
  "name-twice": '{"name":"zz","name":"m","exports":"./f.js"}',
  "utf16": Buffer.from('\ufeff{"name":"m","exports":"./f.js"}', "utf16le"),
};
for (const [name, text] of Object.entries(manifests)) {
  write(`manifests/${name}/package.json`, text);
  write(`manifests/${name}/f.js`);
}
fs.mkdirSync(P("manifests/isdir/package.json"), { recursive: true });
write("manifests/isdir/f.js");
json("manifests/node_modules/m/package.json", { name: "m" });
// Node.js goes on after a `package.json` that it throws for, and its error is for the last one on the way up.
write("twice/package.json", "{ not json");
write("twice/inner/package.json", "{ no json either");
write("twice/inner/f.js");
write("twice/inner/f.mjs");

json("sym/realdir/package.json", { name: "realdir" });
write("sym/realdir/f.js");
fs.symlinkSync("realdir", P("sym/link"));
fs.symlinkSync("realdir/f.js", P("sym/flink.js"));
fs.symlinkSync("nowhere", P("sym/dangling"));

json("special/100%/a#b/c?d/sp ace/package.json", { name: "special" });
write("special/100%/a#b/c?d/sp ace/f.js");
json("special/100%/a#b/c?d/sp ace/node_modules/dep/package.json", { name: "dep" });

// Only on a file system that tells the two names apart is a `Package.json` no `package.json`.
write("spelling/other/Package.json", '{"name":"other-spelling"}');
write("spelling/other/f.js");
write("spelling/bad/Package.json", "{ not json");
write("spelling/bad/f.js");
json("spelling/package.json", { name: "spelling" });
// A directory beside a `package.json`, with its name in another case.
fs.mkdirSync(P("spelling/beside/PACKAGE.JSON"), { recursive: true });
json("spelling/beside/package.json", { name: "beside", exports: "./f.js" });
write("spelling/beside/f.js");

// Two names that differ by case only: one is a file of the package, the other a link into another package.
json("case/pkg/package.json", { name: "case-pkg" });
write("case/pkg/F.js");
json("case/other/package.json", { name: "case-other" });
write("case/other/real.js");
fs.symlinkSync("../other/real.js", P("case/pkg/f.js"));
json("case2/pkg/package.json", { name: "case2-pkg" });
write("case2/pkg/f.js");
json("case2/other/package.json", { name: "case2-other" });
write("case2/other/real.js");
fs.symlinkSync("../other/real.js", P("case2/pkg/F.js"));

// A `package.json` that is there and that nothing can read.
write("loop/f.js");
fs.symlinkSync("package.json", P("loop/package.json"));

json("links/apps/web/package.json", { name: "web" });
write("links/apps/web/main.js", "module.exports = 1;");
json("links/packages/a/package.json", { name: "a" });
write("links/packages/a/src/index.js");
json("links/one/package.json", { name: "one" });
write("links/one/f.js");
json("links/two/package.json", { name: "two" });
write("links/two/real.js");

for (const dir of ["seq/bare/src", "seq/bare/node_modules", "seq/path/a", "seq/self/src", "seq/path2/a", "seq/absent"])
  fs.mkdirSync(P(dir), { recursive: true });
write("seq/bare/src/a.js");
json("seq/path/package.json", { name: "seq-path" });
write("seq/path/a/f.js");
write("seq/path/a/g.js");
json("seq/path2/package.json", { name: "seq-path2" });
json("seq/path2/a/package.json", { name: "seq-path2-a" });
write("seq/path2/a/f.js");
json("seq/self/package.json", { name: "seq-self" });
write("seq/self/src/x.js");
write("seq/late/src/a.js");
write("seq/repair/package.json", "{ not json");
write("seq/repair/f.js");

// Node.js adds a hint to one of its errors if `require()` from the working directory finds the
// specifier. Nothing is found from here.
fs.mkdirSync(P("cwd"));
process.chdir(P("cwd"));

const shown = text =>
  String(text)
    .split(pathToFileURL(root).pathname)
    .join("<root>")
    .split(root)
    .join("<root>")
    .replace(/a{1000,}/g, "<long>");
const show = call => {
  try {
    const result = call();
    return "=> " + (typeof result === "string" ? shown(result) : `(${typeof result}) ${String(result)}`);
  } catch (error) {
    if (!(error instanceof Error)) return "!! not an error: " + String(error);
    const own = [];
    for (const key of ["input", "base", "url", "module"]) if (key in error) own.push(`${key}=${shown(error[key])}`);
    if (error.cause) own.push(`cause=${error.cause.code ?? error.cause.name}`);
    // Node.js shows 128 characters of the value of an ERR_INVALID_ARG_VALUE, and where that ends depends on the
    // length of the root. `node-module-module.test.js` has a case for it.
    const message = shown(error.message)
      .replace(/\n/g, "\\n")
      .replace(/ Received '<root>[^]*$/, " Received <a path below the root>");
    return `!! ${error.constructor.name} ${error.code} | ${message}${own.length ? " | " + own.join(" ") : ""}`;
  }
};
const print = (label, call) => console.log(label.padEnd(46), show(call).replaceAll("\0", "\\0"));
const find = (specifier, base) => () =>
  base === undefined ? findPackageJSON(specifier) : findPackageJSON(specifier, base);

const base = P("app/src/test.mjs");
const baseURL = pathToFileURL(base).href;
// Longer than a path can be.
const long = Buffer.alloc(100_000, "a").toString();

// The arguments
print("args none", () => findPackageJSON());
print("spec symbol", find(Symbol("s"), base));
// prettier-ignore
print("spec throwing toString", find({ toString() { throw new RangeError("boom"); } }, base));
// prettier-ignore
print("spec object w/ toString", find({ toString() { return "dep"; } }, base));
print("spec null", find(null, base));
print("spec undefined w/ base", () => findPackageJSON(undefined, base));
print("spec 42", find(42, base));
print("spec array ['dep']", find(["dep"], base));
print("base explicit undefined", () => findPackageJSON(baseURL, undefined));
for (const [name, value] of [
  ["null", null],
  ["{}", {}],
  ["[]", []],
  ["symbol", Symbol()],
  ["fn", function fn() {}],
  ["true", true],
  ["false", false],
  ["1", 1],
  ["0", 0],
])
  print(`base invalid ${name} (spec '')`, () => findPackageJSON("", value));
print("base duck {href,protocol}", find("dep", { href: baseURL, protocol: "file:" }));
// prettier-ignore
print("base duck w/ toString", find("dep", { href: baseURL, protocol: "file:", toString() { return baseURL; } }));
print("base String object", find("dep", new String(base)));
print("base ''", find("dep", ""));
print("base '.'", find("dep", "."));
print("base 'src/index.js'", find("dep", "src/index.js"));
print("base https (bare)", find("dep", "https://example.com/a/b.js"));
print("base https (rel)", find("./x.js", "https://example.com/a/b.js"));
print("base https (invalid name)", find(".hidden", "https://example.com/a/b.js"));
print("base data: (bare)", find("dep", "data:text/javascript,1"));
print("base data: (rel)", find("./x", "data:text/javascript,1"));
print("base node: (bare)", find("dep", "node:fs"));
print("base file://[", find("dep", "file://["));
print("base dir no slash", find("dep", P("app/src")));
print("base dir with slash", find("dep", P("app/src") + "/"));
print("base dir no slash (rel .)", find(".", P("app/nested")));
print("base dir with slash (rel .)", find(".", P("app/nested") + "/"));
print("base dir url with slash (rel .)", find(".", pathToFileURL(P("app/nested") + "/").href));
print("base dir with slash (rel ..)", find("..", P("app/nested") + "/"));
print("base with // and ..", find("dep", P("app") + "//src/../src/test.mjs"));
print("base url w/ query+hash", find("dep", baseURL + "?q=1#h"));
print("base url upper-case scheme", find("dep", baseURL.replace("file:", "FILE:")));
print("base URL object", find("dep", new URL(baseURL)));
print("base URL object https", find("dep", new URL("https://example.com/a/b.js")));
print("base URL object x:y", find("dep", new URL("x:y")));
print("base URL object with an own auth", find("dep", Object.assign(new URL(baseURL), { auth: "x" })));
print("base url encoded slash (bare)", find("dep", baseURL.replace("/src/", "/src%2F")));
print("base url encoded slash (rel)", find("./x.js", baseURL.replace("/src/", "/src%2F")));
print("base url encoded slash (invalid)", find(".hidden", baseURL.replace("/src/", "/src%2F")));
print("base url encoded backslash (bare)", find("dep", baseURL.replace("/src/", "/src%5C")));
print("base url encoded backslash (rel)", find("./x.js", baseURL.replace("/src/", "/src%5C")));
print("base url host (rel)", find("./x.js", "file://example.com" + base));
print("base url host (invalid)", find(".hidden", "file://example.com" + base));
print("no base: bare", find("dep"));
print("no base: rel", find(".."));
print("no base: abs path", find(base));
print("no base: file url", find(baseURL));
print("no base: URL obj", find(new URL(baseURL)));
print("no base: .hidden", find(".hidden"));
print("no base: ''", find(""));
print("no base: node:fs", find("node:fs"));
print("no base: data:", find("data:text/javascript,export{}"));
print("extra args ignored", () => findPackageJSON("dep", base, 1, 2, 3));

// A bare specifier: the `package.json` of the package
// prettier-ignore
for (const specifier of [
  "dep", "dep/does/not/exist", "dep/", "dep//x", "nopkg", "afile", "@scope/types-only", "@scope/types-only/sub",
  "exports-only", "exports-only/sub", "broken", "linked", "app", "app/sub", "nope", "fs", "bun", "outer", "my pkg",
  "pkgé", "@scope", "@scope/", "@scope/missing/sub.js", "@/x", "@", "a%b", "a\\b", "dep\\sub", ".hidden", "..hidden",
  "...", ".x/y", "dep?v=1", "dep#frag", "😀abcdefghijkl#x", "#internal", "#", "?q", "de\0p", "dep\0x", " dep", "dep ",
  "~", "*", "a:b", "c:foo", "C:\\x\\y", "node:fs", "bun:sqlite", "data:text/plain,1", "https://example.com/x", "file:",
  "file:relative", "file:///", "file://host/abs/x.js", "file://[", "null", "undefined", "123",
])
  print(`bare ${JSON.stringify(specifier)}`, find(specifier, base));
print("bare from nonexistent base", find("dep", P("app/ghost/dir/x.js")));
print("bare from nonexistent deep", find("outer", P("ghost/a/b/c/d/x.js")));
print("bare from base with NUL", find("dep", P("app/src/x\0y/index.js")));
print("bare, base in node_modules", find("dep", P("app/node_modules/dep/lib/index.js")));
print("bare, long name", find(long, base));
print("bare, long base", find("dep", P("app", long, "x.js")));
// prettier-ignore
for (const name of ["true", "false", "zero", "null", "emptystr", "obj", "arr", "str", "mixed", "dotmixed"])
  print(`selfref exports=${name}`, find("sr", P("selfref", name, "src/x.js")));
print("selfref nameless nearest", find("outer-named", P("nameless/inner/x.js")));
print("selfref from outer", find("outer-named", P("nameless/x.js")));
print("selfref subpath", find("app/sub/path", base));

// A path or a URL: the closest `package.json`
// prettier-ignore
for (const specifier of [
  "", ".", "..", "./", "../", "../..", "../../", "./test.mjs", "./test.mjs/", "./index", "./lib", "./lib/",
  "./nope.js", "./nope/", "../nested", "../nested/", "../missing/", "../missing", "./test.mjs?x=1#h", "./a%2Fb",
  "./a%5Cb", "./a%2fb/", "/", "//", "/nonexistent-zz/x.js", "./src/../test.mjs", ".\\test.mjs", "./te st.mjs",
  "./%74est.mjs", "./test.mjs\0zzz", "./lib\0zzz", "./nope\0zzz",
])
  print(`path ${JSON.stringify(specifier)}`, find(specifier, base));
print("abs file", find(P("app/nested/deep/f.js"), base));
print("abs file, with NUL at the end", find(base + "\0", base));
print("abs package.json", find(P("app/package.json"), base));
print("abs dir no slash", find(P("app"), base));
print("abs dir slash", find(P("app") + "/", base));
print("abs in node_modules root", find(P("app/node_modules/loose.js"), base));
print("abs in dep/lib", find(P("app/node_modules/dep/lib/index.js"), base));
print("abs in package without package.json", find(P("app/node_modules/nopkg") + "/", base));
print("abs in broken", find(P("app/node_modules/broken/lib/index.js"), base));
print("abs node_modules dir/", find(P("app/node_modules") + "/", base));
print("abs node_modules dir", find(P("app/node_modules"), base));
print("abs symlinked pkg file", find(P("app/node_modules/linked/index.js"), base));
print("abs symlinked pkg dir/", find(P("app/node_modules/linked") + "/", base));
print("abs long", find(P("app", long, "x.js"), base));
print("rel long", find("./" + long, base));
print("rel from nonexistent base dir", find("./x.js", P("app/ghost/dir/x.js")));
print("rel from nonexistent sibling", find("./lib/util.js", P("app/src/whatever.ext")));
print("sym link dir file", find(P("sym/link/f.js"), base));
print("sym link dir/", find(P("sym/link") + "/", base));
print("sym link dir (no slash)", find(P("sym/link"), base));
print("sym file link", find(P("sym/flink.js"), base));
print("sym dangling", find(P("sym/dangling"), base));
print("other spelling: path", find("./f.js", P("spelling/other/f.js")));
print("other spelling: bare", find("other-spelling", P("spelling/other/f.js")));
print("other spelling, no manifest: path", find("./f.js", P("spelling/bad/f.js")));
print("other spelling beside it: path", find("./f.js", P("spelling/beside/f.js")));
print("other spelling beside it: own name", find("beside", P("spelling/beside/f.js")));
print("case: file F.js beside link f.js", find(P("case/pkg/F.js"), base));
print("case: link f.js beside file F.js", find(P("case/pkg/f.js"), base));
print("case: file f.js beside link F.js", find(P("case2/pkg/f.js"), base));
print("case: link F.js beside file f.js", find(P("case2/pkg/F.js"), base));
print("package.json links to itself: path", find("./f.js", P("loop/f.js")));
print("package.json links to itself: bare", find("dep", P("loop/f.js")));
print("url file w/ query", find(baseURL + "?a=1", base));
print("URL obj file w/ hash", find(new URL(baseURL + "#h"), base));
print("URL obj x:y", find(new URL("x:y"), base));
print("URL obj https", find(new URL("https://example.com/x.js"), base));
print("url file host", find("file://example.com" + base, base));
print("url file localhost", find("file://localhost" + base, base));
print("url file encoded slash", find(baseURL.replace("test.mjs", "a%2Fb"), base));
print("url file dir/", find(pathToFileURL(P("app/src")).href + "/", base));
print("url file missing", find(pathToFileURL(P("app/src/zz.js")).href, base));

const special = P("special/100%/a#b/c?d/sp ace/f.js");
print("special: bare path base", find("dep", special));
print("special: bare url base", find("dep", pathToFileURL(special).href));
print("special: rel path base", find("./f.js", special));
print("special: abs spec", find(special, base));
print("special: url spec", find(pathToFileURL(special).href));
print("special: raw # in url base", find("dep", "file://" + special));
// `%E9` is no UTF-8, and a `%` before `.` escapes nothing.
print("escape, not UTF-8: bare", find("dep", baseURL.replace("/src/", "/src%E9/")));
print("escape, not UTF-8: rel", find("./x.js", baseURL.replace("/src/", "/src%E9/")));
print("escape, not UTF-8: url", find(baseURL.replace("/src/", "/src%E9/")));
print("escape of nothing: url", find(baseURL.replace("test.mjs", "100%.mjs")));
// For a path from a `node:` URL, `defaultResolve()` of Node.js answers the path as it was given.
print("base node: with a path: rel", find("./x.js", "node:/a/b"));
print("base node: with a path: abs", find("/x.js", "node:/a/b"));
print("base node: with a path: bare", find("dep", "node:/a/b"));

// The nearest `package.json` (for a path) and the scope (for a bare specifier)
for (const name of [...Object.keys(manifests), "isdir"].sort()) {
  print(`manifest ${name}: path`, find("./f.js", P("manifests", name, "f.js")));
  print(`manifest ${name}: bare m`, find("m", P("manifests", name, "f.js")));
  print(`manifest ${name}: bare zz`, find("zz", P("manifests", name, "f.js")));
}

print("two that do not parse: path", find("./f.js", P("twice/inner/f.js")));
print("two that do not parse: path .mjs", find("./f.mjs", P("twice/inner/f.js")));
print("two that do not parse: directory", find("./", P("twice/inner/f.js")));
print("two that do not parse: bare", find("zz", P("twice/inner/f.js")));

// What changes between two calls. Each step is a line, in the order of the calls.
const sequence = (label, steps) =>
  steps.forEach((step, index) => console.log(`${label} #${index + 1}`.padEnd(46), step.replaceAll("\0", "\\0")));
{
  const from = P("seq/bare/src/a.js");
  const steps = [show(find("late", from))];
  fs.mkdirSync(P("seq/bare/node_modules/late"));
  steps.push(show(find("late", from)), show(find("late", from)));
  fs.rmSync(P("seq/bare/node_modules/late"), { recursive: true });
  steps.push(show(find("late", from)));
  // A miss, the package is installed, the same call twice, the package is removed.
  sequence("seq bare: installed, removed", steps);
}
{
  const from = P("seq/late/src/a.js");
  const steps = [show(find("outer", from))];
  fs.mkdirSync(P("seq/late/node_modules/outer"), { recursive: true });
  steps.push(show(find("outer", from)));
  // Found further up, then installed nearer.
  sequence("seq bare: installed nearer", steps);
}
{
  const target = P("seq/path/a/f.js");
  const steps = [show(find(target, base))];
  fs.writeFileSync(P("seq/path/a/package.json"), '{"name":"nearer"}');
  steps.push(show(find(target, base)), show(find(P("seq/path/a/g.js"), base)), show(find("./f.js", target)));
  // Answered, then a nearer package.json is made: the same target, another file beside it, a relative path.
  sequence("seq path: nearer made", steps);
}
{
  const target = P("seq/path2/a/f.js");
  const steps = [show(find(target, base))];
  fs.rmSync(P("seq/path2/a/package.json"));
  steps.push(show(find(target, base)));
  // Answered, then that package.json is removed.
  sequence("seq path: package.json removed", steps);
}
{
  const from = P("seq/self/src/x.js");
  const steps = [show(find("seq-self", from))];
  fs.writeFileSync(P("seq/self/package.json"), '{"name":"seq-self","exports":"./x.js"}');
  steps.push(show(find("seq-self", from)));
  // A miss, then the package.json of the scope gets an "exports".
  sequence("seq self: scope gains exports", steps);
}
{
  const target = P("seq/created-later.js");
  const steps = [show(find(target, base))];
  fs.writeFileSync(target, "");
  steps.push(show(find(target, base)));
  sequence("seq path: target made", steps);
}
{
  // Asked from a directory that is not there. Then it is made, with a package below it that nothing asked about.
  const steps = [show(find("zz", P("seq/absent/a/f.js")))];
  json("seq/absent/a/b/package.json", { name: "seq-absent-b" });
  write("seq/absent/a/b/c/f.js");
  const target = P("seq/absent/a/b/c/f.js");
  steps.push(
    show(find(target, base)),
    show(find(pathToFileURL(target))),
    show(find("./", P("seq/absent/a/b/c") + "/")),
  );
  sequence("seq path: directory made", steps);
}
{
  // A package.json that does not parse, by path and by the name that it is to have. Then it is repaired.
  const target = P("seq/repair/f.js");
  const steps = [show(find(target, base)), show(find("seq-repair", target))];
  fs.writeFileSync(P("seq/repair/package.json"), '{"name":"seq-repair","exports":"./f.js"}');
  steps.push(show(find(target, base)), show(find("seq-repair", target)), show(find("zz", target)));
  sequence("seq: package.json repaired", steps);
}
{
  // A module is loaded from a directory, and then a link to a directory of another package is made there.
  require(P("links/apps/web/main.js"));
  fs.symlinkSync("../../packages/a/src", P("links/apps/web/a-src"));
  sequence("seq link: made beside a loaded module", [show(find(P("links/apps/web/a-src/index.js"), base))]);
}
{
  // Answered, then the file becomes a link into another package.
  const target = P("links/one/f.js");
  const steps = [show(find(target, base))];
  fs.rmSync(target);
  fs.symlinkSync("../two/real.js", target);
  steps.push(show(find(target, base)));
  sequence("seq link: a file becomes a link", steps);
}
{
  const steps = [show(find(".."))];
  process.chdir(P("app/src"));
  steps.push(show(find("..")), show(find("dep")), show(find("./test.mjs")));
  process.chdir(P("cwd"));
  sequence("seq no base: chdir", steps);
}
{
  // `${specifier}` calls into the function again.
  let inner;
  // prettier-ignore
  const specifier = { toString() { inner = show(find("dep", base)); return ".."; } };
  const outer = show(find(specifier, base));
  sequence("reentrant via toString", ["outer " + outer, "inner " + inner]);
}
{
  const detached = findPackageJSON;
  // prettier-ignore
  sequence("detached, and with another this", [show(() => (0, detached)("dep", base)), show(() => detached.call({ x: 1 }, "dep", base))]);
}
