// The bundler cuts this file up with regular expressions: a `type` ends at the first "$", and the parameters of an exported function at the first ")".
interface ShellResolve {
  (code: number, stdout: Buffer, stderr: Buffer): void;
}
type ShellReject = (error: unknown) => void;
interface CreateShellInterpreter {
  (resolve: ShellResolve, reject: ShellReject, args: $Bindgen.ParsedShellScript): $Bindgen.ShellInterpreter;
}
interface CreateParsedShellScript {
  (raw: readonly string[], args: unknown[]): $Bindgen.ParsedShellScript;
}

export function createBunShellTemplateFunction(
  createShellInterpreter_: CreateShellInterpreter,
  createParsedShellScript_: CreateParsedShellScript,
) {
  const createShellInterpreter = createShellInterpreter_;
  const createParsedShellScript = createParsedShellScript_;

  function lazyBufferToHumanReadableString(this: Buffer) {
    return this.toString();
  }

  class ShellError extends Error {
    #output?: ShellOutput = undefined;
    info;
    exitCode!: number;
    stdout!: Buffer;
    stderr!: Buffer;

    constructor() {
      super("");
    }

    initialize(output: ShellOutput, code: number) {
      this.message = `Failed with exit code ${code}`;
      this.#output = output;
      this.name = "ShellError";

      // We previously added this so that errors would display the "info" property
      // We fixed that, but now it displays both.
      Object.defineProperty(this, "info", {
        value: {
          exitCode: code,
          stderr: output.stderr,
          stdout: output.stdout,
        },
        writable: true,
        enumerable: false,
        configurable: true,
      });

      this.info.stdout.toJSON = lazyBufferToHumanReadableString;
      this.info.stderr.toJSON = lazyBufferToHumanReadableString;

      this.stdout = output.stdout;
      this.stderr = output.stderr;
      this.exitCode = code;
    }

    text(encoding?: string) {
      return this.#output!.text(encoding);
    }

    json() {
      return this.#output!.json();
    }

    arrayBuffer() {
      return this.#output!.arrayBuffer();
    }

    bytes() {
      return this.#output!.bytes();
    }

    blob() {
      return this.#output!.blob();
    }
  }

  class ShellOutput {
    stdout: Buffer;
    stderr: Buffer;
    exitCode: number;

    constructor(stdout: Buffer, stderr: Buffer, exitCode: number) {
      this.stdout = stdout;
      this.stderr = stderr;
      this.exitCode = exitCode;
    }

    text(encoding?: string) {
      return this.stdout.toString(encoding);
    }

    json() {
      return JSON.parse(this.stdout.toString());
    }

    arrayBuffer() {
      return this.stdout.buffer;
    }

    bytes() {
      return new Uint8Array(this.arrayBuffer());
    }

    blob() {
      return new Blob([this.stdout]);
    }
  }

  class ShellPromise extends Promise<ShellOutput> {
    #args: $Bindgen.ParsedShellScript | undefined = undefined;
    #hasRun: boolean = false;
    #throws: boolean = true;
    #resolve: ShellResolve;
    #reject: ShellReject;
    // Set while the script runs, so that `kill()` can reach it.
    #interp: $Bindgen.ShellInterpreter | undefined = undefined;
    #signal: AbortSignal | undefined = undefined;
    #timeout: number | undefined = undefined;
    #timer: Timer | undefined = undefined;
    #onAbort: (() => void) | undefined = undefined;

    constructor(args: $Bindgen.ParsedShellScript, throws: boolean) {
      // Create the error immediately so it captures the stacktrace at the point
      // of the shell script's invocation. Just creating the error should be
      // relatively cheap, the costly work is actually computing the stacktrace
      // (`computeErrorInfo()` in ZigGlobalObject.cpp)
      let potentialError: ShellError | undefined = new ShellError();
      let resolve!: ShellResolve, reject!: ShellReject;

      super((res, rej) => {
        resolve = (code, stdout, stderr) => {
          this.#settled();
          const out = new ShellOutput(stdout, stderr, code);
          if (this.#throws && code !== 0) {
            potentialError!.initialize(out, code);
            rej(potentialError);
          } else {
            // Set to undefined to hint to the GC that this is unused so it can
            // potentially GC it earlier
            potentialError = undefined;
            res(out);
          }
        };
        // Only for a JS error raised by the interpreter itself; exit codes go through `resolve`.
        reject = error => {
          this.#settled();
          potentialError = undefined;
          rej(error);
        };
      });

      this.#throws = throws;
      this.#args = args;
      this.#hasRun = false;
      this.#resolve = resolve;
      this.#reject = reject;

      // this.#immediate = setImmediate(autoStartShell, this).unref();
    }

    cwd(newCwd?: string): this {
      this.#throwIfRunning();
      if (typeof newCwd === "undefined" || newCwd === "." || newCwd === "" || newCwd === "./") {
        newCwd = defaultCwd ?? process.cwd();
      }
      this.#args!.setCwd(newCwd!);
      return this;
    }

    env(newEnv: Record<string, string | undefined>): this {
      this.#throwIfRunning();
      if (typeof newEnv === "undefined") {
        newEnv = defaultEnv;
      }

      this.#args!.setEnv(newEnv);
      return this;
    }

    #run() {
      if (!this.#hasRun) {
        this.#hasRun = true;

        // `then()` calls this, so a setup failure must reject, not throw.
        try {
          const signal = this.#signal;
          // Aborted already: mark the script killed, so that it finishes without running anything.
          if (signal?.aborted) this.#args!.kill();
          let interp = createShellInterpreter(this.#resolve, this.#reject, this.#args!);
          this.#args = undefined;
          this.#interp = interp;
          if (signal && !signal.aborted) {
            signal.addEventListener("abort", (this.#onAbort = () => this.#kill()), { once: true });
          }
          const timeout = this.#timeout;
          if (timeout !== undefined) {
            // The running script keeps the process alive, not the timer.
            this.#timer = setTimeout(() => this.#kill(), timeout).unref();
          }
          interp.run();
        } catch (e) {
          this.#args = undefined;
          this.#reject(e);
        }
      }
    }

    // The promise is settled: nothing is left to kill.
    #settled() {
      this.#interp = undefined;
      const onAbort = this.#onAbort;
      if (onAbort) {
        this.#onAbort = undefined;
        this.#signal!.removeEventListener("abort", onAbort);
      }
      this.#signal = undefined;
      const timer = this.#timer;
      if (timer !== undefined) {
        this.#timer = undefined;
        clearTimeout(timer);
      }
    }

    // Not started: it will not run. Running: its processes get the signal. Settled: nothing to do.
    #kill(signal?: number | NodeJS.Signals) {
      (this.#args ?? this.#interp)?.kill(signal);
    }

    kill(signal?: number | NodeJS.Signals): void {
      this.#kill(signal);
    }

    killSignal(signal: number | NodeJS.Signals): this {
      this.#throwIfRunning();
      this.#args!.setKillSignal(signal);
      return this;
    }

    signal(signal: AbortSignal): this {
      this.#throwIfRunning();
      if (!$inheritsAbortSignal(signal)) {
        throw $ERR_INVALID_ARG_TYPE("signal", "AbortSignal", signal);
      }
      this.#signal = signal;
      return this;
    }

    timeout(ms: number): this {
      this.#throwIfRunning();
      if (typeof ms !== "number") {
        throw $ERR_INVALID_ARG_TYPE("ms", "number", ms);
      }
      // A timer cannot wait longer than 2 ** 31 - 1 ms.
      if (!(ms >= 0 && ms <= 2147483647)) {
        throw $ERR_OUT_OF_RANGE("ms", ">= 0 && <= 2147483647", ms);
      }
      this.#timeout = ms;
      return this;
    }

    #quiet(isQuiet: boolean = true): this {
      this.#throwIfRunning();
      this.#args!.setQuiet(isQuiet);
      return this;
    }

    quiet(isQuiet: boolean | undefined): this {
      return this.#quiet(isQuiet ?? true);
    }

    nothrow(): this {
      this.#throws = false;
      return this;
    }

    throws(doThrow: boolean | undefined): this {
      this.#throws = !!doThrow;
      return this;
    }

    async text(encoding?: string) {
      const { stdout } = (await this.#quiet(true)) as ShellOutput;
      return stdout.toString(encoding);
    }

    async json() {
      const { stdout } = (await this.#quiet(true)) as ShellOutput;
      return JSON.parse(stdout.toString());
    }

    async *lines() {
      const { stdout } = (await this.#quiet(true)) as ShellOutput;

      if (process.platform === "win32") {
        yield* stdout.toString().split(/\r?\n/);
      } else {
        yield* stdout.toString().split("\n");
      }
    }

    async arrayBuffer() {
      const { stdout } = (await this.#quiet(true)) as ShellOutput;
      return stdout.buffer;
    }

    async bytes() {
      return this.arrayBuffer().then(x => new Uint8Array(x));
    }

    async blob() {
      const { stdout } = (await this.#quiet(true)) as ShellOutput;
      return new Blob([stdout]);
    }

    #throwIfRunning() {
      if (this.#hasRun) throw new Error("Shell is already running");
    }

    run(): this {
      this.#run();
      return this;
    }

    then<TResult1 = ShellOutput, TResult2 = never>(
      onfulfilled?: ((value: ShellOutput) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      this.#run();

      return super.then(onfulfilled, onrejected);
    }

    static get [Symbol.species]() {
      return Promise;
    }
  }

  var defaultEnv = process.env || {};
  const originalDefaultEnv = defaultEnv;
  var defaultCwd: string | undefined = undefined;

  const cwdSymbol = Symbol("cwd");
  const envSymbol = Symbol("env");
  const throwsSymbol = Symbol("throws");

  class ShellPrototype {
    [cwdSymbol]: string | undefined;
    [envSymbol]: Record<string, string | undefined> | undefined;
    [throwsSymbol]: boolean = true;

    env(newEnv: Record<string, string | undefined>) {
      if (typeof newEnv === "undefined" || newEnv === originalDefaultEnv) {
        this[envSymbol] = originalDefaultEnv;
      } else if (newEnv) {
        this[envSymbol] = Object.assign({}, newEnv);
      } else {
        throw new TypeError("env must be an object or undefined");
      }

      return this;
    }

    cwd(newCwd: string | undefined) {
      if (typeof newCwd === "undefined" || typeof newCwd === "string") {
        if (newCwd === "." || newCwd === "" || newCwd === "./") {
          newCwd = defaultCwd ?? process.cwd();
        }

        this[cwdSymbol] = newCwd;
      } else {
        throw new TypeError("cwd must be a string or undefined");
      }

      return this;
    }

    nothrow() {
      this[throwsSymbol] = false;
      return this;
    }

    throws(doThrow: boolean | undefined) {
      this[throwsSymbol] = !!doThrow;
      return this;
    }
  }

  var BunShell = function BunShell(first: TemplateStringsArray, ...rest: unknown[]) {
    if (first?.raw === undefined) throw new Error("Please use '$' as a tagged template function: $`cmd arg1 arg2`");
    const parsed_shell_script = createParsedShellScript(first.raw, rest);

    const cwd = BunShell[cwdSymbol];
    const env = BunShell[envSymbol];
    const throws = BunShell[throwsSymbol];

    // cwd must be set before env or else it will be injected into env as "PWD=/"
    if (cwd) parsed_shell_script.setCwd(cwd);
    if (env) parsed_shell_script.setEnv(env);

    return new ShellPromise(parsed_shell_script, throws);
  };

  function Shell() {
    if (!new.target) {
      throw new TypeError("Class constructor Shell cannot be invoked without 'new'");
    }

    var Shell = function Shell(first: TemplateStringsArray, ...rest: unknown[]) {
      if (first?.raw === undefined) throw new Error("Please use '$' as a tagged template function: $`cmd arg1 arg2`");
      const parsed_shell_script = createParsedShellScript(first.raw, rest);

      const cwd = Shell[cwdSymbol];
      const env = Shell[envSymbol];
      const throws = Shell[throwsSymbol];

      // cwd must be set before env or else it will be injected into env as "PWD=/"
      if (cwd) parsed_shell_script.setCwd(cwd);
      if (env) parsed_shell_script.setEnv(env);

      return new ShellPromise(parsed_shell_script, throws);
    };

    const prototype = new.target.prototype;
    Object.setPrototypeOf(Shell, $isObject(prototype) ? prototype : ShellPrototype.prototype);
    Object.defineProperty(Shell, "name", { value: "Shell", configurable: true, enumerable: true });

    Shell[cwdSymbol] = defaultCwd;
    Shell[envSymbol] = defaultEnv;
    Shell[throwsSymbol] = true;

    return Shell;
  }

  Shell.prototype = ShellPrototype.prototype;
  Object.setPrototypeOf(Shell, ShellPrototype);
  Object.setPrototypeOf(BunShell, ShellPrototype.prototype);

  BunShell[cwdSymbol] = defaultCwd;
  BunShell[envSymbol] = defaultEnv;
  BunShell[throwsSymbol] = true;

  Object.defineProperties(BunShell, {
    Shell: {
      value: Shell,
      enumerable: true,
    },
    ShellPromise: {
      value: ShellPromise,
      enumerable: true,
    },
    ShellError: {
      value: ShellError,
      enumerable: true,
    },
  });

  return BunShell;
}
