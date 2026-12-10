/**
 * `bun pm login` does npm's web login: `POST /-/v1/login` answers with a page for the browser and a URL to poll,
 * and the token that the poll ends with goes into the user's own `.npmrc`. `bun pm logout` revokes that token and
 * takes it out of the file again. Every test has a registry of its own and a home directory of its own.
 */
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, isLinux, isWindows, tempDir, unprivilegedSpawnOptions } from "harness";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { delimiter, join } from "node:path";

// A CI runner can export any of these. Each one changes the registry, its credentials, or which `.npmrc` is the
// user's own.
const env: NodeJS.Dict<string> = {
  ...bunEnv,
  XDG_CONFIG_HOME: undefined,
  NPM_CONFIG_USERCONFIG: undefined,
  npm_config_userconfig: undefined,
  BUN_CONFIG_REGISTRY: undefined,
  NPM_CONFIG_REGISTRY: undefined,
  npm_config_registry: undefined,
  BUN_CONFIG_TOKEN: undefined,
  NPM_CONFIG_TOKEN: undefined,
  npm_config_token: undefined,
};

type Recorded = {
  method: string;
  /** With the query. */
  path: string;
  authorization: string | null;
  authType: string | null;
  command: string | null;
  contentType: string | null;
  /** Parsed, or `null` if the request has none. */
  body: unknown;
};

/** `url` ends with a slash, as bun prints it. */
function mockRegistry(answer: (request: Recorded, url: string) => Response) {
  const requests: Recorded[] = [];
  const userAgents: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      const body = await req.text();
      const request: Recorded = {
        method: req.method,
        path: pathname + search,
        authorization: req.headers.get("authorization"),
        authType: req.headers.get("npm-auth-type"),
        command: req.headers.get("npm-command"),
        contentType: req.headers.get("content-type"),
        body: body === "" ? null : JSON.parse(body),
      };
      requests.push(request);
      userAgents.push(req.headers.get("user-agent"));
      return answer(request, `http://localhost:${server.port}/`);
    },
  });
  return {
    url: `http://localhost:${server.port}/`,
    /** What the key of the registry in `.npmrc` starts with. */
    host: `localhost:${server.port}`,
    port: server.port,
    requests,
    userAgents,
    [Symbol.dispose]: () => void server.stop(true),
  };
}

/** Stands in for a registry that accepts a connection and never answers on it. */
function hangUp() {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: socket => void socket.end(),
      data() {},
    },
  });
  return {
    url: `http://127.0.0.1:${listener.port}/`,
    host: `127.0.0.1:${listener.port}`,
    [Symbol.dispose]: () => void listener.stop(true),
  };
}

const donePath = "/-/v1/done?sessionId=1";
/** `base` is the path of a registry that is not at the root of its host. */
const loginRequest = (base = ""): Recorded => ({
  method: "POST",
  path: `${base}/-/v1/login`,
  authorization: null,
  authType: "web",
  command: "login",
  contentType: "application/json",
  body: { hostname: hostname() },
});
const pollRequest: Recorded = {
  method: "GET",
  path: donePath,
  authorization: null,
  authType: "web",
  command: "login",
  contentType: null,
  body: null,
};
const revokeRequest = (token: string, base = ""): Recorded => ({
  method: "DELETE",
  path: `${base}/-/user/token/${encodeURIComponent(token)}`,
  authorization: `Bearer ${token}`,
  authType: "web",
  command: "logout",
  contentType: null,
  body: null,
});

/** The answers of a registry where the login succeeds at the first poll. `token` is called once for each login. */
function webLogin(token: () => string, base = "") {
  return (request: Recorded, url: string) => {
    if (request.method === "POST" && request.path === `${base}/-/v1/login`) {
      return Response.json({ loginUrl: `${url}login/cli/1`, doneUrl: url + donePath.slice(1) });
    }
    if (request.method === "GET" && request.path === donePath) {
      return Response.json({ token: token() });
    }
    return new Response("not found", { status: 404 });
  };
}

/** A home directory with `npmrc` as its `.npmrc`, and a working directory that is not a project. */
function fixture(name: string, npmrc?: string | Buffer, files: Record<string, string> = {}) {
  const dir = tempDir(name, {
    "home/.keep": "",
    "cwd/.keep": "",
    ...(npmrc !== undefined && { "home/.npmrc": npmrc }),
    ...files,
  });
  const home = join(String(dir), "home");
  return {
    dir: String(dir),
    npmrc: join(home, ".npmrc"),
    async bun(args: string[], extraEnv: NodeJS.Dict<string> = {}, user: { uid?: number; gid?: number } = {}) {
      await using proc = Bun.spawn({
        cmd: [bunExe(), ...args],
        cwd: join(String(dir), "cwd"),
        env: { ...env, HOME: home, USERPROFILE: home, ...extraEnv },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        ...user,
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      return { stdout, stderr, exitCode };
    },
    [Symbol.dispose]: () => dir[Symbol.dispose](),
  };
}

describe.concurrent("bun pm login", () => {
  test("saves the token of a web login in ~/.npmrc, where bun pm whoami reads it", async () => {
    // Every kind of character that `bun pm login` lets a token have. What bun saves has to be what bun reads.
    const token = "Aa0!%&()*+,-./:<=>?@[]^_`{|}~";
    let polls = 0;
    using registry = mockRegistry((request, url) => {
      if (request.path === donePath && polls++ === 0) {
        return new Response("{}", { status: 202, headers: { "retry-after": "0" } });
      }
      if (request.path === "/-/whoami") {
        return request.authorization === `Bearer ${token}`
          ? Response.json({ username: "alice" })
          : Response.json({ error: "who are you?" }, { status: 401 });
      }
      return webLogin(() => token)(request, url);
    });
    using home = fixture("pm-login");
    // Without it the user agent also names the CI that the test runs in.
    const notCI = { CI: "false" };

    const login = await home.bun(["pm", "login", "--registry", registry.url], notCI);
    expect(login).toEqual({
      stdout: `Login at:\n${registry.url}login/cli/1\nLogged in on ${registry.url}.\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(login.stdout + login.stderr).not.toContain(token);
    expect(registry.requests).toEqual([loginRequest(), pollRequest, pollRequest]);

    expect(readFileSync(home.npmrc, "utf8")).toBe(`//${registry.host}/:_authToken=${token}\n`);
    // Windows has no file mode that keeps a file from the other users.
    if (!isWindows) expect(statSync(home.npmrc).mode & 0o777).toBe(0o600);

    expect(await home.bun(["pm", "whoami", "--registry", registry.url], notCI)).toEqual({
      stdout: "alice\n",
      stderr: "",
      exitCode: 0,
    });
    expect([...new Set(registry.userAgents)]).toEqual([
      `Bun/${Bun.version} ${process.platform} ${process.arch} workspaces/false`,
    ]);
  });

  test("replaces the credentials that ~/.npmrc has for the registry and keeps every other line", async () => {
    using registry = mockRegistry(webLogin(() => "new-token"));
    // The registry is the one that this file configures. The last line has no newline.
    const before = [
      "; my registries",
      `registry=${registry.url}`,
      `//${registry.host}/:_authToken=old-token`,
      `//${registry.host.toUpperCase()}/:username = old-user`,
      `  //${registry.host}/:_password="b2xkLXBhc3N3b3Jk"`,
      `//${registry.host}/:_auth=b2xkLXVzZXI6b2xkLXBhc3N3b3Jk`,
      `//${registry.host}/:email=me@example.com`,
      "",
      "# another registry, and one below this registry",
      "//other.example/:_authToken=other-token",
      "@other:registry=https://other.example/",
      `//${registry.host}/npm/:_authToken=deeper-token`,
      "always-auth=false",
    ];
    using home = fixture("pm-login-existing", before.join("\n"));
    chmodSync(home.npmrc, 0o644);

    expect(await home.bun(["pm", "login"])).toEqual({
      stdout: `Login at:\n${registry.url}login/cli/1\nLogged in on ${registry.url}.\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(readFileSync(home.npmrc, "utf8").split("\n")).toEqual([
      ...before.slice(0, 2),
      ...before.slice(6),
      `//${registry.host}/:_authToken=new-token`,
      "",
    ]);
    if (!isWindows) expect(statSync(home.npmrc).mode & 0o777).toBe(0o644);
  });

  test("--scope logs in to the registry of the scope and saves it as that", async () => {
    let logins = 0;
    using registry = mockRegistry((request, url) => {
      if (request.method === "DELETE") return new Response("{}");
      if (request.method === "POST") logins++;
      return webLogin(() => `token-${logins}`, "/team")(request, url);
    });
    // The default registry, and so far the registry of the scope. None of this is for it.
    using other = mockRegistry(() => new Response("not found", { status: 404 }));
    const otherIsDefault = { BUN_CONFIG_REGISTRY: other.url };
    using home = fixture("pm-login-scope", `@acme:registry=${other.url}\n`);
    const loggedIn = {
      stdout: `Login at:\n${registry.url}login/cli/1\nLogged in to scope @acme on ${registry.url}team/.\n`,
      stderr: "",
      exitCode: 0,
    };
    const saved = (token: string) =>
      `//${registry.host}/team/:_authToken=${token}\n@acme:registry=${registry.url}team/\n`;

    expect(
      await home.bun(["pm", "login", "--registry", `${registry.url}team/`, "--scope", "@acme"], otherIsDefault),
    ).toEqual(loggedIn);
    expect(readFileSync(home.npmrc, "utf8")).toBe(saved("token-1"));

    // Without --registry and without the `@`: the registry is the one that the file now has for the scope.
    expect(await home.bun(["pm", "login", "--scope=acme"], otherIsDefault)).toEqual(loggedIn);
    expect(readFileSync(home.npmrc, "utf8")).toBe(saved("token-2"));

    expect(await home.bun(["pm", "logout", "--scope", "@acme"], otherIsDefault)).toEqual({
      stdout: `Logged out of ${registry.url}team/.\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(readFileSync(home.npmrc, "utf8")).toBe("");
    expect(registry.requests).toEqual([
      loginRequest("/team"),
      pollRequest,
      loginRequest("/team"),
      pollRequest,
      revokeRequest("token-2", "/team"),
    ]);
    expect(other.requests).toEqual([]);
  });

  // What `echo ... > .npmrc` and `Out-File -Encoding utf8` write in Windows PowerShell. Bun reads both.
  test.each([
    ["UTF-16", [0xff, 0xfe], "utf16le"],
    ["UTF-8 with a byte order mark", [0xef, 0xbb, 0xbf], "utf8"],
  ] as const)("keeps a ~/.npmrc in %s, with its CRLF line endings", async (_, mark, encoding) => {
    using registry = mockRegistry((request, url) => {
      if (request.method === "DELETE") return new Response("{}");
      if (request.path === "/-/whoami") {
        return request.authorization === "Bearer new-token"
          ? Response.json({ username: "alice" })
          : Response.json({ error: "who are you?" }, { status: 401 });
      }
      return webLogin(() => "new-token")(request, url);
    });
    const encoded = (text: string) => Buffer.concat([Buffer.from(mark), Buffer.from(text, encoding)]);
    const before = "//other.example/:_authToken=other-token\r\n";
    using home = fixture("pm-login-encoding", encoded(before));

    expect(await home.bun(["pm", "login", "--registry", registry.url])).toMatchObject({ stderr: "", exitCode: 0 });
    expect(readFileSync(home.npmrc)).toEqual(encoded(`${before}//${registry.host}/:_authToken=new-token\r\n`));
    expect(await home.bun(["pm", "whoami", "--registry", registry.url])).toEqual({
      stdout: "alice\n",
      stderr: "",
      exitCode: 0,
    });

    expect(await home.bun(["pm", "logout", "--registry", registry.url])).toMatchObject({ stderr: "", exitCode: 0 });
    expect(readFileSync(home.npmrc)).toEqual(encoded(before));

    // A file without a line has no encoding.
    writeFileSync(home.npmrc, encoded(`//${registry.host}/:_authToken=new-token\r\n`));
    expect(await home.bun(["pm", "logout", "--registry", registry.url])).toMatchObject({ stderr: "", exitCode: 0 });
    expect(readFileSync(home.npmrc)).toEqual(Buffer.alloc(0));
  });

  test("waits a second before the next poll when the registry does not say how long", async () => {
    const polled: number[] = [];
    using registry = mockRegistry((request, url) => {
      if (request.path !== donePath) return webLogin(() => "token")(request, url);
      polled.push(performance.now());
      return polled.length === 1 ? new Response("{}", { status: 202 }) : Response.json({ token: "token" });
    });
    using home = fixture("pm-login-poll");

    expect(await home.bun(["pm", "login", "--registry", registry.url])).toMatchObject({ stderr: "", exitCode: 0 });
    expect(polled).toHaveLength(2);
    // The wait of `bun publish` at this point is half a second. Windows can end a wait a timer tick early.
    expect(polled[1] - polled[0]).toBeGreaterThan(900);
  });

  test.each([
    ["answers 404", () => new Response("not found", { status: 404 }), "it answered POST /-/v1/login with 404"],
    ["answers 405", () => new Response(null, { status: 405 }), "it answered POST /-/v1/login with 405"],
    ["answers with a page", () => new Response("<html>"), "its answer to POST /-/v1/login has no loginUrl and doneUrl"],
    [
      "answers without a URL to poll",
      () => Response.json({ loginUrl: "http://localhost/login" }),
      "its answer to POST /-/v1/login has no loginUrl and doneUrl",
    ],
  ])("a registry without web login %s: nothing is saved", async (_, answer, reason) => {
    using registry = mockRegistry(answer);
    using home = fixture("pm-login-unsupported");

    expect(await home.bun(["pm", "login", "--registry", registry.url])).toEqual({
      stdout: "",
      stderr:
        `error: ${registry.url} does not support web login: ${reason}\n` +
        `note: put a token in .npmrc (//${registry.host}/:_authToken=TOKEN) or in bunfig.toml instead\n`,
      exitCode: 1,
    });
    expect(registry.requests).toEqual([loginRequest()]);
    expect(existsSync(home.npmrc)).toBe(false);
  });

  test.each([
    ["host", (port: number) => `http://127.0.0.1:${port}/done`],
    ["port", (port: number) => `http://localhost:${port === 65535 ? port - 1 : port + 1}/done`],
    ["scheme", (port: number) => `https://localhost:${port}/done`],
  ])("refuses to poll a URL on another %s than the registry's", async (_, doneUrl) => {
    using registry = mockRegistry((_, url) =>
      Response.json({ loginUrl: `${url}login`, doneUrl: doneUrl(registry.port) }),
    );
    using home = fixture("pm-login-origin");

    expect(await home.bun(["pm", "login", "--registry", registry.url])).toEqual({
      stdout: "",
      stderr: `error: ${registry.url} answered the login with a URL to poll that is not on its origin: ${doneUrl(registry.port)}\n`,
      exitCode: 1,
    });
    expect(registry.requests).toEqual([loginRequest()]);
    expect(existsSync(home.npmrc)).toBe(false);
  });

  test("a poll that the registry answers with 401 ends the login: nothing is saved", async () => {
    using registry = mockRegistry((request, url) =>
      request.path === donePath
        ? Response.json({ error: "the session has expired" }, { status: 401 })
        : webLogin(() => "token")(request, url),
    );
    using home = fixture("pm-login-401");

    expect(await home.bun(["pm", "login", "--registry", registry.url])).toEqual({
      stdout: `Login at:\n${registry.url}login/cli/1\n`,
      stderr: `\n401 Unauthorized: ${registry.url}${donePath.slice(1)}\n\n - the session has expired\n`,
      exitCode: 1,
    });
    expect(registry.requests).toEqual([loginRequest(), pollRequest]);
    expect(existsSync(home.npmrc)).toBe(false);
  });

  const noToken = "finished the login without a token";
  const unsafeToken = "sent a token that .npmrc would not read back as written, so it was not saved";
  test.each([
    ["no token", {}, noToken],
    ["an empty token", { token: "" }, noToken],
    ["a token that is not a string", { token: 1234 }, noToken],
    ["a line feed in the token", { token: "one\n//evil.example/:_authToken=two" }, unsafeToken],
    ["a carriage return in the token", { token: "one\rtwo" }, unsafeToken],
    ["a NUL in the token", { token: "one\0two" }, unsafeToken],
    ["a space in the token", { token: "one two" }, unsafeToken],
    ["a letter outside ASCII in the token", { token: "öne" }, unsafeToken],
    ["a variable in the token", { token: "${HOME}" }, unsafeToken],
    ["a token that is a variable", { token: "$HOME" }, unsafeToken],
    ["a # in the token", { token: "one#two" }, unsafeToken],
    ["a ; in the token", { token: "one;two" }, unsafeToken],
    ["a backslash in the token", { token: "one\\two" }, unsafeToken],
    ["a token in double quotes", { token: '"one"' }, unsafeToken],
    ["a token in single quotes", { token: "'one'" }, unsafeToken],
    ["a token that .npmrc reads as a boolean", { token: "true" }, unsafeToken],
  ])("a login that ends with %s saves nothing", async (_, done, reason) => {
    using registry = mockRegistry((request, url) =>
      request.path === donePath ? Response.json(done) : webLogin(() => "token")(request, url),
    );
    using home = fixture("pm-login-token");

    expect(await home.bun(["pm", "login", "--registry", registry.url])).toEqual({
      stdout: `Login at:\n${registry.url}login/cli/1\n`,
      stderr: `error: ${registry.url} ${reason}\n`,
      exitCode: 1,
    });
    expect(existsSync(home.npmrc)).toBe(false);
  });

  test("escapes the control characters of the login page's URL", async () => {
    using registry = mockRegistry((request, url) =>
      request.method === "POST"
        ? Response.json({ loginUrl: `${url}login\x1b[2J`, doneUrl: url + donePath.slice(1) })
        : webLogin(() => "token")(request, url),
    );
    using home = fixture("pm-login-escape");

    expect(await home.bun(["pm", "login", "--registry", registry.url])).toEqual({
      stdout: `Login at:\n${registry.url}login\\x1b[2J\nLogged in on ${registry.url}.\n`,
      stderr: "",
      exitCode: 0,
    });
  });

  test("writes the .npmrc of $XDG_CONFIG_HOME when there is one, which is when bun reads it", async () => {
    using registry = mockRegistry(webLogin(() => "token"));
    using home = fixture("pm-login-xdg", "; home\n", { "xdg/.keep": "" });
    const xdg = { XDG_CONFIG_HOME: join(home.dir, "xdg") };
    const inHome = `; home\n//${registry.host}/:_authToken=token\n`;

    expect(await home.bun(["pm", "login", "--registry", registry.url], xdg)).toMatchObject({ stderr: "", exitCode: 0 });
    expect(readFileSync(home.npmrc, "utf8")).toBe(inHome);
    expect(existsSync(join(home.dir, "xdg", ".npmrc"))).toBe(false);

    writeFileSync(join(home.dir, "xdg", ".npmrc"), "; xdg\n");
    expect(await home.bun(["pm", "login", "--registry", registry.url], xdg)).toMatchObject({ stderr: "", exitCode: 0 });
    expect(readFileSync(join(home.dir, "xdg", ".npmrc"), "utf8")).toBe(`; xdg\n//${registry.host}/:_authToken=token\n`);
    expect(readFileSync(home.npmrc, "utf8")).toBe(inHome);
  });

  test("without a home directory, login fails before it asks the registry and logout finds no login", async () => {
    using registry = mockRegistry(webLogin(() => "token"));
    using home = fixture("pm-login-homeless");
    // A relative path is not a home directory.
    const homeless = { HOME: "home", USERPROFILE: "home" };

    expect(await home.bun(["pm", "login", "--registry", registry.url], homeless)).toEqual({
      stdout: "",
      stderr:
        "error: there is no home directory to save the token in\n" +
        "note: set NPM_CONFIG_USERCONFIG to the path of the .npmrc to use\n",
      exitCode: 1,
    });
    expect(await home.bun(["pm", "logout", "--registry", registry.url], homeless)).toEqual({
      stdout: "",
      stderr: `error: not logged in to ${registry.url}, so can't log out\n`,
      exitCode: 1,
    });
    expect(registry.requests).toEqual([]);

    // The directory of this file does not exist yet.
    const userconfig = join(home.dir, "elsewhere", "npmrc");
    expect(
      await home.bun(["pm", "login", "--registry", registry.url], { ...homeless, NPM_CONFIG_USERCONFIG: userconfig }),
    ).toMatchObject({ stderr: "", exitCode: 0 });
    expect(readFileSync(userconfig, "utf8")).toBe(`//${registry.host}/:_authToken=token\n`);
    expect(existsSync(home.npmrc)).toBe(false);
  });

  test.each([
    [["pm", "login", "--scope", "my org"], "invalid --scope value: my org, expected a scope such as @myorg"],
    [["pm", "login", "--scope", "@"], "invalid --scope value: @, expected a scope such as @myorg"],
    [["pm", "logout", "--scope=@a/b"], "invalid --scope value: @a/b, expected a scope such as @myorg"],
    [["pm", "whoami", "--scope", "@acme"], "--scope is only supported by `bun pm login`, `bun pm logout`"],
  ])("bun %j is an error", async (args, message) => {
    using home = fixture("pm-login-scope-flag");
    expect(await home.bun(args)).toEqual({ stdout: "", stderr: `error: ${message}\n`, exitCode: 1 });
  });

  test("bun pm knows the two commands", async () => {
    // Only a project gets the suggestion for a subcommand that does not exist.
    using home = fixture("pm-login-help", undefined, { "cwd/package.json": `{ "name": "pm-login-help" }` });

    const help = await home.bun(["pm", "--help"]);
    const lines = help.stdout.split("\n");
    const login = lines.findIndex(line => line.startsWith("  bun pm login "));
    expect(lines.slice(login, login + 6)).toEqual([
      "  bun pm login                log in to a registry in the browser and save the token in your .npmrc",
      "  ├ --registry <url>          the registry to log in to, instead of the default one",
      "  └ --scope <@scope>          log in to a scope's registry, and save it as that scope's registry",
      "  bun pm logout               revoke the token of a registry and remove it from your .npmrc",
      "  ├ --registry <url>          the registry to log out of, instead of the default one",
      "  └ --scope <@scope>          log out of a scope's registry, and remove it as that scope's registry",
    ]);
    expect({ stderr: help.stderr, exitCode: help.exitCode }).toEqual({ stderr: "", exitCode: 0 });

    expect(await Promise.all([home.bun(["pm", "logn"]), home.bun(["pm", "logot"])])).toEqual([
      {
        stdout: help.stdout,
        stderr: '\nerror: unknown command "logn"\nnote: did you mean "bun pm login"?\n',
        exitCode: 1,
      },
      {
        stdout: help.stdout,
        stderr: '\nerror: unknown command "logot"\nnote: did you mean "bun pm logout"?\n',
        exitCode: 1,
      },
    ]);
  });

  test("a registry that gives no answer is an error", async () => {
    using registry = hangUp();
    using home = fixture("pm-login-no-answer");

    const login = await home.bun(["pm", "login", "--registry", registry.url], { BUN_CONFIG_HTTP_RETRY_COUNT: "0" });
    // The name of the error is the platform's.
    expect({ ...login, stderr: login.stderr.replace(/^\w+: /, "<error>: ") }).toEqual({
      stdout: "",
      stderr: "<error>: could not send the login request to the registry\n",
      exitCode: 1,
    });
    expect(existsSync(home.npmrc)).toBe(false);
  });

  test("a ~/.npmrc that cannot be read is an error, before the registry is asked for a token", async () => {
    using registry = mockRegistry(webLogin(() => "token"));
    using home = fixture("pm-login-unreadable");
    mkdirSync(home.npmrc);

    const { stdout, stderr, exitCode } = await home.bun(["pm", "login", "--registry", registry.url]);
    // Which system call fails on a directory, and with which error, is the platform's.
    expect(stderr).toContain(`: failed to read ${home.npmrc} (`);
    expect({ stdout, exitCode }).toEqual({ stdout: "", exitCode: 1 });
    expect(registry.requests).toEqual([]);
  });

  // `unprivilegedSpawnOptions` is for POSIX, where root can write to a read-only file.
  test.skipIf(isWindows)("a ~/.npmrc that cannot be written is an error, and stays as it is", async () => {
    using registry = mockRegistry(webLogin(() => "token"));
    using home = fixture("pm-login-read-only", "; mine\n");
    chmodSync(home.npmrc, 0o444);
    using unprivileged = unprivilegedSpawnOptions(home.dir);

    expect(await home.bun(["pm", "login", "--registry", registry.url], {}, unprivileged)).toEqual({
      stdout: `Login at:\n${registry.url}login/cli/1\n`,
      stderr: `EACCES: Permission denied: failed to write ${home.npmrc} (open)\n`,
      exitCode: 1,
    });
    expect(readFileSync(home.npmrc, "utf8")).toBe("; mine\n");
  });

  /** `bun pm login` on a terminal of its own, until it says that it is logged in. ENTER is typed when it asks. */
  async function loginOnTerminal(home: ReturnType<typeof fixture>, url: string, extraEnv: NodeJS.Dict<string> = {}) {
    const decoder = new TextDecoder();
    let output = "";
    let typed = false;
    const loggedIn = Promise.withResolvers<void>();
    await using proc = Bun.spawn({
      cmd: [bunExe(), "pm", "login", "--registry", url],
      cwd: join(home.dir, "cwd"),
      env: { ...env, HOME: join(home.dir, "home"), ...extraEnv },
      terminal: {
        cols: 200,
        rows: 50,
        data(terminal, chunk) {
          output += decoder.decode(chunk, { stream: true });
          if (!typed && output.includes("Press ENTER to open in the browser...")) {
            typed = true;
            terminal.write("\r");
          }
          if (output.endsWith(`Logged in on ${url}.\r\n`)) loggedIn.resolve();
        },
        exit() {
          loggedIn.reject(new Error(`bun pm login exited before it logged in:\n${output}`));
        },
      },
    });
    try {
      await loggedIn.promise;
      return { output, exitCode: await proc.exited };
    } finally {
      proc.terminal!.close();
    }
  }

  // Only on Linux is the opener looked up in $PATH, where a test can put its own.
  test.skipIf(!isLinux)("on a terminal, ENTER opens the login page in the browser", async () => {
    using home = fixture("pm-login-terminal", undefined, {
      "opener/xdg-open": `#!/bin/sh\necho "$1" >> "$OPENED"\n`,
    });
    chmodSync(join(home.dir, "opener", "xdg-open"), 0o755);
    const openedPath = join(home.dir, "opened");
    const opened = () => (existsSync(openedPath) ? readFileSync(openedPath, "utf8") : "");
    // The login lasts until the page is open.
    using registry = mockRegistry((request, url) =>
      request.path === donePath && opened() === ""
        ? new Response("{}", { status: 202, headers: { "retry-after": "0" } })
        : webLogin(() => "token")(request, url),
    );

    const { output, exitCode } = await loginOnTerminal(home, registry.url, {
      OPENED: openedPath,
      PATH: [join(home.dir, "opener"), env.PATH ?? ""].join(delimiter),
    });

    expect(opened()).toBe(`${registry.url}login/cli/1\n`);
    expect(output).toStartWith(`Login at:\r\n${registry.url}login/cli/1\r\nPress ENTER to open in the browser...\r\n`);
    expect(exitCode).toBe(0);
  });

  // The terminal that Windows gives a child process redraws what the child prints.
  test.skipIf(isWindows)(
    "on a terminal, a page that is not on the web comes without the offer to open it",
    async () => {
      using registry = mockRegistry((request, url) =>
        request.method === "POST"
          ? Response.json({ loginUrl: "customapp://login", doneUrl: url + donePath.slice(1) })
          : webLogin(() => "token")(request, url),
      );
      using home = fixture("pm-login-terminal-app");

      expect(await loginOnTerminal(home, registry.url)).toEqual({
        output: `Login at:\r\ncustomapp://login\r\nLogged in on ${registry.url}.\r\n`,
        exitCode: 0,
      });
    },
  );
});

describe.concurrent("bun pm logout", () => {
  test("revokes the token and removes the credentials of the registry from ~/.npmrc", async () => {
    const token = "tok/en+1=";
    using registry = mockRegistry(() => new Response("{}"));
    const kept = [
      "# kept",
      "//other.example/:_authToken=other-token",
      `//${registry.host}/:email=me@example.com`,
      `@acme:registry=${registry.url}`,
      "",
    ];
    using home = fixture(
      "pm-logout",
      [...kept.slice(0, 2), `//${registry.host}/:_authToken=${token}`, ...kept.slice(2)].join("\n"),
    );

    expect(await home.bun(["pm", "logout", "--registry", registry.url])).toEqual({
      stdout: `Logged out of ${registry.url}.\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(registry.requests).toEqual([revokeRequest(token)]);
    expect(readFileSync(home.npmrc, "utf8")).toBe(kept.join("\n"));

    expect(await home.bun(["pm", "logout", "--registry", registry.url])).toEqual({
      stdout: "",
      stderr: `error: not logged in to ${registry.url}, so can't log out\n`,
      exitCode: 1,
    });
    expect(registry.requests).toEqual([revokeRequest(token)]);
    expect(readFileSync(home.npmrc, "utf8")).toBe(kept.join("\n"));
  });

  test("removes a username and password without a request to the registry", async () => {
    using registry = mockRegistry(() => new Response("{}"));
    using home = fixture(
      "pm-logout-basic",
      `//${registry.host}/:username=me\n//${registry.host}/:_password=cGFzc3dvcmQ=\n; kept\n`,
    );

    expect(await home.bun(["pm", "logout", "--registry", registry.url])).toEqual({
      stdout: `Logged out of ${registry.url}.\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(registry.requests).toEqual([]);
    expect(readFileSync(home.npmrc, "utf8")).toBe("; kept\n");
  });

  test("logs out of the credentials that a request to the registry gets from a shorter key", async () => {
    using registry = mockRegistry(() => new Response("{}"));
    using home = fixture("pm-logout-walk", `//${registry.host}/:_authToken=host-token\n`);

    expect(await home.bun(["pm", "logout", "--registry", `${registry.url}npm/`])).toEqual({
      stdout: `Logged out of ${registry.url}npm/.\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(registry.requests).toEqual([revokeRequest("host-token", "/npm")]);
    expect(readFileSync(home.npmrc, "utf8")).toBe("");
  });

  test("only logs out of what ~/.npmrc has", async () => {
    using registry = mockRegistry(() => new Response("{}"));
    const project = `//${registry.host}/:_authToken=project-token\n`;
    using home = fixture("pm-logout-project", undefined, { "cwd/.npmrc": project });

    expect(await home.bun(["pm", "logout", "--registry", registry.url])).toEqual({
      stdout: "",
      stderr: `error: not logged in to ${registry.url}, so can't log out\n`,
      exitCode: 1,
    });
    expect(registry.requests).toEqual([]);
    expect(readFileSync(join(home.dir, "cwd", ".npmrc"), "utf8")).toBe(project);
    expect(existsSync(home.npmrc)).toBe(false);
  });

  // One request each, so that the registry sees the revocation once.
  const once = { BUN_CONFIG_HTTP_RETRY_COUNT: "0" };

  test.each([
    ["answers 500", () => new Response("no", { status: 500 }), "the registry answered 500"],
    ["answers 404", () => new Response("no", { status: 404 }), "the registry answered 404"],
  ])("still removes the token when the registry %s to its revocation", async (_, answer, reason) => {
    using registry = mockRegistry(answer);
    using home = fixture("pm-logout-refused", `//${registry.host}/:_authToken=token\n; kept\n`);

    expect(await home.bun(["pm", "logout", "--registry", registry.url], once)).toEqual({
      stdout: `Logged out of ${registry.url}.\n`,
      stderr: `warn: could not revoke the token on ${registry.url}, which may still accept it: ${reason}\n`,
      exitCode: 0,
    });
    expect(registry.requests).toEqual([revokeRequest("token")]);
    expect(readFileSync(home.npmrc, "utf8")).toBe("; kept\n");
  });

  test("still removes the token when the registry gives no answer", async () => {
    using registry = hangUp();
    using home = fixture("pm-logout-no-answer", `//${registry.host}/:_authToken=token\n`);

    const logout = await home.bun(["pm", "logout", "--registry", registry.url], once);
    // The name of the error is the platform's.
    expect({ ...logout, stderr: logout.stderr.replace(/: \w+\n$/, ": <error>\n") }).toEqual({
      stdout: `Logged out of ${registry.url}.\n`,
      stderr: `warn: could not revoke the token on ${registry.url}, which may still accept it: <error>\n`,
      exitCode: 0,
    });
    expect(readFileSync(home.npmrc, "utf8")).toBe("");
  });
});
