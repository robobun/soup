import { fileURLToPath, Loader } from "bun";
import { describe, expect } from "bun:test";
import * as esbuild from "esbuild";
import fs, { readdirSync } from "node:fs";
import { join } from "path";
import { itBundled } from "./expectBundled";

describe("bundler", async () => {
  for (let target of ["bun", "node"] as const) {
    describe(`${target} loader`, async () => {
      itBundled("bun/loader-yaml-file", {
        target,
        files: {
          "/entry.ts": /* js */ `
        import hello from './hello.notyaml' with {type: "yaml"};
        console.write(JSON.stringify(hello));
      `,
          "/hello.notyaml": `hello: world`,
        },
        run: { stdout: '{"hello":"world"}' },
      });
      // A file that is a script anyway is one module, whatever language an import names.
      for (const [extension, type] of [
        ["js", "js"],
        ["js", "jsx"],
        ["mjs", "js"],
        ["ts", "ts"],
        ["tsx", "ts"],
        ["js", "ts"],
      ]) {
        itBundled(`${target}/loader-script-type-on-${extension}-as-${type}-is-one-module`, {
          target,
          files: {
            "/entry.js": /* js */ `
          import { id } from "./state.${extension}";
          import { id as typed } from "./state.${extension}" with { type: "${type}" };
          const later = await import("./state.${extension}", { with: { type: "${type}" } });
          console.log(id, typed, later.id);
        `,
            [`/state.${extension}`]: `globalThis.runs = (globalThis.runs ?? 0) + 1; export const id = globalThis.runs;`,
          },
          run: { stdout: "1 1 1" },
        });
      }

      itBundled("bun/loader-text-file", {
        target,
        outfile: "",
        outdir: "/out",

        files: {
          "/entry.ts": /* js */ `
        import hello from './hello.foo' with {type: "text"};
        console.log(hello);
      `,
          "/hello.foo": "Hello, world!",
        },
        run: { stdout: "Hello, world!" },
      });
      itBundled("bun/loader-json-file", {
        target,
        files: {
          "/entry.ts": /* js */ `
        import hello from './hello.notjson' with {type: "json"};
        console.write(JSON.stringify(hello));
      `,
          "/hello.notjson": JSON.stringify({ hello: "world" }),
        },
        run: { stdout: '{"hello":"world"}' },
      });
      itBundled("bun/loader-toml-file", {
        target,
        files: {
          "/entry.ts": /* js */ `
        import hello from './hello.nottoml' with {type: "toml"};
        console.write(JSON.stringify(hello));
      `,
          "/hello.nottoml": `hello = "world"`,
        },
        run: { stdout: '{"hello":"world"}' },
      });
      // The Temporal reference is a real unbound symbol: a user binding named
      // Temporal in the same bundle gets renamed instead of capturing the
      // `Temporal.*.from` calls the TOML module compiles to.
      itBundled("bun/loader-toml-datetime-shadowed-temporal-global", {
        target,
        files: {
          "/entry.ts": /* js */ `
        import cfg from './config.toml';
        var Temporal = "shadowed";
        console.write(Temporal + " " + cfg.ld.toString());
      `,
          "/config.toml": `ld = 1979-05-27`,
        },
        run: { stdout: "shadowed 1979-05-27" },
      });
      // The realistic collision: another module in the chunk imports a
      // Temporal polyfill binding. The import gets renamed and the TOML
      // module's calls still resolve to the native global.
      itBundled("bun/loader-toml-datetime-imported-temporal-binding", {
        target,
        files: {
          "/entry.ts": /* js */ `
        import { Temporal } from './polyfill.js';
        import cfg from './config.toml';
        console.write(Temporal.tag + " " + (cfg.ld instanceof globalThis.Temporal.PlainDate) + " " + cfg.ld.toString());
      `,
          "/polyfill.js": `export const Temporal = { tag: "polyfill" };`,
          "/config.toml": `ld = 1979-05-27`,
        },
        run: { stdout: "polyfill true 1979-05-27" },
      });
      itBundled("bun/loader-toml-datetime-no-bundle", {
        target,
        bundling: false,
        entryPoints: ["/config.toml"],
        files: {
          "/config.toml": `d = 1979-05-27\n[t]\nat = 1979-05-27T00:32:00-07:00`,
        },
        run: true,
        onAfterBundle(api) {
          const code = api.readFile("/out.js");
          expect(code).toContain('Temporal.PlainDate.from("1979-05-27")');
          expect(code).toContain('Temporal.Instant.from("1979-05-27T00:32:00-07:00")');
        },
      });
      // TOML date/time values bundle as Temporal construction calls; the
      // bundled module yields the same values Bun.TOML.parse returns.
      itBundled("bun/loader-toml-datetime", {
        target,
        files: {
          "/entry.ts": /* js */ `
        import cfg, { lt } from './config.toml';
        console.write(JSON.stringify([
          cfg.odt instanceof Temporal.Instant, cfg.odt.toString(),
          cfg.ldt instanceof Temporal.PlainDateTime, cfg.ldt.toString(),
          cfg.ld instanceof Temporal.PlainDate, cfg.ld.toString(),
          lt instanceof Temporal.PlainTime, lt.toString(),
          cfg.tbl.arr[0].toString(),
        ]));
      `,
          "/config.toml": `odt = 1979-05-27T00:32:00-07:00\nldt = 1979-05-27 07:32\nld = 1979-05-27\nlt = 07:32:00.500\n[tbl]\narr = [ 07:32:00 ]`,
        },
        run: {
          stdout:
            '[true,"1979-05-27T07:32:00Z",true,"1979-05-27T07:32:00",true,"1979-05-27",true,"07:32:00.5","07:32:00"]',
        },
      });
      itBundled("bun/loader-text-file", {
        target,
        files: {
          "/entry.ts": /* js */ `
        import hello from './hello.json' with {type: "text"};
        console.write(hello);
      `,
          "/hello.json": JSON.stringify({ hello: "world" }),
        },
        run: { stdout: '{"hello":"world"}' },
      });
      itBundled("bun/loader-xml-file", {
        target,
        files: {
          "/entry.ts": /* js */ `
        import doc from './hello.notxml' with {type: "xml"};
        import byExtension, { greeting } from './hello.xml';
        console.write(JSON.stringify([doc, byExtension, greeting]));
      `,
          "/hello.notxml": `<hello to="world">hi <b>there</b></hello>`,
          "/hello.xml": `<?xml version="1.0"?><!DOCTYPE greeting [<!ENTITY w "world">]><greeting __proto__="1"><to>&w;</to><to>you</to></greeting>`,
        },
        run: {
          stdout:
            '[{"hello":{"@to":"world","#text":"hi ","b":"there"}},{"greeting":{"@__proto__":"1","to":["world","you"]}},{"@__proto__":"1","to":["world","you"]}]',
        },
      });
      // One file imported under two `with { type }` loaders is two modules
      // with two values. The bundler used to key modules by path alone, so the
      // first loader won for every import of the file.
      // The plugin variant resolves every import through the onResolve
      // fallback path (a plugin that matches but defers to the default resolver).
      // Its first import takes the other path: onResolve returns aliased.json.
      // That module stays keyed by path and takes the loader of its extension,
      // so the import attribute has no effect there yet. The plain import that
      // follows must be the parsed object, whatever the aliased import gets.
      for (const withPlugin of [false, true]) {
        const deferred: string[] = [];
        itBundled(`bun/loader-same-file-under-two-import-attributes${withPlugin ? "-plugin" : ""}`, {
          target,
          outdir: "/out",
          files: {
            "/entry.ts": /* js */ `
          ${
            withPlugin
              ? `import aliased from 'alias:aliased' with { type: 'text' };
          import aliasedObj from './aliased.json';`
              : `const aliased = '', aliasedObj = { k: 2 };`
          }
          import { readFileSync } from 'node:fs';
          import { join } from 'node:path';
          import obj from './data.json';
          import { text, cfg as cfgFromAsText } from './as-text';
          import * as shadow from './as-text';
          const dynamicText = (await import('./data.json', { with: { type: 'text' } })).default;
          const dynamicObj = (await import('./data.json')).default;
          // At runtime these two still share one module (#32999).
          import pageText from './page.html' with { type: 'text' };
          import pageFile from './page.html' with { type: 'file' };
          // Two importers of one (path, loader) pair share one module: the same object.
          import cfg from './cfg.txt' with { type: 'json' };
          console.write(JSON.stringify([
            typeof obj, obj.j,
            typeof text, text,
            dynamicText === text, dynamicObj === obj, shadow.text === text,
            pageText,
            pageFile !== pageText, readFileSync(join(import.meta.dirname, pageFile), 'utf8') === pageText,
            cfg.c, cfg === cfgFromAsText,
            aliased != null, typeof aliasedObj, aliasedObj.k,
          ]));
        `,
            "/as-text.ts": /* js */ `
          import text from './data.json' with { type: 'text' };
          import cfg from './cfg.txt' with { type: 'json' };
          export { text, cfg };
        `,
            "/data.json": `{"j":1}`,
            "/aliased.json": `{"k":2}`,
            "/cfg.txt": `{"c":3}`,
            "/page.html": `<p>hi</p>`,
          },
          plugins: withPlugin
            ? builder => {
                builder.onResolve({ filter: /^alias:aliased$/ }, args => ({
                  path: join(args.importer, "../aliased.json"),
                }));
                builder.onResolve({ filter: /.*/ }, args => {
                  deferred.push(args.path);
                  return undefined;
                });
              }
            : undefined,
          onAfterBundle() {
            if (withPlugin) {
              expect(deferred).toEqual(
                expect.arrayContaining(["./data.json", "./as-text", "./page.html", "./cfg.txt", "./aliased.json"]),
              );
            }
          },
          run: {
            stdout: '["object",1,"string","{\\"j\\":1}",true,true,true,"<p>hi</p>",true,true,3,true,true,"object",2]',
          },
        });
      }
    });
  }

  // An HTML import from a server build turns into a manifest module plus a
  // browser entry point that the linker finds again by path, so it stays keyed
  // by path even when `with { type: "html" }` is not the path's default loader.
  itBundled("bun/loader-html-type-attribute-on-non-html-extension", {
    target: "bun",
    outdir: "/out",
    files: {
      "/entry.ts": /* js */ `
      import page from './page.htm' with { type: 'html' };
      console.write(JSON.stringify([typeof page.index, page.files.some(f => f.path === page.index)]));
    `,
      "/page.htm": `<!DOCTYPE html><html><head></head><body><h1>hi</h1></body></html>`,
    },
    run: { stdout: '["string",true]' },
  });

  // The two imports sit in one module, so they meet in one resolve queue, and
  // the import with the attribute comes first. The second run entry runs the
  // source file: `bun run` gives the same two values.
  itBundled("bun/loader-same-file-under-two-import-attributes-in-one-module", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
        import asText from "./data.json" with { type: "text" };
        import asJson from "./data.json";
        console.log(JSON.stringify({ text: asText.trim(), json: asJson }));
      `,
      "/data.json": `{"a":1}`,
    },
    onAfterBundle(api) {
      const out = api.readFile("/out.js");
      expect(out).toContain("// data.json with { type: 'text' }\n");
      expect(out).toContain("// data.json\n");
    },
    run: [
      { stdout: '{"text":"{\\"a\\":1}","json":{"a":1}}' },
      { file: "/entry.ts", stdout: '{"text":"{\\"a\\":1}","json":{"a":1}}' },
    ],
  });

  // The text request used to be folded into the entry point's own JS module:
  // `No matching export in "entry.ts" for import "default"`.
  itBundled("bun/loader-entry-point-imports-itself-as-text", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
        import source from "./entry.ts" with { type: "text" };
        console.log(typeof source, source.includes('with { type: "text" }'));
      `,
    },
    run: [{ stdout: "string true" }, { file: "/entry.ts", stdout: "string true" }],
  });

  // A stylesheet's url() takes the file as an asset, and a script imports the
  // same file as text. The url() used to get the text module:
  // `data:text/plain;base64,...`, which no browser renders as an image.
  itBundled("bun/loader-css-url-and-text-import-of-one-file", {
    target: "bun",
    outdir: "/out",
    files: {
      "/entry.js": /* js */ `
        import svg from "./icon.svg" with { type: "text" };
        import "./style.css";
        console.log(typeof svg, svg.startsWith("<svg"));
      `,
      "/style.css": `.a { background: url("./icon.svg"); }`,
      "/icon.svg": `<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`,
    },
    onAfterBundle(api) {
      expect(api.readFile("/out/entry.css")).toContain("data:image/svg+xml;base64,");
    },
    run: { stdout: "string true" },
  });

  // A package with `module` and `main`: `require()` makes every import of it use the `main` file.
  // The text of the `module` file is another module. It used to become the exports of the `main` file.
  itBundled("bun/loader-text-import-of-a-package-that-is-also-required", {
    target: "browser",
    files: {
      "/entry.js": /* js */ `
        import text from "pkg" with { type: "text" };
        import "./required.js";
        console.log(typeof text, String(text).trim());
      `,
      "/required.js": `console.log(require("pkg").from);`,
      "/node_modules/pkg/package.json": JSON.stringify({ name: "pkg", main: "./main.js", module: "./module.js" }),
      "/node_modules/pkg/main.js": `exports.from = "main";`,
      "/node_modules/pkg/module.js": `export const from = "module";`,
    },
    run: { stdout: 'main\nstring export const from = "module";' },
  });

  // package.json and tsconfig.json are jsonc by default. `with { type: "json" }`
  // on one of them is not a second loader: as before, there is one module.
  itBundled("bun/loader-package-json-with-type-json", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
        import pkg from "./package.json" with { type: "json" };
        import { name } from "./other";
        console.log(pkg.name, name);
      `,
      "/other.ts": /* js */ `
        import pkg from "./package.json";
        export const name = pkg.name;
      `,
      "/package.json": `{"name":"only-once"}`,
    },
    onAfterBundle(api) {
      expect(api.readFile("/out.js").split("only-once").length - 1).toBe(1);
    },
    run: { stdout: "only-once only-once" },
  });

  // shim.txt loaded as js is a `module.exports = require()` redirect to
  // target.js. The redirect belongs to that module alone: a later plain import
  // of shim.txt still gets the text module.
  itBundled("bun/loader-commonjs-redirect-under-a-type-attribute", {
    target: "bun",
    files: {
      "/entry.js": /* js */ `
        import viaShim from "./shim.txt" with { type: "js" };
        import later from "./later1.js";
        console.log(viaShim.value, later);
      `,
      "/shim.txt": `module.exports = require("./target.js");`,
      "/target.js": `module.exports = { value: "from target" };`,
      "/later1.js": `export { default } from "./later2.js";`,
      "/later2.js": `export { default } from "./later3.js";`,
      "/later3.js": /* js */ `
        import text from "./shim.txt";
        export default typeof text;
      `,
    },
    run: { stdout: "from target string" },
  });

  itBundled("bun/loader-text-file", {
    target: "bun",
    outfile: "",
    outdir: "/out",

    files: {
      "/entry.ts": /* js */ `
    import first from './1.boo' with {type: "text"};
    import second from './2.boo' with {type: "text"};
    console.write(first + second);
  `,
      "/1.boo": "'`Hello, \nworld!`",
      "/2.boo": "`${Hello}\n, world!`'",
    },
    run: {
      stdout: "'`Hello, \nworld!``${Hello}\n, world!`'",
    },
  });

  itBundled("bun/loader-json-proto-key-is-own-property", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './data.json';
    const out = [
      Object.getPrototypeOf(data) === Object.prototype,
      Object.hasOwn(data, "__proto__"),
      data.x,
      JSON.stringify(data),
    ];
    console.write(JSON.stringify(out));
  `,
      "/data.json": `{"__proto__": {"x": 1}, "a": 2}`,
    },
    run: { stdout: '[true,true,null,"{\\"__proto__\\":{\\"x\\":1},\\"a\\":2}"]' },
  });

  itBundled("bun/loader-toml-proto-key-is-own-property", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './data.toml';
    const out = [
      Object.getPrototypeOf(data) === Object.prototype,
      Object.hasOwn(data, "__proto__"),
      data.x,
      JSON.stringify(data),
    ];
    console.write(JSON.stringify(out));
  `,
      "/data.toml": `a = 2\n[__proto__]\nx = 1\n`,
    },
    run: { stdout: '[true,true,null,"{\\"a\\":2,\\"__proto__\\":{\\"x\\":1}}"]' },
  });

  itBundled("bun/loader-yaml-proto-key-is-own-property", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './data.yaml';
    const out = [
      Object.getPrototypeOf(data) === Object.prototype,
      Object.hasOwn(data, "__proto__"),
      data.x,
      JSON.stringify(data),
    ];
    console.write(JSON.stringify(out));
  `,
      "/data.yaml": `__proto__:\n  x: 1\na: 2\n`,
    },
    run: { stdout: '[true,true,null,"{\\"__proto__\\":{\\"x\\":1},\\"a\\":2}"]' },
  });

  itBundled("bun/loader-jsonc-proto-key-is-own-property", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './data.jsonc';
    const out = [
      Object.getPrototypeOf(data) === Object.prototype,
      Object.hasOwn(data, "__proto__"),
      data.x,
      JSON.stringify(data),
    ];
    console.write(JSON.stringify(out));
  `,
      "/data.jsonc": `// jsonc\n{"__proto__": {"x": 1}, "a": 2,}`,
    },
    run: { stdout: '[true,true,null,"{\\"__proto__\\":{\\"x\\":1},\\"a\\":2}"]' },
  });

  itBundled("bun/loader-json5-proto-key-is-own-property", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './data.json5';
    const out = [
      Object.getPrototypeOf(data) === Object.prototype,
      Object.hasOwn(data, "__proto__"),
      data.x,
      JSON.stringify(data),
    ];
    console.write(JSON.stringify(out));
  `,
      "/data.json5": `{__proto__: {x: 1}, a: 2}`,
    },
    run: { stdout: '[true,true,null,"{\\"__proto__\\":{\\"x\\":1},\\"a\\":2}"]' },
  });

  itBundled("bun/loader-json-nested-proto-key-is-own-property", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './data.json';
    const nested = data.nested;
    const out = [
      Object.getPrototypeOf(nested) === Object.prototype,
      Object.hasOwn(nested, "__proto__"),
      nested.x,
      JSON.stringify(data),
    ];
    console.write(JSON.stringify(out));
  `,
      "/data.json": `{"nested": {"__proto__": {"x": 1}, "a": 2}}`,
    },
    run: { stdout: '[true,true,null,"{\\"nested\\":{\\"__proto__\\":{\\"x\\":1},\\"a\\":2}}"]' },
  });

  itBundled("bun/loader-toml-inline-table-proto-key-is-own-property", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './data.toml';
    const out = [
      Object.getPrototypeOf(data) === Object.prototype,
      Object.hasOwn(data, "__proto__"),
      data.x,
      JSON.stringify(data),
    ];
    console.write(JSON.stringify(out));
  `,
      "/data.toml": `a = 2\n"__proto__" = { x = 1 }\n`,
    },
    run: { stdout: '[true,true,null,"{\\"a\\":2,\\"__proto__\\":{\\"x\\":1}}"]' },
  });

  itBundled("bun/loader-yaml-flow-proto-key-is-own-property", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './data.yaml';
    const out = [
      Object.getPrototypeOf(data) === Object.prototype,
      Object.hasOwn(data, "__proto__"),
      data.x,
      JSON.stringify(data),
    ];
    console.write(JSON.stringify(out));
  `,
      "/data.yaml": `{__proto__: {x: 1}, a: 2}\n`,
    },
    run: { stdout: '[true,true,null,"{\\"__proto__\\":{\\"x\\":1},\\"a\\":2}"]' },
  });

  itBundled("bun/loader-yaml-boolean-keys-minify-syntax", {
    target: "bun",
    minifySyntax: true,
    files: {
      "/entry.ts": /* js */ `
    import data from './data.yaml';
    console.write(JSON.stringify(data));
  `,
      "/data.yaml": `true: t\nfalse: f\nok: 1\n`,
    },
    run: { stdout: `{"true":"t","false":"f","ok":1}` },
  });
  itBundled("bun/loader-yaml-non-string-keys-no-bundle", {
    target: "bun",
    bundling: false,
    entryPoints: ["/data.yaml"],
    files: {
      "/data.yaml": `true: t\n~: tilde\n1: one\n1.5: f\n-1: neg\n.inf: i\n.nan: n\n[a, b]: seq\n{x: 1}: map\nok: 1\n`,
    },
    runtimeFiles: {
      "/test.js": /* js */ `
    import data, * as ns from './out.js';
    console.write(JSON.stringify(data) + " " + JSON.stringify(Object.keys(ns)));
  `,
    },
    run: {
      file: "/test.js",
      stdout: `{"1":"one","true":"t","null":"tilde","1.5":"f","-1":"neg","Infinity":"i","NaN":"n","a,b":"seq","[object Object]":"map","ok":1} ["default","ok"]`,
    },
  });

  itBundled("bun/loader-xml-proto-key-is-own-property", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './data.xml';
    const out = [
      Object.getPrototypeOf(data.r) === Object.prototype,
      Object.hasOwn(data.r, "__proto__"),
      data.r.x,
      JSON.stringify(data),
    ];
    console.write(JSON.stringify(out));
  `,
      "/data.xml": `<r><__proto__><x>1</x></__proto__><a>2</a></r>`,
    },
    run: { stdout: '[true,true,null,"{\\"r\\":{\\"__proto__\\":{\\"x\\":\\"1\\"},\\"a\\":\\"2\\"}}"]' },
  });

  itBundled("bun/loader-xml-entry-point", {
    target: "bun",
    outfile: "",
    outdir: "/out",
    files: {
      "/feed.xml": `<?xml version="1.0"?><feed><entry id="1">one</entry><entry id="2">two</entry></feed>`,
    },
    entryPoints: ["/feed.xml"],
    entryNaming: "[dir]/[name]-[hash].[ext]",
    onAfterBundle(api) {
      const jsFile = readdirSync(api.outdir).find(x => x.endsWith(".js"))!;
      const module = require(join(api.outdir, jsFile));
      expect(module.default).toStrictEqual({
        feed: {
          entry: [
            { "@id": "1", "#text": "one" },
            { "@id": "2", "#text": "two" },
          ],
        },
      });
    },
  });

  itBundled("bun/loader-xml-syntax-error", {
    target: "bun",
    files: {
      "/entry.ts": /* js */ `
    import data from './bad.xml';
    console.log(data);
  `,
      "/bad.xml": `<config>\n  <port>8080</bad>\n</config>`,
    },
    bundleErrors: {
      "/bad.xml": ["Expected closing tag </port> but found </bad>"],
    },
  });

  // The CSS-modules lazy export builds its object through `E::Object::put`.
  itBundled("bun/loader-css-module-proto-class-is-own-property", {
    target: "bun",
    outdir: "/out",
    files: {
      "/entry.ts": /* js */ `
    import styles from './styles.module.css';
    const out = [
      Object.getPrototypeOf(styles) === Object.prototype,
      Object.hasOwn(styles, "__proto__"),
      typeof styles.a === "string",
    ];
    console.write(JSON.stringify(out));
  `,
      "/styles.module.css": `.__proto__ { color: red; }\n.a { color: blue; }\n`,
    },
    run: { stdout: "[true,true,true]" },
  });

  itBundled("bun/wasm-is-copied-to-outdir", {
    target: "bun",
    outdir: "/out",

    files: {
      "/entry.ts": /* js */ `
    import wasm from './add.wasm';
    import { join } from 'path';
    const { instance } = await WebAssembly.instantiate(await Bun.file(join(import.meta.dir, wasm)).arrayBuffer());
    console.log(instance.exports.add(1, 2));
  `,
      "/add.wasm": fs.readFileSync(join(import.meta.dir, "fixtures", "add.wasm")),
    },
    run: {
      stdout: "3",
    },
  });

  // (a Windows checkout may have given the fixture CRLF line endings; the harness compares LF-normalized output)
  const moon = (
    await Bun.file(
      fileURLToPath(import.meta.resolve("../js/bun/util/text-loader-fixture-text-file.backslashes.txt")),
    ).text()
  ).replaceAll("\r\n", "\n");

  // https://github.com/oven-sh/bun/issues/3449
  itBundled("bun/loader-text-file-#3449", {
    target: "bun",
    outfile: "",
    outdir: "/out",

    files: {
      "/entry.ts": /* js */ `
    import first from './1.boo' with {type: "text"};
    console.write(first);
  `,
      "/1.boo": moon,
    },
    run: {
      stdout: moon,
    },
  });

  const loaders: Loader[] = ["wasm", "json", "file" /* "napi" */, "text"];
  const exts = ["wasm", "json", "lmao" /*  ".node" */, "txt"];
  for (let i = 0; i < loaders.length; i++) {
    const loader = loaders[i];
    const ext = exts[i];
    itBundled(`bun/loader-copy-file-entry-point-with-onLoad-${loader}`, {
      target: "bun",
      outdir: "/out",
      files: {
        [`/entry.${ext}`]: /* js */ `{ "hello": "friends" }`,
      },
      entryNaming: "[dir]/[name]-[hash].[ext]",
      plugins(builder) {
        builder.onLoad({ filter: new RegExp(`.${loader}$`) }, async ({ path }) => {
          const result = await Bun.file(path).text();
          return { contents: result, loader };
        });
      },
      onAfterBundle(api) {
        const jsFile = readdirSync(api.outdir).find(x => x.endsWith(".js"))!;
        const module = require(join(api.outdir, jsFile));

        if (loader === "json") {
          expect(module.default).toStrictEqual({ hello: "friends" });
        } else if (loader === "text") {
          expect(module.default).toStrictEqual('{ "hello": "friends" }');
        } else {
          api.assertFileExists(join("out", module.default));
        }
      },
    });
  }

  for (let i = 0; i < loaders.length; i++) {
    const loader = loaders[i];
    const ext = exts[i];
    itBundled(`bun/loader-copy-file-entry-point-${loader}`, {
      target: "bun",
      outfile: "",
      outdir: "/out",
      files: {
        [`/entry.${ext}`]: /* js */ `{ "hello": "friends" }`,
      },
      entryNaming: "[dir]/[name]-[hash].[ext]",
      onAfterBundle(api) {
        const jsFile = readdirSync(api.outdir).find(x => x.endsWith(".js"))!;
        const module = require(join(api.outdir, jsFile));

        if (loader === "json") {
          expect(module.default).toStrictEqual({ hello: "friends" });
        } else if (loader === "text") {
          expect(module.default).toStrictEqual('{ "hello": "friends" }');
        } else {
          api.assertFileExists(join("out", module.default));
        }
      },
    });
  }

  // `import addon from "./addon.node"` prints as `__require("./addon-[hash].node")`
  // in ESM output, so the chunk has to define the runtime helper.
  itBundled("bun/loader-napi-esm-runtime-require", {
    target: "bun",
    format: "esm",
    outdir: "/out",
    files: {
      "/entry.ts": /* js */ `
        import addon from "./addon.node";
        export default addon;
      `,
      "/addon.node": "not a real addon",
    },
    onAfterBundle(api) {
      const js = api.readFile("/out/entry.js");
      expect(js).toContain("var __require = import.meta.require;");
      expect(js).toMatch(/__require\("\.\/addon-[a-z0-9]+\.node"\)/);
    },
  });

  itBundled("loader/AssetEntryPointInlinedByStylesheet", {
    backend: "cli",
    outdir: "/out",
    entryPoints: ["/logo.png", "/style.css"],
    outputPaths: ["/out/logo.js", "/out/style.css"],
    files: {
      "/logo.png": "png bytes",
      "/style.css": `body { background: url("./logo.png"); }`,
    },
    onAfterBundle(api) {
      const png = readdirSync(api.outdir).find(x => x.endsWith(".png"))!;
      expect(api.readFile(join("/out", png))).toBe("png bytes");
      expect(api.readFile("/out/logo.js")).toContain(`"./${png}"`);
      expect(api.readFile("/out/style.css")).toContain(`url("data:image/png;base64,`);
    },
  });

  describe("handles empty files", () => {
    for (const target of ["bun", "node", "browser"] as const) {
      itBundled(`${target}/loader-empty-text-file`, {
        target: target,
        files: {
          "/entry.ts": /* js */ `
          import empty from './empty.txt' with {type: "text"};
          console.write(JSON.stringify(empty));
        `,
          "/empty.txt": "",
        },
        run: { stdout: '""' },
      });

      itBundled(`${target}/loader-empty-file-loader`, {
        target: target,
        outdir: "/out",
        files: {
          "/entry.ts": /* js */ `
          import empty from './empty.txt' with {type: "file"};
          export default empty;
        `,
          "/empty.txt": "",
        },
        onAfterBundle(api) {
          const jsFile = readdirSync(api.outdir).find(x => x.endsWith(".js"))!;
          const module = require(join(api.outdir, jsFile));
          api.assertFileExists(join("out", module.default));
        },
      });
    }
  });

  // `with { type: "bytes" }` / the `bytes` loader: the file is inlined as base64
  // and decoded into a Uint8Array by the runtime's `__toBytes` when the module
  // is evaluated. Buffers: `files` strings go through dedent().
  describe("bytes loader", () => {
    const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const report = /* js */ `
      export function report(bytes) {
        return JSON.stringify({
          constructor: bytes.constructor.name,
          length: bytes.length,
          hex: Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""),
        });
      }
    `;
    const expected = JSON.stringify({ constructor: "Uint8Array", length: 256, hex: allBytes.toString("hex") });

    for (const target of ["bun", "node", "browser"] as const) {
      itBundled(`${target}/loader-bytes-attribute`, {
        target,
        files: {
          "/entry.ts": /* js */ `
            import bytes from "./data.bin" with { type: "bytes" };
            import { report } from "./report";
            console.log(report(bytes));
          `,
          "/report.ts": report,
          "/data.bin": allBytes,
        },
        onAfterBundle(api) {
          const js = api.readFile("/out.js");
          expect(js).toContain(`__toBytes("${allBytes.toString("base64")}")`);
          expect(js).not.toContain("$bunfs");
        },
        run: { stdout: expected },
      });
    }

    // Engines without Uint8Array.fromBase64 take the table decoder.
    itBundled("bun/loader-bytes-fallback-decoder", {
      target: "bun",
      loader: { ".bin": "bytes" },
      files: {
        "/entry.ts": /* js */ `
          import { report } from "./report";
          delete Uint8Array.fromBase64;
          // require() evaluates the module here, after the delete.
          const bytes = require("./data.bin");
          const short = require("./short.bin");
          const empty = require("./empty.bin");
          console.log(report(bytes));
          console.log(Array.from(short), Array.from(empty), typeof Uint8Array.fromBase64);
        `,
        "/report.ts": report,
        "/data.bin": allBytes,
        "/short.bin": Buffer.from([0xff, 0x00, 0x80, 0x7f]),
        "/empty.bin": Buffer.alloc(0),
      },
      run: { stdout: `${expected}\n[ 255, 0, 128, 127 ] [] undefined` },
    });

    itBundled("bun/loader-bytes-shared-instance-and-require", {
      target: "bun",
      files: {
        "/entry.ts": /* js */ `
          import a from "./data.bin" with { type: "bytes" };
          import { b } from "./other";
          const c = require("./data.bin");
          console.log(a === b, a === c, a.length);
        `,
        "/other.ts": /* js */ `
          import b from "./data.bin" with { type: "bytes" };
          export { b };
        `,
        "/data.bin": allBytes,
      },
      loader: { ".bin": "bytes" },
      run: { stdout: "true true 256" },
    });

    // The bytes are the file's, exactly: no BOM stripping or UTF-16 decoding as for source text.
    itBundled("bun/loader-bytes-exact-contents", {
      target: "bun",
      files: {
        "/entry.ts": /* js */ `
          import utf8Bom from "./utf8-bom.txt" with { type: "bytes" };
          import utf16Bom from "./utf16-bom.txt" with { type: "bytes" };
          console.log(Array.from(utf8Bom).join(","), Array.from(utf16Bom).join(","));
        `,
        "/utf8-bom.txt": Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]),
        "/utf16-bom.txt": Buffer.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]),
      },
      run: { stdout: "239,187,191,104,105 255,254,104,0,105,0" },
    });

    // Without --splitting, import() gives the module the CommonJS shape and the
    // namespace comes from __toESM, which must not define a getter per byte.
    itBundled("bun/loader-bytes-dynamic-import", {
      target: "bun",
      files: {
        "/entry.ts": /* js */ `
          const ns = await import("./big.bin", { with: { type: "bytes" } });
          console.log(JSON.stringify(Object.keys(ns)), ns.default.length, ns.default[123456]);
        `,
        "/big.bin": Buffer.from(Array.from({ length: 256 * 1024 }, (_, i) => (i * 7) & 0xff)),
      },
      run: { stdout: `["default"] 262144 ${(123456 * 7) & 0xff}` },
    });

    // A CSS url() that points at a bytes-loader file gets the same bytes as a data: URL.
    itBundled("bun/loader-bytes-css-url", {
      target: "browser",
      outdir: "/out",
      loader: { ".bin": "bytes" },
      files: {
        "/entry.css": /* css */ `
          body { background: url(./dot.bin); }
        `,
        "/dot.bin": Buffer.from([1, 2, 3, 253, 254, 255]),
      },
      entryPoints: ["/entry.css"],
      onAfterBundle(api) {
        api
          .expectFile("/out/entry.css")
          .toContain(
            `url("data:application/octet-stream;base64,${Buffer.from([1, 2, 3, 253, 254, 255]).toString("base64")}")`,
          );
      },
    });

    itBundled("bun/loader-bytes-unused-import-is-dropped", {
      target: "bun",
      files: {
        "/entry.ts": /* js */ `
          import bytes from "./data.bin" with { type: "bytes" };
          console.log("no bytes here");
        `,
        "/data.bin": allBytes,
      },
      onAfterBundle(api) {
        const js = api.readFile("/out.js");
        expect(js).not.toContain("__toBytes");
        expect(js).not.toContain(allBytes.toString("base64"));
      },
      run: { stdout: "no bytes here" },
    });

    itBundled("bun/loader-bytes-minified", {
      target: "bun",
      minifySyntax: true,
      minifyIdentifiers: true,
      minifyWhitespace: true,
      files: {
        "/entry.ts": /* js */ `
          import bytes from "./data.bin" with { type: "bytes" };
          import { report } from "./report";
          console.log(report(bytes));
        `,
        "/report.ts": report,
        "/data.bin": allBytes,
      },
      run: { stdout: expected },
    });

    // Dev server chunks do not link the bundler runtime; the HMR module serves
    // `__toBytes` through the synthetic `bun:wrap` module instead.
    itBundled("bake-dev/loader-bytes-import", {
      format: "internal_bake_dev",
      files: {
        "/entry.ts": /* js */ `
          import bytes from "./data.bin" with { type: "bytes" };
          console.log(bytes.length);
        `,
        "/data.bin": allBytes,
      },
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('"data.bin"(hmr, module, exports) {');
        expect(output).toContain(
          `module.exports = hmr.require("bun:wrap").__toBytes("${allBytes.toString("base64")}")`,
        );
      },
    });
  });

  // The `dataurl` and `base64` loaders: the default export is the file as a
  // `data:` URL, or its bytes in base64. Buffers: `files` strings go through dedent().
  describe("dataurl and base64 loaders", () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1" fill="#f00"/></svg>`;

    // What a CSS parser makes of the text between the quotes of a string.
    const cssString = (escaped: string) =>
      escaped.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n]?|([^]))/g, (_, hex, character) =>
        hex ? String.fromCodePoint(parseInt(hex, 16)) : character,
      );
    // The bytes that a `data:` URL holds.
    const bytesOfDataUrl = (url: string) => {
      const comma = url.indexOf(",");
      if (url.slice(0, comma).endsWith(";base64")) return Buffer.from(url.slice(comma + 1), "base64");
      const text = Buffer.from(url.slice(comma + 1));
      const bytes: number[] = [];
      for (let i = 0; i < text.length; i++) {
        const escape = text[i] === 0x25 && /^[0-9a-fA-F]{2}$/.test(text.toString("latin1", i + 1, i + 3));
        bytes.push(escape ? parseInt(text.toString("latin1", i + 1, i + 3), 16) : text[i]);
        if (escape) i += 2;
      }
      return Buffer.from(bytes);
    };

    for (const target of ["bun", "node", "browser"] as const) {
      itBundled(`${target}/loader-dataurl-base64-attribute`, {
        target,
        files: {
          "/entry.ts": /* js */ `
            import url from "./hello.txt" with { type: "dataurl" };
            import base64 from "./hello.txt" with { type: "base64" };
            import text from "./hello.txt";
            console.log(JSON.stringify([url, base64, text]));
          `,
          "/hello.txt": Buffer.from("hello"),
        },
        run: { stdout: '["data:text/plain;charset=utf-8,hello","aGVsbG8=","hello"]' },
      });
    }

    // [file, contents, `dataurl`, `base64`]. The type is the one of Bun's table for the extension, with a charset
    // for text. Where the extension says nothing it is read from the bytes.
    const encoded: [string, Buffer, string, string][] = [
      ["empty.txt", Buffer.alloc(0), "data:text/plain;charset=utf-8,", ""],
      ["space-lf.txt", Buffer.from(" \n"), "data:text/plain;charset=utf-8, %0A", "IAo="],
      ["lf4.txt", Buffer.from("\n\n\n\n"), "data:text/plain;charset=utf-8,%0A%0A%0A%0A", "CgoKCg=="],
      // Where the base64 form is as short, it is chosen.
      ["lf5.txt", Buffer.from("\n\n\n\n\n"), "data:text/plain;charset=utf-8;base64,CgoKCgo=", "CgoKCgo="],
      ["not-utf8.txt", Buffer.from([0xff]), "data:text/plain;charset=utf-8;base64,/w==", "/w=="],
      // The bytes are the file's: a byte order mark stays.
      ["bom.txt", Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]), "data:text/plain;charset=utf-8,\ufeffhi", "77u/aGk="],
      [
        "percent.txt",
        Buffer.from("100% %41 a#b"),
        "data:text/plain;charset=utf-8,100% %2541 a%23b",
        "MTAwJSAlNDEgYSNi",
      ],
      ["trailing.txt", Buffer.from("a b  "), "data:text/plain;charset=utf-8,a b%20%20", "YSBiICA="],
      [
        "unicode.txt",
        Buffer.from("h\u00e9llo \u{1f600}"),
        "data:text/plain;charset=utf-8,h\u00e9llo \u{1f600}",
        "aMOpbGxvIPCfmIA=",
      ],
      [
        "logo.svg",
        Buffer.from(svg),
        "data:image/svg+xml," + svg.replace("#", "%23"),
        Buffer.from(svg).toString("base64"),
      ],
      ["pixel.png", png, "data:image/png;base64,iVBORw0KGgo=", "iVBORw0KGgo="],
      ["UPPER.PNG", png, "data:image/png;base64,iVBORw0KGgo=", "iVBORw0KGgo="],
      ["font.woff2", Buffer.from("woff2"), "data:font/woff2,woff2", "d29mZjI="],
      ["page.html", Buffer.from("<b>x</b>"), "data:text/html;charset=utf-8,<b>x</b>", "PGI+eDwvYj4="],
      ["table.csv", Buffer.from("a,b"), "data:text/csv;charset=utf-8,a,b", "YSxi"],
      ["notes.md", Buffer.from("# a"), "data:text/markdown;charset=utf-8,%23 a", "IyBh"],
      ["utf16.txt", Buffer.from([0xff, 0xfe, 0x68, 0x00]), "data:text/plain;charset=utf-8;base64,//5oAA==", "//5oAA=="],
      // An extension that says nothing: an image by its first bytes, then text or not.
      ["image.bin", png, "data:image/png;base64,iVBORw0KGgo=", "iVBORw0KGgo="],
      ["text.custom", Buffer.from("just text"), "data:text/plain;charset=utf-8,just text", "anVzdCB0ZXh0"],
      ["binary.custom", Buffer.from([0, 1, 2, 3]), "data:application/octet-stream,%00%01%02%03", "AAECAw=="],
      ["no-extension", Buffer.from("x"), "data:text/plain;charset=utf-8,x", "eA=="],
      // A NUL is escaped wherever it is: a style sheet cannot hold one.
      ["nul.custom", Buffer.from("a\0b"), "data:application/octet-stream,a%00b", "YQBi"],
    ];
    for (const [type, column] of [
      ["dataurl", 2],
      ["base64", 3],
    ] as const) {
      itBundled(`bun/loader-${type}-of-each-kind-of-file`, {
        target: "bun",
        files: {
          "/entry.ts":
            encoded.map(([file], i) => `import file${i} from "./files/${file}" with { type: "${type}" };`).join("\n") +
            `\nconsole.log(JSON.stringify([${encoded.map((_, i) => `file${i}`)}]));`,
          ...Object.fromEntries(encoded.map(([file, contents]) => [`/files/${file}`, contents])),
        },
        run: { stdout: JSON.stringify(encoded.map(row => row[column])) },
      });
    }

    // The table above is tied to esbuild by hand. This asks esbuild itself, the version of test/package.json, for
    // files under an extension that has one type in both. A file with a NUL is compared by the bytes of its URL:
    // esbuild leaves a NUL as it is.
    itBundled("bun/loader-dataurl-base64-are-the-strings-of-esbuild", {
      target: "bun",
      files: { "/entry.ts": `console.log("asked in onAfterBundle");` },
      async onAfterBundle(api) {
        const inputs: Buffer[] = [];
        for (let byte = 0; byte < 256; byte++) {
          inputs.push(
            Buffer.from([byte, 0x61, 0x62]),
            Buffer.from([0x61, byte, 0x62]),
            Buffer.from([0x61, 0x62, byte]),
          );
        }
        for (let length = 0; length <= 12; length++) inputs.push(Buffer.alloc(length, "\n"));
        for (const text of ["%41", "a%41", "a%41b", "%4", "a%4g", "%%41", "100%", " a", "a ", "a\t", "\r\na", "a#"]) {
          inputs.push(Buffer.from(text));
        }
        for (const bytes of [
          [0xc3],
          [0xc3, 0x28],
          [0xe2, 0x82],
          [0xf0, 0x9f, 0x98],
          [0xed, 0xa0, 0x80],
          [0xc0, 0xaf],
        ]) {
          inputs.push(Buffer.from(bytes), Buffer.from([0x61, ...bytes, 0x62]));
        }
        let seed = 20917;
        const random = (below: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % below;
        const alphabet = Buffer.from("ab <>\"'#%41%zz\n\r\t\0\u00e9\u{1f600}=&?/\\");
        for (let i = 0; i < 96; i++) {
          inputs.push(Buffer.from(Array.from({ length: 1 + random(48) }, () => alphabet[random(alphabet.length)])));
        }
        inputs.push(Buffer.concat([Buffer.alloc(600, "a"), Buffer.from("#\n%41 ")]));

        const generated = join(api.root, "generated");
        fs.mkdirSync(generated);
        const names = inputs.map((_, i) => `f${i}.svg`);
        for (const [i, name] of names.entries()) fs.writeFileSync(join(generated, name), inputs[i]);
        const entrypoint = join(generated, "all.js");
        fs.writeFileSync(
          entrypoint,
          names.map((name, i) => `import f${i} from "./${name}";`).join("\n") +
            `\nexport default [${names.map((_, i) => `f${i}`)}];\n`,
        );
        for (const loader of ["dataurl", "base64"] as const) {
          const [ours, theirs] = await Promise.all([
            Bun.build({ entrypoints: [entrypoint], loader: { ".svg": loader } }),
            esbuild.build({
              entryPoints: [entrypoint],
              bundle: true,
              write: false,
              format: "esm",
              loader: { ".svg": loader },
            }),
          ]);
          fs.writeFileSync(join(generated, `ours-${loader}.mjs`), await ours.outputs[0].text());
          fs.writeFileSync(join(generated, `theirs-${loader}.mjs`), theirs.outputFiles[0].text);
          const made: string[] = (await import(join(generated, `ours-${loader}.mjs`))).default;
          const expected: string[] = (await import(join(generated, `theirs-${loader}.mjs`))).default;
          const differing = inputs.flatMap((input, i) => {
            if (made[i] === expected[i]) return [];
            const sameBytes = loader === "dataurl" && input.includes(0) && bytesOfDataUrl(made[i]).equals(input);
            return sameBytes && !made[i].includes("\0")
              ? []
              : [{ input: input.toString("hex"), made: made[i], expected: expected[i] }];
          });
          expect(differing).toEqual([]);
        }
      },
    });

    for (const backend of ["api", "cli"] as const) {
      itBundled(`bun/loader-dataurl-base64-by-extension-require-and-import-${backend}`, {
        target: "bun",
        backend,
        loader: { ".txt": "dataurl", ".bin": "base64" },
        files: {
          "/entry.ts": /* js */ `
            import url from "./a.txt";
            const required = [require("./a.txt"), require("./a.bin")];
            const later = await import("./a.bin");
            console.log(JSON.stringify([url, required, Object.keys(later), later.default]));
          `,
          "/a.txt": Buffer.from("a b"),
          "/a.bin": Buffer.from([0, 255]),
        },
        run: {
          stdout:
            '["data:text/plain;charset=utf-8,a b",["data:text/plain;charset=utf-8,a b","AP8="],["default"],"AP8="]',
        },
      });
    }

    // A file with the name of the loader as its extension is not encoded: no extension means one of the two.
    itBundled("bun/loader-dataurl-base64-are-not-named-by-an-extension", {
      target: "bun",
      outdir: "/out",
      files: {
        "/entry.ts": /* js */ `
          import cert from "./cert.base64";
          import icon from "./icon.dataurl";
          const isCopyOf = (path, name, extension) => path.startsWith("./" + name + "-") && path.endsWith(extension);
          console.log(isCopyOf(cert, "cert", ".base64"), isCopyOf(icon, "icon", ".dataurl"));
        `,
        "/cert.base64": Buffer.from("aGVsbG8="),
        "/icon.dataurl": Buffer.from("data:text/plain,hi"),
      },
      onAfterBundle(api) {
        const copies = readdirSync(api.outdir)
          .filter(name => !name.endsWith(".js"))
          .sort();
        expect(copies).toEqual([
          expect.stringMatching(/^cert-\w+\.base64$/),
          expect.stringMatching(/^icon-\w+\.dataurl$/),
        ]);
        expect(copies.map(name => api.readFile("/out/" + name))).toEqual(["aGVsbG8=", "data:text/plain,hi"]);
      },
      run: { stdout: "true true" },
    });

    // A CSS url() of such a file is the file as a `data:` URL, for the `base64` loader too.
    itBundled("browser/loader-dataurl-base64-css-url", {
      target: "browser",
      outdir: "/out",
      loader: { ".png": "dataurl", ".svg": "dataurl", ".bin": "base64", ".txt": "dataurl" },
      files: {
        "/entry.css": /* css */ `
          .png { background: url(./dot.png); }
          .svg { background: url(./logo.svg); }
          .bin { background: url(./dot.bin); }
          .txt { content: url(./quote.txt); }
        `,
        "/dot.png": png,
        "/logo.svg": Buffer.from(svg),
        "/dot.bin": png,
        "/quote.txt": Buffer.from(`a "b" (c) \u00e9`),
      },
      entryPoints: ["/entry.css"],
      onAfterBundle(api) {
        const css = api.readFile("/out/entry.css");
        expect(css).toContain(`url("data:image/png;base64,iVBORw0KGgo=")`);
        expect(css).toContain(`url("data:image/svg+xml,${svg.replace("#", "%23").replaceAll('"', '\\"')}")`);
        // Not a path on the machine of the build, and nothing is copied to the output.
        expect(css).toContain(`.bin {\n  background: url("data:image/png;base64,iVBORw0KGgo=");`);
        expect(css).toContain(`url("data:text/plain;charset=utf-8,a \\"b\\" (c) \u00e9")`);
        expect(readdirSync(api.outdir)).toEqual(["entry.css"]);
      },
    });

    // Every character of ASCII comes back out of the style sheet, and so does a file that the `file` loader would
    // copy for its size: the two loaders have no limit.
    const everyAscii = Buffer.from(Array.from({ length: 128 }, (_, i) => i));
    const large = Buffer.alloc(128 * 1024, "0123456789abcdef");
    for (const minify of [false, true]) {
      itBundled(`browser/loader-dataurl-base64-css-url-holds-the-bytes${minify ? "-minified" : ""}`, {
        target: "browser",
        outdir: "/out",
        minifyWhitespace: minify,
        minifySyntax: minify,
        loader: { ".txt": "dataurl", ".bin": "base64" },
        files: {
          "/entry.css": /* css */ `
            .ascii { background: url(./ascii.txt); }
            .large-text { background: url(./large.txt); }
            .large-bytes { background: url(./large.bin); }
          `,
          "/ascii.txt": everyAscii,
          "/large.txt": large,
          "/large.bin": large,
        },
        entryPoints: ["/entry.css"],
        onAfterBundle(api) {
          const css = api.readFile("/out/entry.css");
          // A minified style sheet has no quotes around a URL that needs none.
          const urls = Array.from(css.matchAll(/url\((?:"((?:[^"\\]|\\[^])*)"|((?:[^)\\]|\\[^])*))\)/g), match =>
            cssString(match[1] ?? match[2]),
          );
          expect(urls.map(url => url.slice(0, url.indexOf(",") + 1))).toEqual([
            "data:text/plain;charset=utf-8,",
            "data:text/plain;charset=utf-8,",
            "data:text/plain;charset=utf-8;base64,",
          ]);
          expect(urls.map(url => bytesOfDataUrl(url).equals(url === urls[0] ? everyAscii : large))).toEqual([
            true,
            true,
            true,
          ]);
          expect(readdirSync(api.outdir)).toEqual(["entry.css"]);
        },
      });
    }

    // The specifier can be a `data:` URL. The loader takes the type and the body of the URL, so the module is a URL of
    // the same type and bytes in the form of the loader, or the body in base64. A type of code does not go before the
    // type of the import. Another loader is given the body, as before.
    for (const target of ["bun", "node", "browser"] as const) {
      itBundled(`${target}/loader-dataurl-base64-of-a-data-url`, {
        target,
        files: {
          "/entry.ts": /* js */ `
            import percent from "data:text/csv,a,b%20c" with { type: "dataurl" };
            import base64 from "data:text/csv;charset=utf-8;base64,YSxi" with { type: "dataurl" };
            import code from "data:text/javascript,export default 42" with { type: "dataurl" };
            import json from "data:application/json,%7B%22a%22%3A1%7D" with { type: "dataurl" };
            import bytes from "data:text/csv;base64,YSxi" with { type: "base64" };
            import codeBytes from "data:text/javascript,export default 42" with { type: "base64" };
            import text from "data:text/csv,d,e%20f" with { type: "text" };
            console.log(JSON.stringify([percent, base64, code, json, bytes, codeBytes, text]));
          `,
        },
        onAfterBundle(api) {
          expect(
            new Bun.Transpiler().scanImports(api.readFile("/out.js")).filter(it => it.path.startsWith("data:")),
          ).toEqual([]);
        },
        run: {
          stdout: JSON.stringify([
            "data:text/csv,a,b c",
            "data:text/csv;charset=utf-8,a,b",
            "data:text/javascript,export default 42",
            'data:application/json,{"a":1}',
            "YSxi",
            "ZXhwb3J0IGRlZmF1bHQgNDI=",
            "d,e f",
          ]),
        },
      });
    }
    // The resolver of the bundler leaves a `data:` URL of an image or of `text/plain` as an import, whatever the
    // import says of its type. For Bun the import keeps its type, and the bundle answers what the source answers.
    itBundled("bun/loader-dataurl-base64-of-a-data-url-that-stays-an-import", {
      target: "bun",
      files: {
        "/entry.ts": /* js */ `
          import png from "data:image/png;base64,iVBORw0KGgo=" with { type: "dataurl" };
          import plain from "data:text/plain,a%20b" with { type: "base64" };
          console.log(JSON.stringify([png, plain]));
        `,
      },
      onAfterBundle(api) {
        expect(new Bun.Transpiler().scanImports(api.readFile("/out.js"))).toEqual([
          { kind: "import-statement", path: "data:image/png;base64,iVBORw0KGgo=" },
          { kind: "import-statement", path: "data:text/plain,a%20b" },
        ]);
      },
      run: { stdout: '["data:image/png;base64,iVBORw0KGgo=","YSBi"]' },
    });

    itBundled("bun/loader-dataurl-base64-unused-import-is-dropped", {
      target: "bun",
      loader: { ".bin": "base64" },
      files: {
        "/entry.ts": /* js */ `
          import a from "./a.bin";
          import b from "./b.txt" with { type: "dataurl" };
          import usedA from "./used.bin";
          import usedB from "./used.txt" with { type: "dataurl" };
          console.log(usedA, usedB);
        `,
        "/a.bin": Buffer.from("payload-a"),
        "/b.txt": Buffer.from("payload-b"),
        "/used.bin": Buffer.from("payload-c"),
        "/used.txt": Buffer.from("payload-d"),
      },
      onAfterBundle(api) {
        const js = api.readFile("/out.js");
        expect(js).not.toContain(Buffer.from("payload-a").toString("base64"));
        expect(js).not.toContain("payload-b");
        expect(js).toContain(Buffer.from("payload-c").toString("base64"));
        expect(js).toContain("payload-d");
      },
      run: { stdout: "cGF5bG9hZC1j data:text/plain;charset=utf-8,payload-d" },
    });

    itBundled("bun/loader-dataurl-base64-minified", {
      target: "bun",
      minifySyntax: true,
      minifyIdentifiers: true,
      minifyWhitespace: true,
      files: {
        "/entry.ts": /* js */ `
          import url from "./logo.svg" with { type: "dataurl" };
          import base64 from "./logo.svg" with { type: "base64" };
          console.log(JSON.stringify([url, base64]));
        `,
        "/logo.svg": Buffer.from(svg),
      },
      run: {
        stdout: JSON.stringify(["data:image/svg+xml," + svg.replace("#", "%23"), Buffer.from(svg).toString("base64")]),
      },
    });

    itBundled("bun/loader-dataurl-named-import-is-an-error", {
      target: "bun",
      files: {
        "/entry.ts": /* js */ `
          import { length } from "./hello.txt" with { type: "dataurl" };
          console.log(length);
        `,
        "/hello.txt": Buffer.from("hello"),
      },
      bundleErrors: {
        "/entry.ts": [`The "dataurl" loader only supports the "default" import`],
      },
    });

    // The dev server prints the module as it is: a string needs nothing of the runtime.
    itBundled("bake-dev/loader-dataurl-base64-import", {
      format: "internal_bake_dev",
      files: {
        "/entry.ts": /* js */ `
          import url from "./hello.txt" with { type: "dataurl" };
          import base64 from "./hello.bin" with { type: "base64" };
          console.log(url, base64);
        `,
        "/hello.txt": Buffer.from("hello"),
        "/hello.bin": Buffer.from("hello"),
      },
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('module.exports = "data:text/plain;charset=utf-8,hello"');
        expect(output).toContain('module.exports = "aGVsbG8="');
      },
    });
  });

  // Lazy-export modules (JSON, TOML, CSS modules, ...) used to crash the
  // printer when bundled with the dev server's module format.
  // https://github.com/oven-sh/bun/issues/31943
  describe("internal_bake_dev lazy exports", () => {
    itBundled("bake-dev/loader-json-default-import", {
      format: "internal_bake_dev",
      files: {
        "/entry.ts": /* js */ `
          import data from "./data.json";
          console.log(data.value);
        `,
        "/data.json": `{"value": 1}`,
      },
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('"data.json"(hmr, module, exports) {');
        expect(output).toContain("module.exports = { value: 1 }");
        expect(output).toContain("import_data.default.value");
      },
    });

    itBundled("bake-dev/loader-json-named-and-star-import", {
      format: "internal_bake_dev",
      files: {
        "/entry.ts": /* js */ `
          import { value } from "./data.json";
          import * as ns from "./data.json";
          console.log(value, ns.value);
        `,
        "/data.json": `{"value": 1}`,
      },
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('"data.json"(hmr, module, exports) {');
        expect(output).toContain("module.exports = { value: 1 }");
      },
    });

    itBundled("bake-dev/loader-json-require", {
      format: "internal_bake_dev",
      files: {
        "/entry.ts": /* js */ `
          const data = require("./data.json");
          console.log(data.value);
        `,
        "/data.json": `{"value": 1}`,
      },
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('"data.json"(hmr, module, exports) {');
        expect(output).toContain("module.exports = { value: 1 }");
      },
    });

    itBundled("bake-dev/loader-json-entry-point", {
      format: "internal_bake_dev",
      files: {
        "/data.json": `{"value": 1}`,
      },
      entryPoints: ["/data.json"],
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('"data.json"(hmr, module, exports) {');
        expect(output).toContain("module.exports = { value: 1 }");
      },
    });

    itBundled("bake-dev/loader-jsonc-default-import", {
      format: "internal_bake_dev",
      files: {
        "/entry.ts": /* js */ `
          import data from "./data.jsonc";
          console.log(data.value);
        `,
        "/data.jsonc": `{
          // comment
          "value": 1,
        }`,
      },
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('"data.jsonc"(hmr, module, exports) {');
        expect(output).toContain("module.exports = {");
        expect(output).toContain("value: 1");
      },
    });

    itBundled("bake-dev/loader-toml-default-import", {
      format: "internal_bake_dev",
      files: {
        "/entry.ts": /* js */ `
          import data from "./data.toml";
          console.log(data.value);
        `,
        "/data.toml": `value = 1`,
      },
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('"data.toml"(hmr, module, exports) {');
        expect(output).toContain("module.exports = {");
        expect(output).toContain("value: 1");
        expect(output).toContain("import_data.default.value");
      },
    });

    itBundled("bake-dev/loader-empty-cjs-import", {
      format: "internal_bake_dev",
      files: {
        "/entry.ts": /* js */ `
          import x from "./empty.cjs";
          console.log(x);
        `,
        "/empty.cjs": "",
      },
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('"empty.cjs"(hmr, module, exports) {');
        expect(output).toContain("module.exports = {}");
      },
    });

    itBundled("bake-dev/loader-empty-mjs-import", {
      format: "internal_bake_dev",
      files: {
        "/entry.ts": /* js */ `
          import x from "./empty.mjs";
          console.log(x);
        `,
        "/empty.mjs": "",
      },
      onAfterBundle(api) {
        const output = api.readFile("/out.js");
        expect(output).toContain('"empty.mjs"(hmr, module, exports) {');
        expect(output).toContain("module.exports = undefined");
      },
    });

    // CSS imports are delivered out-of-band by the dev server, so the JS
    // chunk only contains the importing module. This used to panic while
    // linking the CSS file's lazy-export JS stub.
    itBundled("bake-dev/loader-css-module-import", {
      format: "internal_bake_dev",
      outdir: "/out",
      files: {
        "/entry.ts": /* js */ `
          import styles from "./styles.module.css";
          console.log(styles.foo);
        `,
        "/styles.module.css": `.foo { color: red; }`,
      },
      onAfterBundle(api) {
        const jsFile = readdirSync(api.outdir).find(x => x.endsWith(".js"))!;
        expect(api.readFile(join("/out", jsFile))).toContain('"entry.ts"');
        const cssFile = readdirSync(api.outdir).find(x => x.endsWith(".css"))!;
        expect(api.readFile(join("/out", cssFile))).toContain("color: red");
      },
    });
  });
});
