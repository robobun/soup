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

  describe.todo("async", () => {
    TestBuilder.command`echo foo & && echo hi`
      .error('"&" is not allowed on the left-hand side of "&&"')
      .runAsTest("left side of binary not allowed");

    TestBuilder.command`echo hi && echo foo & && echo hi`
      .error('"&" is not allowed on the left-hand side of "&&"')
      .runAsTest("left side of binary not allowed 2");

    test("right side of binary works", () => {
      const expected = {
        "stmts": [
          {
            "exprs": [
              {
                "binary": {
                  "op": "And",
                  "left": {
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
                  "right": {
                    "async": {
                      "cmd": {
                        "assigns": [],
                        "name_and_args": [{ "simple": { "Text": "echo" } }, { "simple": { "Text": "foo" } }],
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
                  },
                },
              },
            ],
          },
        ],
      };

      const result = JSON.parse(parse`echo hi && echo foo &`);
      expect(result).toEqual(expected);
    });

    test("pipeline", () => {
      const expected = {
        "stmts": [
          {
            "exprs": [
              {
                "async": {
                  "pipeline": {
                    "items": [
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
                      {
                        "cmd": {
                          "assigns": [],
                          "name_and_args": [{ "simple": { "Text": "echo" } }, { "simple": { "Text": "foo" } }],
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
              },
            ],
          },
        ],
      };

      const result = JSON.parse(parse`echo hi | echo foo &`);
      expect(result).toEqual(expected);
    });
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
