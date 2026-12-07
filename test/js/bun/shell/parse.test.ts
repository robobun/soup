import { shellInternals } from "bun:internal-for-testing";
import { bunEnv, bunExe, isASAN, isDebug } from "harness";
import { createTestBuilder, redirect } from "./util";
const { parse } = shellInternals;
const TestBuilder = createTestBuilder(import.meta.path);

describe("parse shell", () => {
  test("basic", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              cmd: {
                assigns: [],
                name_and_args: [
                  {
                    simple: {
                      Text: "echo",
                    },
                  },
                  {
                    simple: {
                      Text: "foo",
                    },
                  },
                ],
                redirect: redirect({}),
                redirect_file: null,
              },
            },
          ],
        },
      ],
    };

    const result = parse`echo foo`;
    expect(JSON.parse(result)).toEqual(expected);
  });

  test("arithmetic", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              cmd: {
                assigns: [],
                name_and_args: [
                  { simple: { Text: "echo" } },
                  {
                    simple: {
                      arith: {
                        compound: {
                          atoms: [{ Text: "1 + " }, { Var: "x" }],
                          brace_expansion_hint: false,
                          glob_hint: false,
                        },
                      },
                    },
                  },
                  {
                    compound: {
                      atoms: [{ Text: "a" }, { arith: { simple: { Text: "2" } } }],
                      brace_expansion_hint: false,
                      glob_hint: false,
                    },
                  },
                  {
                    simple: {
                      arith: { compound: { atoms: [], brace_expansion_hint: false, glob_hint: false } },
                    },
                  },
                ],
                redirect: redirect({}),
                redirect_file: null,
              },
            },
          ],
        },
      ],
    };

    expect(JSON.parse(parse`echo $((1 + $x)) a$((2)) $(())`)).toEqual(expected);
    expect(JSON.parse(parse`i=$((i + 1))`)).toEqual({
      stmts: [{ exprs: [{ assign: [{ label: "i", value: { simple: { arith: { simple: { Text: "i + 1" } } } } }] }] }],
    });
  });

  test("basic redirect", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              cmd: {
                assigns: [],
                name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "foo" } }],
                redirect: redirect({ stdout: true }),
                redirect_file: { atom: { simple: { Text: "lmao.txt" } } },
              },
            },
          ],
        },
      ],
    };

    const result = JSON.parse(parse`echo foo > lmao.txt`);
    expect(result).toEqual(expected);
  });

  test("single atom", () => {
    expect(JSON.parse(parse`ls`)).toEqual({
      stmts: [
        {
          exprs: [
            {
              cmd: {
                assigns: [],
                name_and_args: [{ simple: { Text: "ls" } }],
                redirect: redirect({}),
                redirect_file: null,
              },
            },
          ],
        },
      ],
    });

    expect(JSON.parse(parse`echo ~`)).toEqual({
      stmts: [
        {
          exprs: [
            {
              cmd: {
                assigns: [],
                name_and_args: [{ simple: { Text: "echo" } }, { simple: { tilde: {} } }],
                redirect: redirect({}),
                redirect_file: null,
              },
            },
          ],
        },
      ],
    });
  });

  test("compound atom", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              cmd: {
                assigns: [],
                name_and_args: [
                  {
                    compound: {
                      atoms: [{ Text: "FOO " }, { Var: "NICE" }, { Text: "!" }],
                      brace_expansion_hint: false,
                      glob_hint: false,
                    },
                  },
                ],
                redirect: redirect({}),
                redirect_file: null,
              },
            },
          ],
        },
      ],
    };

    const result = JSON.parse(parse`"FOO $NICE!"`);
    console.log("Result", JSON.stringify(result));
    expect(result).toEqual(expected);
  });

  test("pipelines", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              pipeline: {
                items: [
                  {
                    cmd: {
                      assigns: [],
                      name_and_args: [{ simple: { Text: "echo" } }],
                      redirect: redirect({ stdout: true }),
                      redirect_file: { atom: { simple: { Text: "foo.txt" } } },
                    },
                  },
                  {
                    cmd: {
                      assigns: [],
                      name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "hi" } }],
                      redirect: redirect({}),
                      redirect_file: null,
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const result = JSON.parse(parse`echo > foo.txt | echo hi`);
    // console.log(result);
    expect(result).toEqual(expected);
  });

  test("binary expressions", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              binary: {
                op: "Or",
                left: {
                  binary: {
                    op: "And",
                    left: {
                      cmd: {
                        assigns: [],
                        name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "foo" } }],
                        redirect: redirect(),
                        redirect_file: null,
                      },
                    },
                    right: {
                      cmd: {
                        assigns: [],
                        name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "bar" } }],
                        redirect: redirect(),
                        redirect_file: null,
                      },
                    },
                  },
                },
                right: {
                  cmd: {
                    assigns: [],
                    name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "lmao" } }],
                    redirect: redirect(),
                    redirect_file: null,
                  },
                },
              },
            },
          ],
        },
      ],
    };
    const result = JSON.parse(parse`echo foo && echo bar || echo lmao`);
    // console.log(result);
    expect(result).toEqual(expected);
  });

  test("precedence", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              binary: {
                op: "And",
                left: {
                  binary: {
                    op: "And",
                    left: {
                      assign: [{ label: "FOO", value: { simple: { Text: "bar" } } }],
                    },
                    right: {
                      cmd: {
                        assigns: [],
                        name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "foo" } }],
                        redirect: redirect(),
                        redirect_file: null,
                      },
                    },
                  },
                },
                right: {
                  pipeline: {
                    items: [
                      {
                        cmd: {
                          assigns: [],
                          name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "bar" } }],
                          redirect: redirect(),
                          redirect_file: null,
                        },
                      },
                      {
                        cmd: {
                          assigns: [],
                          name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "lmao" } }],
                          redirect: redirect(),
                          redirect_file: null,
                        },
                      },
                      {
                        cmd: {
                          assigns: [],
                          name_and_args: [{ simple: { Text: "cat" } }],
                          redirect: redirect({ stdout: true }),
                          redirect_file: {
                            atom: { simple: { Text: "foo.txt" } },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      ],
    };

    const result = parse`FOO=bar && echo foo && echo bar | echo lmao | cat > foo.txt`;
    // console.log(result);
    expect(JSON.parse(result)).toEqual(expected);
  });

  test("assigns", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              cmd: {
                assigns: [
                  { label: "FOO", value: { simple: { Text: "bar" } } },
                  { label: "BAR", value: { simple: { Text: "baz" } } },
                ],
                name_and_args: [{ simple: { Text: "export" } }, { simple: { Text: "LMAO=nice" } }],
                redirect: {
                  stdin: false,
                  stdout: false,
                  stderr: false,
                  append: false,
                  duplicate_out: false,
                  __unused: 0,
                },
                redirect_file: null,
              },
            },
          ],
        },
      ],
    };

    const result = JSON.parse(parse`FOO=bar BAR=baz export LMAO=nice`);
    console.log("Result", JSON.stringify(result));
    expect(result).toEqual(expected);
  });

  test("redirect js obj", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              binary: {
                op: "And",
                left: {
                  cmd: {
                    assigns: [],
                    name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "foo" } }],
                    redirect: redirect({ stdout: true }),
                    redirect_file: { jsbuf: { idx: 0 } },
                  },
                },
                right: {
                  cmd: {
                    assigns: [],
                    name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "foo" } }],
                    redirect: redirect({ stdout: true }),
                    redirect_file: { jsbuf: { idx: 1 } },
                  },
                },
              },
            },
          ],
        },
      ],
    };

    const buffer = new Uint8Array(1 << 20);
    const buffer2 = new Uint8Array(1 << 20);
    const result = JSON.parse(parse`echo foo > ${buffer} && echo foo > ${buffer2}`);

    // console.log("Result", JSON.stringify(result));
    expect(result).toEqual(expected);
  });

  test("cmd subst", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              cmd: {
                assigns: [],
                name_and_args: [
                  { simple: { Text: "echo" } },
                  {
                    simple: {
                      cmd_subst: {
                        script: {
                          stmts: [
                            {
                              exprs: [
                                {
                                  cmd: {
                                    assigns: [],
                                    name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "1" } }],
                                    redirect: {
                                      stdin: false,
                                      stdout: false,
                                      stderr: false,
                                      append: false,
                                      duplicate_out: false,
                                      __unused: 0,
                                    },
                                    redirect_file: null,
                                  },
                                },
                              ],
                            },
                            {
                              exprs: [
                                {
                                  cmd: {
                                    assigns: [],
                                    name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "2" } }],
                                    redirect: {
                                      stdin: false,
                                      stdout: false,
                                      stderr: false,
                                      append: false,
                                      duplicate_out: false,
                                      __unused: 0,
                                    },
                                    redirect_file: null,
                                  },
                                },
                              ],
                            },
                          ],
                        },
                        quoted: true,
                      },
                    },
                  },
                ],
                redirect: {
                  stdin: false,
                  stdout: false,
                  stderr: false,
                  append: false,
                  duplicate_out: false,
                  __unused: 0,
                },
                redirect_file: null,
              },
            },
          ],
        },
      ],
    };

    const result = JSON.parse(parse`echo "$(echo 1; echo 2)"`);
    expect(result).toEqual(expected);
  });

  test("cmd subst edgecase", () => {
    const expected = {
      stmts: [
        {
          exprs: [
            {
              binary: {
                op: "And",
                left: {
                  cmd: {
                    assigns: [],
                    name_and_args: [
                      { simple: { Text: "echo" } },
                      {
                        simple: {
                          cmd_subst: {
                            script: {
                              stmts: [
                                {
                                  exprs: [
                                    {
                                      cmd: {
                                        assigns: [],
                                        name_and_args: [{ simple: { Text: "ls" } }, { simple: { Text: "foo" } }],
                                        redirect: {
                                          stdin: false,
                                          stdout: false,
                                          stderr: false,
                                          append: false,
                                          duplicate_out: false,
                                          __unused: 0,
                                        },
                                        redirect_file: null,
                                      },
                                    },
                                  ],
                                },
                              ],
                            },
                            quoted: false,
                          },
                        },
                      },
                    ],
                    redirect: {
                      stdin: false,
                      stdout: false,
                      stderr: false,
                      append: false,
                      duplicate_out: false,
                      __unused: 0,
                    },
                    redirect_file: null,
                  },
                },
                right: {
                  cmd: {
                    assigns: [],
                    name_and_args: [{ simple: { Text: "echo" } }, { simple: { Text: "nice" } }],
                    redirect: {
                      stdin: false,
                      stdout: false,
                      stderr: false,
                      append: false,
                      duplicate_out: false,
                      __unused: 0,
                    },
                    redirect_file: null,
                  },
                },
              },
            },
          ],
        },
      ],
    };
    const result = JSON.parse(parse`echo $(ls foo) && echo nice`);
    expect(result).toEqual(expected);
  });

  // `${` in a JS template literal starts an interpolation, so the sources
  // here go to the parser as a raw array.
  describe("${...}", () => {
    const first = (source: string) => JSON.parse(parse({ raw: [source] })).stmts[0].exprs[0];
    // The arguments of `echo`. An argument that is one atom is that atom.
    const unwrap = (cmd: any) => cmd.name_and_args.slice(1).map((arg: any) => arg.simple ?? arg);
    const args = (source: string) => unwrap(first("echo " + source).cmd);
    const compound = (...atoms: object[]) => ({ compound: { atoms, brace_expansion_hint: false, glob_hint: false } });
    const param = (name: string, op: string, ...word: object[]) => ({ param: { name, op, quoted: false, word } });
    const quoted = (name: string, op: string, ...word: object[]) => ({ param: { name, op, quoted: true, word } });
    const positional = (argv: number, op: string, ...word: object[]) => ({ param: { argv, op, quoted: false, word } });
    const operators = [":-", "-", ":+", "+", ":=", "=", ":?", "?", "#", "##", "%", "%%"];

    test("${NAME} and ${1} are the atoms of $NAME and $1", () => {
      expect(args('${X} ${1} a${X}b "${X}"')).toEqual([
        { Var: "X" },
        { VarArgv: 1 },
        compound({ Text: "a" }, { Var: "X" }, { Text: "b" }),
        compound({ Var: "X" }, { quoted_empty: {} }),
      ]);
    });

    test("${10}, ${#NAME} and a bad substitution", () => {
      expect(args('${10} ${#X} ${#1} "${#X}" "${10}"')).toEqual([
        positional(10, "value"),
        param("X", "length"),
        positional(1, "length"),
        quoted("X", "length"),
        { param: { argv: 10, op: "value", quoted: true, word: [] } },
      ]);
      // The name is the text of the form.
      expect(args('${X/a/b} "${X^^}" ${}')).toEqual([
        param("${X/a/b}", "bad"),
        quoted("${X^^}", "bad"),
        param("${}", "bad"),
      ]);
    });

    test("each operator, behind a name and behind a number", () => {
      const forms = (op: string) => "${X" + op + 'a} "${X' + op + 'a}" ${10' + op + "}";
      expect(args(operators.map(forms).join(" "))).toEqual(
        operators.flatMap(op => [param("X", op, { Text: "a" }), quoted("X", op, { Text: "a" }), positional(10, op)]),
      );
    });

    test("the parts of a word", () => {
      const subst = { cmd_subst: { script: JSON.parse(parse`echo`), quoted: false } };
      const source = "${X:-''\"q\"$Y$1} ${X:- a\t$(echo)} ${X:-$((1))${Z:+z}} ${X%.*'*'} ${X:-} \"${X:-a  b}\"";
      expect(args(source)).toEqual([
        param("X", ":-", { quoted_empty: {} }, { Text: "q" }, { Var: "Y" }, { VarArgv: 1 }),
        param("X", ":-", { param_space: " " }, { Text: "a" }, { param_space: "\t" }, subst),
        param("X", ":-", { arith: { simple: { Text: "1" } } }, param("Z", ":+", { Text: "z" })),
        param("X", "%", { Text: "." }, { asterisk: {} }, { Text: "*" }),
        param("X", ":-"),
        quoted("X", ":-", { Text: "a  b" }),
      ]);
    });

    // As in sh: the `~` is the home directory when it is the whole word or a `/` follows it.
    test("a tilde at the start of a word", () => {
      expect(args("${X:-~} ${X:-~/a~} ${X:=~} ${X:-${Y:+~/}}")).toEqual([
        param("X", ":-", { tilde: {} }),
        param("X", ":-", { tilde: {} }, { Text: "/a~" }),
        param("X", ":=", { tilde: {} }),
        param("X", ":-", param("Y", ":+", { tilde: {} }, { Text: "/" })),
      ]);
      expect(args('${X:-a~} ${X:-~a} ${X:-~$Y} ${X:-a ~} ${X:-"~"/a} "${X:-~}" "${X:-~/a}"')).toEqual([
        param("X", ":-", { Text: "a~" }),
        param("X", ":-", { Text: "~a" }),
        param("X", ":-", { Text: "~" }, { Var: "Y" }),
        param("X", ":-", { Text: "a" }, { param_space: " " }, { Text: "~" }),
        param("X", ":-", { Text: "~" }, { Text: "/a" }),
        quoted("X", ":-", { Text: "~" }),
        quoted("X", ":-", { Text: "~/a" }),
      ]);
    });

    test("an argument of text and a form, and its hints", () => {
      expect(args('a${X:-b}c$Z "a ${X:-b}" ${X:-a}${10} a${X/b}')).toEqual([
        compound({ Text: "a" }, param("X", ":-", { Text: "b" }), { Text: "c" }, { Var: "Z" }),
        compound({ Text: "a " }, quoted("X", ":-", { Text: "b" })),
        compound(param("X", ":-", { Text: "a" }), positional(10, "value")),
        compound({ Text: "a" }, param("${X/b}", "bad")),
      ]);
      // A `*` and a `{a,b}` in a form are no glob and no brace expansion of the argument.
      const hints = (source: string) =>
        args(source).map((arg: any) => Object.keys(arg.compound).filter(key => arg.compound[key] === true));
      expect(hints("a${X:-*} a${X%*} a${X:-{b,c}} *${X:-a} {a,b}${X:-c}")).toEqual([
        [],
        [],
        [],
        ["glob_hint"],
        ["brace_expansion_hint"],
      ]);
    });

    test("in an assignment, a redirect, a for list, [[ ]] and $(( ))", () => {
      const form = param("X", ":-", { Text: "a" }, { param_space: " " }, { Text: "b" });
      const length = quoted("X", "length");
      const cmd = first("A=${X:-a b} B=b${X:+c} echo > ${X:-a b}").cmd;
      expect(cmd.assigns).toEqual([
        { label: "A", value: { simple: form } },
        { label: "B", value: compound({ Text: "b" }, param("X", ":+", { Text: "c" })) },
      ]);
      expect(cmd.redirect_file).toEqual({ atom: { simple: form } });
      expect(first('A="${#X}"').assign).toEqual([{ label: "A", value: { simple: length } }]);
      expect(first("for i in ${X:-a b} c; do echo; done").for.words[0]).toEqual({ simple: form });
      expect(first('[[ ${X:-a b} == "${#X}" ]]').condexpr.args).toEqual([{ simple: form }, { simple: length }]);
      expect(args("$((${#X} + 1))")).toEqual([{ arith: compound(length, { Text: " + 1" }) }]);
    });

    test("a form that does not end is an error", () => {
      expect(() => parse({ raw: ["A=${X:-a; echo b"] })).toThrow("Unclosed parameter expansion");
      expect(() => parse({ raw: ["echo ${X"] })).toThrow("Unclosed parameter expansion");
      // With its `}`, the `;` is text of the word.
      expect(first("A=${X:-a;b}").assign).toEqual([
        { label: "A", value: { simple: param("X", ":-", { Text: "a;b" }) } },
      ]);
    });

    test("a JavaScript value is not the name of a parameter, and text in a word", () => {
      const withValues = (raw: string[], ...values: unknown[]) =>
        unwrap(JSON.parse(parse({ raw }, ...values)).stmts[0].exprs[0].cmd);
      expect(withValues(["echo ${", "}"], "X")).toEqual([
        compound({ Text: "$" }, { brace_begin: {} }, { Text: "X" }, { brace_end: {} }),
      ]);
      expect(withValues(["echo ${X:-", "} ${X:-", "/a} ${X%", "}"], "~", "~", "*")).toEqual([
        param("X", ":-", { Text: "~" }),
        param("X", ":-", { Text: "~" }, { Text: "/a" }),
        param("X", "%", { Text: "*" }),
      ]);
    });
  });

  describe("if_clause", () => {
    test("basic", () => {
      const expected = {
        "stmts": [
          {
            "exprs": [
              {
                "if": {
                  "cond": [
                    {
                      "exprs": [
                        {
                          "cmd": {
                            "assigns": [],
                            "name_and_args": [{ "simple": { "Text": "echo" } }, { "simple": { "Text": "hi" } }],
                            "redirect": {
                              "stdin": false,
                              "stdout": false,
                              "stderr": false,
                              "append": false,
                              "duplicate_out": false,
                              "__unused": 0,
                            },
                            "redirect_file": null,
                          },
                        },
                      ],
                    },
                  ],
                  "then": [
                    {
                      "exprs": [
                        {
                          "cmd": {
                            "assigns": [],
                            "name_and_args": [{ "simple": { "Text": "echo" } }, { "simple": { "Text": "lmao" } }],
                            "redirect": {
                              "stdin": false,
                              "stdout": false,
                              "stderr": false,
                              "append": false,
                              "duplicate_out": false,
                              "__unused": 0,
                            },
                            "redirect_file": null,
                          },
                        },
                      ],
                    },
                  ],
                  "else_parts": [
                    [
                      {
                        "exprs": [
                          {
                            "cmd": {
                              "assigns": [],
                              "name_and_args": [{ "simple": { "Text": "echo" } }, { "simple": { "Text": "lol" } }],
                              "redirect": {
                                "stdin": false,
                                "stdout": false,
                                "stderr": false,
                                "append": false,
                                "duplicate_out": false,
                                "__unused": 0,
                              },
                              "redirect_file": null,
                            },
                          },
                        ],
                      },
                    ],
                  ],
                },
              },
            ],
          },
        ],
      };

      let result = JSON.parse(parse`if echo hi; then echo lmao; else echo lol; fi`);
      expect(result).toEqual(expected);
      result = JSON.parse(parse`if echo hi
      then echo lmao
      else echo lol
      fi`);
      expect(result).toEqual(expected);
    });

    test("elif", () => {
      const expected = {
        "stmts": [
          {
            "exprs": [
              {
                "if": {
                  "cond": [
                    {
                      "exprs": [
                        {
                          "cmd": {
                            "assigns": [],
                            "name_and_args": [{ "simple": { "Text": "a" } }],
                            "redirect": {
                              "stdin": false,
                              "stdout": false,
                              "stderr": false,
                              "append": false,
                              "duplicate_out": false,
                              "__unused": 0,
                            },
                            "redirect_file": null,
                          },
                        },
                      ],
                    },
                  ],
                  "then": [
                    {
                      "exprs": [
                        {
                          "cmd": {
                            "assigns": [],
                            "name_and_args": [{ "simple": { "Text": "b" } }],
                            "redirect": {
                              "stdin": false,
                              "stdout": false,
                              "stderr": false,
                              "append": false,
                              "duplicate_out": false,
                              "__unused": 0,
                            },
                            "redirect_file": null,
                          },
                        },
                      ],
                    },
                  ],
                  "else_parts": [
                    [
                      {
                        "exprs": [
                          {
                            "cmd": {
                              "assigns": [],
                              "name_and_args": [{ "simple": { "Text": "c" } }],
                              "redirect": {
                                "stdin": false,
                                "stdout": false,
                                "stderr": false,
                                "append": false,
                                "duplicate_out": false,
                                "__unused": 0,
                              },
                              "redirect_file": null,
                            },
                          },
                        ],
                      },
                    ],
                    [
                      {
                        "exprs": [
                          {
                            "cmd": {
                              "assigns": [],
                              "name_and_args": [{ "simple": { "Text": "d" } }],
                              "redirect": {
                                "stdin": false,
                                "stdout": false,
                                "stderr": false,
                                "append": false,
                                "duplicate_out": false,
                                "__unused": 0,
                              },
                              "redirect_file": null,
                            },
                          },
                        ],
                      },
                    ],
                    [
                      {
                        "exprs": [
                          {
                            "cmd": {
                              "assigns": [],
                              "name_and_args": [{ "simple": { "Text": "e" } }],
                              "redirect": {
                                "stdin": false,
                                "stdout": false,
                                "stderr": false,
                                "append": false,
                                "duplicate_out": false,
                                "__unused": 0,
                              },
                              "redirect_file": null,
                            },
                          },
                        ],
                      },
                    ],
                  ],
                },
              },
            ],
          },
        ],
      };

      let result = JSON.parse(parse`if a; then b; elif c; then d; else e; fi`);
      expect(result).toEqual(expected);
    });

    describe("precedence", () => {
      test("in pipeline", () => {
        const expected = {
          "stmts": [
            {
              "exprs": [
                {
                  "pipeline": {
                    "items": [
                      {
                        "if": {
                          "cond": [
                            {
                              "exprs": [
                                {
                                  "cmd": {
                                    "assigns": [],
                                    "name_and_args": [{ "simple": { "Text": "echo" } }, { "simple": { "Text": "hi" } }],
                                    "redirect": {
                                      "stdin": false,
                                      "stdout": false,
                                      "stderr": false,
                                      "append": false,
                                      "duplicate_out": false,
                                      "__unused": 0,
                                    },
                                    "redirect_file": null,
                                  },
                                },
                              ],
                            },
                          ],
                          "then": [
                            {
                              "exprs": [
                                {
                                  "cmd": {
                                    "assigns": [],
                                    "name_and_args": [
                                      { "simple": { "Text": "echo" } },
                                      { "simple": { "Text": "lmao" } },
                                    ],
                                    "redirect": {
                                      "stdin": false,
                                      "stdout": false,
                                      "stderr": false,
                                      "append": false,
                                      "duplicate_out": false,
                                      "__unused": 0,
                                    },
                                    "redirect_file": null,
                                  },
                                },
                              ],
                            },
                          ],
                          "else_parts": [
                            [
                              {
                                "exprs": [
                                  {
                                    "cmd": {
                                      "assigns": [],
                                      "name_and_args": [
                                        { "simple": { "Text": "echo" } },
                                        { "simple": { "Text": "lol" } },
                                      ],
                                      "redirect": {
                                        "stdin": false,
                                        "stdout": false,
                                        "stderr": false,
                                        "append": false,
                                        "duplicate_out": false,
                                        "__unused": 0,
                                      },
                                      "redirect_file": null,
                                    },
                                  },
                                ],
                              },
                            ],
                          ],
                        },
                      },
                      {
                        "cmd": {
                          "assigns": [],
                          "name_and_args": [{ "simple": { "Text": "cat" } }],
                          "redirect": {
                            "stdin": false,
                            "stdout": false,
                            "stderr": false,
                            "append": false,
                            "duplicate_out": false,
                            "__unused": 0,
                          },
                          "redirect_file": null,
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        };

        const result = JSON.parse(parse`if echo hi; then echo lmao; else echo lol; fi | cat`);
        expect(result).toEqual(expected);
      });
    });
  });

  describe("async", () => {
    const echo = (...args: string[]) => ({
      cmd: {
        assigns: [],
        name_and_args: [{ simple: { Text: "echo" } }, ...args.map(arg => ({ simple: { Text: arg } }))],
        redirect: redirect({}),
        redirect_file: null,
      },
    });

    test("& takes the whole && list", () => {
      expect(JSON.parse(parse`echo hi && echo foo &`)).toEqual({
        stmts: [{ exprs: [{ async: { binary: { op: "And", left: echo("hi"), right: echo("foo") } } }] }],
      });
    });

    test("pipeline", () => {
      expect(JSON.parse(parse`echo hi | echo foo &`)).toEqual({
        stmts: [{ exprs: [{ async: { pipeline: { items: [echo("hi"), echo("foo")] } } }] }],
      });
    });

    test("what follows & is the next statement", () => {
      const expected = {
        stmts: [{ exprs: [{ async: echo("a") }] }, { exprs: [{ async: echo("b") }] }, { exprs: [echo("c")] }],
      };
      expect(JSON.parse(parse`echo a & echo b & echo c`)).toEqual(expected);
      expect(
        JSON.parse(parse`
          echo a &
          echo b &
          echo c
        `),
      ).toEqual(expected);
    });

    test("in a subshell and in a command substitution", () => {
      expect(JSON.parse(parse`(echo a &)`)).toEqual({
        stmts: [
          {
            exprs: [
              {
                subshell: {
                  script: { stmts: [{ exprs: [{ async: echo("a") }] }] },
                  redirect: null,
                  redirect_flags: redirect({}),
                },
              },
            ],
          },
        ],
      });
      expect(() => parse`echo $(echo a &)`).not.toThrow();
      expect(() => parse`echo ${{ raw: "`echo a &`" }}`).not.toThrow();
    });

    test("before the word that ends a compound command", () => {
      expect(() => parse`if echo a & then echo b & fi`).not.toThrow();
      expect(() => parse`for i in 1 2; do echo $i & done`).not.toThrow();
      expect(() => parse`while echo a & do echo b & done`).not.toThrow();
    });

    TestBuilder.command`echo foo & && echo hi`
      .error('"&" ends a command, so "&&" cannot follow it')
      .runAsTest("&& cannot follow");

    TestBuilder.command`echo hi && echo foo & || echo hi`
      .error('"&" ends a command, so "||" cannot follow it')
      .runAsTest("|| cannot follow");

    TestBuilder.command`echo foo &; echo hi`
      .error('"&" ends a command, so ";" cannot follow it')
      .runAsTest("; cannot follow");

    TestBuilder.command`echo foo & | cat`
      .error('"&" ends a command, so "|" cannot follow it')
      .runAsTest("| cannot follow");
  });

  describe("for_clause", () => {
    const echo = (...args: object[]) => ({
      cmd: {
        assigns: [],
        name_and_args: [{ simple: { Text: "echo" } }, ...args],
        redirect: redirect({}),
        redirect_file: null,
      },
    });

    test("basic", () => {
      const expected = {
        stmts: [
          {
            exprs: [
              {
                for: {
                  var: "f",
                  words: [
                    { simple: { Text: "a" } },
                    { simple: { Var: "B" } },
                    {
                      compound: {
                        atoms: [{ asterisk: {} }, { Text: ".txt" }],
                        brace_expansion_hint: false,
                        glob_hint: true,
                      },
                    },
                  ],
                  body: [{ exprs: [echo({ simple: { Var: "f" } })] }, { exprs: [echo({ simple: { Text: "next" } })] }],
                },
              },
            ],
          },
        ],
      };

      expect(JSON.parse(parse`for f in a $B *.txt; do echo $f; echo next; done`)).toEqual(expected);
      expect(
        JSON.parse(parse`
          for f in a $B *.txt
          do
            echo $f
            echo next
          done
        `),
      ).toEqual(expected);
    });

    test("no words", () => {
      expect(JSON.parse(parse`for f in; do echo $f; done`)).toEqual({
        stmts: [{ exprs: [{ for: { var: "f", words: [], body: [{ exprs: [echo({ simple: { Var: "f" } })] }] } }] }],
      });
    });

    test("reserved words are plain words in the list and in arguments", () => {
      expect(JSON.parse(parse`for f in for in do done; do echo done; done`)).toEqual({
        stmts: [
          {
            exprs: [
              {
                for: {
                  var: "f",
                  words: ["for", "in", "do", "done"].map(Text => ({ simple: { Text } })),
                  body: [{ exprs: [echo({ simple: { Text: "done" } })] }],
                },
              },
            ],
          },
        ],
      });
    });

    test("in a pipeline and a binary expression", () => {
      const loop = {
        for: { var: "f", words: [{ simple: { Text: "a" } }], body: [{ exprs: [echo({ simple: { Var: "f" } })] }] },
      };
      const cat = {
        cmd: { assigns: [], name_and_args: [{ simple: { Text: "cat" } }], redirect: redirect({}), redirect_file: null },
      };
      expect(JSON.parse(parse`for f in a; do echo $f; done | cat`)).toEqual({
        stmts: [{ exprs: [{ pipeline: { items: [loop, cat] } }] }],
      });
      expect(JSON.parse(parse`for f in a; do echo $f; done && cat`)).toEqual({
        stmts: [{ exprs: [{ binary: { op: "And", left: loop, right: cat } }] }],
      });
    });

    test("nested in an if clause", () => {
      const parsed = JSON.parse(parse`if true; then for f in a; do if true; then echo $f; fi; done; fi`);
      const loop = parsed.stmts[0].exprs[0].if.then[0].exprs[0].for;
      expect(loop.var).toBe("f");
      expect(loop.body[0].exprs[0].if.then).toEqual([{ exprs: [echo({ simple: { Var: "f" } })] }]);
    });
  });

  describe("while_clause", () => {
    const cmd = (...words: string[]) => ({
      cmd: {
        assigns: [],
        name_and_args: words.map(Text => ({ simple: { Text } })),
        redirect: redirect({}),
        redirect_file: null,
      },
    });

    test("while", () => {
      const expected = {
        stmts: [
          {
            exprs: [
              {
                while: {
                  cond: [{ exprs: [cmd("true")] }],
                  body: [{ exprs: [cmd("echo", "hi")] }, { exprs: [cmd("break")] }],
                },
              },
            ],
          },
        ],
      };

      expect(JSON.parse(parse`while true; do echo hi; break; done`)).toEqual(expected);
      expect(
        JSON.parse(parse`
          while true
          do
            echo hi
            break
          done
        `),
      ).toEqual(expected);
    });

    test("until", () => {
      expect(JSON.parse(parse`until false; do echo hi; done`)).toEqual({
        stmts: [{ exprs: [{ until: { cond: [{ exprs: [cmd("false")] }], body: [{ exprs: [cmd("echo", "hi")] }] } }] }],
      });
    });

    test("the condition is a list", () => {
      expect(JSON.parse(parse`while echo a; false; do echo b; done`)).toEqual({
        stmts: [
          {
            exprs: [
              {
                while: {
                  cond: [{ exprs: [cmd("echo", "a")] }, { exprs: [cmd("false")] }],
                  body: [{ exprs: [cmd("echo", "b")] }],
                },
              },
            ],
          },
        ],
      });
    });

    test("reserved words are plain words in arguments", () => {
      expect(JSON.parse(parse`until echo while until do done; do echo done; done`)).toEqual({
        stmts: [
          {
            exprs: [
              {
                until: {
                  cond: [{ exprs: [cmd("echo", "while", "until", "do", "done")] }],
                  body: [{ exprs: [cmd("echo", "done")] }],
                },
              },
            ],
          },
        ],
      });
    });

    test("in a pipeline and a binary expression", () => {
      const loop = { while: { cond: [{ exprs: [cmd("true")] }], body: [{ exprs: [cmd("break")] }] } };
      expect(JSON.parse(parse`while true; do break; done | cat`)).toEqual({
        stmts: [{ exprs: [{ pipeline: { items: [loop, cmd("cat")] } }] }],
      });
      expect(JSON.parse(parse`while true; do break; done && cat`)).toEqual({
        stmts: [{ exprs: [{ binary: { op: "And", left: loop, right: cmd("cat") } }] }],
      });
    });

    test("nested", () => {
      const parsed = JSON.parse(parse`if true; then while true; do until false; do echo hi; done; done; fi`);
      const loop = parsed.stmts[0].exprs[0].if.then[0].exprs[0].while;
      expect(loop.cond).toEqual([{ exprs: [cmd("true")] }]);
      expect(loop.body).toEqual([
        { exprs: [{ until: { cond: [{ exprs: [cmd("false")] }], body: [{ exprs: [cmd("echo", "hi")] }] } }] },
      ]);
    });
  });

  describe("bad syntax", () => {
    test("cmd subst edgecase", () => {
      const expected = {
        stmts: [
          {
            exprs: [
              {
                cmd: {
                  assigns: [],
                  name_and_args: [
                    { simple: { Text: "echo" } },
                    {
                      simple: {
                        cmd_subst: {
                          script: {
                            stmts: [
                              {
                                exprs: [
                                  {
                                    cmd: {
                                      assigns: [
                                        {
                                          label: "FOO",
                                          value: { simple: { Text: "bar" } },
                                        },
                                      ],
                                      name_and_args: [{ simple: { Var: "FOO" } }],
                                      redirect: {
                                        stdin: false,
                                        stdout: false,
                                        stderr: false,
                                        append: false,
                                        duplicate_out: false,
                                        __unused: 0,
                                      },
                                      redirect_file: null,
                                    },
                                  },
                                ],
                              },
                            ],
                          },
                          quoted: false,
                        },
                      },
                    },
                  ],
                  redirect: {
                    stdin: false,
                    stdout: false,
                    stderr: false,
                    append: false,
                    duplicate_out: false,
                    __unused: 0,
                  },
                  redirect_file: null,
                },
              },
            ],
          },
        ],
      };
      const result = JSON.parse(parse`echo $(FOO=bar $FOO)`);
      expect(result).toEqual(expected);
    });

    test("cmd edgecase", () => {
      const expected = {
        "stmts": [
          {
            "exprs": [
              {
                "assign": [
                  { "label": "FOO", "value": { "simple": { "Text": "bar" } } },
                  { "label": "BAR", "value": { "simple": { "Text": "baz" } } },
                ],
              },
            ],
          },
          {
            "exprs": [
              {
                "cmd": {
                  "assigns": [{ "label": "BUN_DEBUG_QUIET_LOGS", "value": { "simple": { "Text": "1" } } }],
                  "name_and_args": [{ "simple": { "Text": "echo" } }],
                  "redirect": {
                    "stdin": false,
                    "stdout": false,
                    "stderr": false,
                    "append": false,
                    "duplicate_out": false,
                    "__unused": 0,
                  },
                  "redirect_file": null,
                },
              },
            ],
          },
        ],
      };
      const result = JSON.parse(parse`FOO=bar BAR=baz; BUN_DEBUG_QUIET_LOGS=1 echo`);
      expect(result).toEqual(expected);
    });
  });
});

describe("parse shell invalid input", () => {
  test("invalid js obj", async () => {
    const file = new Uint8Array(420);
    await TestBuilder.command`${file} | cat`
      .error("expected a command or assignment but got: a JavaScript object")
      .run();
  });

  test("subshell", async () => {
    await TestBuilder.command`echo (echo foo && echo hi)`.error("Unexpected token: `(`").run();

    await TestBuilder.command`echo foo >`.error("Redirection with no file").run();
  });

  test("throws when if clauses are nested too deeply", async () => {
    await using proc = Bun.spawn({
      cmd: [
        bunExe(),
        "-e",
        `
        const depth = 20000;
        const src = "if true; then ".repeat(depth) + "echo x" + "; fi".repeat(depth);
        try {
          Bun.$\`\${{ raw: src }}\`;
          console.log("parsed");
        } catch (e) {
          console.log("error:", e.message);
        }
        `,
      ],
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(stdout).toBe("error: Nesting depth exceeded\n");
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
  });

  test("printing a long chain of && throws a RangeError", async () => {
    await using proc = Bun.spawn({
      cmd: [
        bunExe(),
        "-e",
        `
        const { parse } = require("bun:internal-for-testing").shellInternals;
        try {
          parse\`\${{ raw: Buffer.alloc(${isDebug || isASAN ? 200_000 : 1_000_000} * 5, "a && ").toString() + "a" }}\`;
          console.log("printed");
        } catch (e) {
          console.log(e.name);
        }
        `,
      ],
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect({ stdout, stderr, exitCode }).toEqual({ stdout: "RangeError\n", stderr: "", exitCode: 0 });
  });

  test("for loops", async () => {
    await TestBuilder.command`for`.error(`Expected a variable name after "for" but got: the end of the script`).run();
    await TestBuilder.command`for 1x in a; do echo hi; done`
      .error(`Expected a variable name after "for" but got: 1x`)
      .run();
    await TestBuilder.command`for $x in a; do echo hi; done`
      .error(`"for" takes the name of a variable, not its value: write "for x" instead of "for $x"`)
      .run();
    await TestBuilder.command`for
x in a; do echo hi; done`
      .error('Expected a variable name after "for" but got: `\\n`')
      .run();
    await TestBuilder.command`for x; do echo hi; done`.error('Expected "in" after "for x" but got: `;`').run();
    await TestBuilder.command`for x in a b`
      .error(`Expected ";" or a newline before "do" but got: the end of the script`)
      .run();
    await TestBuilder.command`for x in a b; echo $x; done`.error(`Expected "do" but got: echo`).run();
    await TestBuilder.command`for x in a b do echo $x; done`.error(`Expected "do" but got: done`).run();
    await TestBuilder.command`for x in a b; do echo $x`.error(`Expected "done" but got: the end of the script`).run();
    await TestBuilder.command`for x in a b; do done`.error(`Expected a command between "do" and "done"`).run();
    await TestBuilder.command`for x in a b; do
done`
      .error(`Expected a command between "do" and "done"`)
      .run();
    await TestBuilder.command`for x in a b; do echo $x; done > out.txt`
      .error(`Redirecting a "for" loop is not supported yet. Redirect the commands in its body instead.`)
      .run();
  });

  test("while and until loops", async () => {
    await TestBuilder.command`while`.error(`Expected a command between "while" and "do"`).run();
    await TestBuilder.command`while; do echo hi; done`.error(`Expected a command between "while" and "do"`).run();
    await TestBuilder.command`until do echo hi; done`.error(`Expected a command between "until" and "do"`).run();
    await TestBuilder.command`while true`.error(`Expected "do" but got: the end of the script`).run();
    await TestBuilder.command`while true; echo hi; done`.error(`Expected "do" but got: the end of the script`).run();
    await TestBuilder.command`until false; do echo hi`.error(`Expected "done" but got: the end of the script`).run();
    await TestBuilder.command`while true; do done`.error(`Expected a command between "do" and "done"`).run();
    await TestBuilder.command`while true; do
done`
      .error(`Expected a command between "do" and "done"`)
      .run();
    await TestBuilder.command`until
do echo hi; done`
      .error(`Expected a command between "until" and "do"`)
      .run();
    await TestBuilder.command`while false; do echo hi; done > out.txt`
      .error(`Redirecting a "while" loop is not supported yet. Redirect the commands in its body instead.`)
      .run();
    await TestBuilder.command`until true; do echo hi; done > out.txt`
      .error(`Redirecting an "until" loop is not supported yet. Redirect the commands in its body instead.`)
      .run();
  });

  test("loops nested too deeply", async () => {
    const nested = (depth: number) => ({
      raw:
        "until false; do for i in 1; do ".repeat(depth / 2) + "echo deep; " + "done; break; done; ".repeat(depth / 2),
    });
    await TestBuilder.command`${nested(128)}`.stdout("deep\n").run();
    await TestBuilder.command`${nested(130)}`.error("Loops are nested more than 128 deep").run();
  });
});
