import { $ } from "bun";
import { shellInternals } from "bun:internal-for-testing";
import { bunEnv, bunExe } from "harness";
import { createTestBuilder, redirect } from "./util";
const { lex } = shellInternals;
const TestBuilder = createTestBuilder(import.meta.path);

const BUN = process.argv0;

$.nothrow();

describe("lex shell", () => {
  test("basic", () => {
    const expected = [{ "Text": "next" }, { "Delimit": {} }, { "Text": "dev" }, { "Delimit": {} }, { "Eof": {} }];
    const result = JSON.parse(lex`next dev`);
    expect(result).toEqual(expected);
  });

  test("var edgecase", () => {
    expect(JSON.parse(lex`$PWD/test.txt`)).toEqual([
      { "Var": "PWD" },
      { "Text": "/test.txt" },
      { "Delimit": {} },
      { "Eof": {} },
    ]);
  });

  test("vars", () => {
    const expected = [
      { "Text": "next" },
      { "Delimit": {} },
      { "Text": "dev" },
      { "Delimit": {} },
      { "Var": "PORT" },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`next dev $PORT`);
    expect(result).toEqual(expected);
  });

  test("quoted_var", () => {
    // A quoted word that is only variables ends in an empty quoted text: it is a word even when they are empty.
    const expected = [
      { "Text": "next" },
      { "Delimit": {} },
      { "Text": "dev" },
      { "Delimit": {} },
      { "Var": "PORT" },
      { "DoubleQuotedText": "" },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`next dev "$PORT"`);
    expect(result).toEqual(expected);
  });

  test("quoted_edge_case", () => {
    const expected = [
      { "Text": "next" },
      { "Delimit": {} },
      { "Text": "dev" },
      { "Delimit": {} },
      { "Text": "foo" },
      { "Var": "PORT" },
      { "DoubleQuotedText": "" },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`next dev foo"$PORT"`);
    expect(result).toEqual(expected);
  });

  test("quote_multi", () => {
    const expected = [
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "foo" },
      { "Var": "NICE" },
      { "DoubleQuotedText": "" },
      { "Text": "good" },
      { "DoubleQuotedText": "NICE" },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`echo foo"$NICE"good"NICE"`);
    expect(result).toEqual(expected);
  });

  test("quoted variables", () => {
    const tokens = (script: string) => JSON.parse(lex`${{ raw: script }}`).slice(0, -1);
    const empty = { "DoubleQuotedText": "" };
    // Only variables between the quotes: the word ends in an empty quoted text.
    expect(tokens(`"$A"`)).toEqual([{ "Var": "A" }, empty]);
    expect(tokens(`"$A$B"`)).toEqual([{ "Var": "A" }, { "Var": "B" }, empty]);
    expect(tokens(`"$1"`)).toEqual([{ "VarArgv": 1 }, empty]);
    expect(tokens(`"$A""$B"`)).toEqual([{ "Var": "A" }, empty, { "Var": "B" }, empty]);
    // Text between the quotes already makes it a word.
    expect(tokens(`"$A "`)).toEqual([{ "Var": "A" }, { "DoubleQuotedText": " " }]);
    expect(tokens(`"a$A"`)).toEqual([{ "DoubleQuotedText": "a" }, { "Var": "A" }]);
    expect(tokens(`"$"`)).toEqual([{ "DoubleQuotedText": "$" }]);
    // Not quoted, or quoted in a way that does not expand.
    expect(tokens(`$A`)).toEqual([{ "Var": "A" }]);
    expect(tokens(`'$A'`)).toEqual([{ "SingleQuotedText": "$A" }]);
    // A quoted substitution is marked as such, and the word around it gets no extra token.
    expect(tokens(`"$(true)"`)).toEqual([
      { "CmdSubstBegin": {} },
      { "CmdSubstQuoted": {} },
      { "Text": "true" },
      { "Delimit": {} },
      { "CmdSubstEnd": {} },
    ]);
    expect(tokens(`"$A$(true)"`)).toEqual([
      { "Var": "A" },
      { "CmdSubstBegin": {} },
      { "CmdSubstQuoted": {} },
      { "Text": "true" },
      { "Delimit": {} },
      { "CmdSubstEnd": {} },
    ]);
    expect(tokens(`"$(echo "$A")"`)).toEqual([
      { "CmdSubstBegin": {} },
      { "CmdSubstQuoted": {} },
      { "Text": "echo" },
      { "Delimit": {} },
      { "Var": "A" },
      empty,
      { "Delimit": {} },
      { "CmdSubstEnd": {} },
    ]);
  });

  test("semicolon", () => {
    const expected = [
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "foo" },
      { "Delimit": {} },
      { "Semicolon": {} },
      { "Text": "bar" },
      { "Delimit": {} },
      { "Text": "baz" },
      { "Delimit": {} },
      { "Semicolon": {} },
      { "Text": "echo" },
      { "Delimit": {} },
      { "DoubleQuotedText": "NICE;" },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`echo foo; bar baz; echo "NICE;"`);
    expect(result).toEqual(expected);
  });

  test("single_quote", () => {
    const expected = [
      { "Text": "next" },
      { "Delimit": {} },
      { "Text": "dev" },
      { "Delimit": {} },
      { "SingleQuotedText": "hello how is it going" },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`next dev 'hello how is it going'`);
    expect(result).toEqual(expected);
  });

  test("env_vars", () => {
    const expected = [
      { "Text": "NAME=zack" },
      { "Delimit": {} },
      { "Text": "FULLNAME=" },
      { "Var": "NAME" },
      { "DoubleQuotedText": " radisic" },
      { "Delimit": {} },
      { "Text": "LOL=" },
      { "Delimit": {} },
      { "Semicolon": {} },
      { "Text": "echo" },
      { "Delimit": {} },
      { "Var": "FULLNAME" },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`NAME=zack FULLNAME="$NAME radisic" LOL= ; echo $FULLNAME`);
    expect(result).toEqual(expected);
  });

  test("env_vars2", () => {
    const expected = [
      {
        Text: "NAME=zack",
      },
      {
        Delimit: {},
      },
      {
        Text: "foo=",
      },
      {
        Var: "bar",
      },
      { Delimit: {} },
      {
        Text: "echo",
      },
      {
        Delimit: {},
      },
      {
        Var: "NAME",
      },
      {
        Eof: {},
      },
    ];
    const result = JSON.parse(lex`NAME=zack foo=$bar echo $NAME`);
    expect(result).toEqual(expected);
  });

  test("env_vars exported", () => {
    const expected = [
      {
        Text: "export",
      },
      {
        Delimit: {},
      },
      {
        Text: "NAME=zack",
      },
      {
        Delimit: {},
      },
      {
        Text: "FOO=bar",
      },
      {
        Delimit: {},
      },
      {
        Text: "export",
      },
      {
        Delimit: {},
      },
      {
        Text: "NICE=lmao",
      },
      {
        Delimit: {},
      },
      {
        Eof: {},
      },
    ];
    const result = JSON.parse(lex`export NAME=zack FOO=bar export NICE=lmao`);
    // console.log(result);
    expect(result).toEqual(expected);
  });

  test("brace_expansion", () => {
    const expected = [
      { "Text": "echo" },
      { "Delimit": {} },
      { "BraceBegin": {} },
      { "Text": "ts" },
      { "Comma": {} },
      { "Text": "tsx" },
      { "Comma": {} },
      { "Text": "js" },
      { "Comma": {} },
      { "Text": "jsx" },
      { "BraceEnd": {} },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`echo {ts,tsx,js,jsx}`);
    expect(result).toEqual(expected);
  });

  test("op_and", () => {
    const expected = [
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "foo" },
      { "Delimit": {} },
      { "DoubleAmpersand": {} },
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "bar" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`echo foo && echo bar`);
    expect(result).toEqual(expected);
  });

  test("op_or", () => {
    const expected = [
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "foo" },
      { "Delimit": {} },
      { "DoublePipe": {} },
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "bar" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`echo foo || echo bar`);
    expect(result).toEqual(expected);
  });

  test("op_pipe", () => {
    const expected = [
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "foo" },
      { "Delimit": {} },
      { "Pipe": {} },
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "bar" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`echo foo | echo bar`);
    expect(result).toEqual(expected);
  });

  test("op_bg", () => {
    const expected = [
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "foo" },
      { "Delimit": {} },
      { "Ampersand": {} },
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "bar" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    const result = JSON.parse(lex`echo foo & echo bar`);
    expect(result).toEqual(expected);
  });

  test("op_redirect", () => {
    let expected = [
      { "Text": "echo" },
      { "Delimit": {} },
      { "Text": "foo" },
      { "Delimit": {} },
      {
        "Redirect": redirect({ stdout: true }),
      },
      { "Text": "cat" },
      { "Delimit": {} },
      { "Text": "secrets.txt" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    let result = JSON.parse(lex`echo foo > cat secrets.txt`);
    expect(result).toEqual(expected);

    expected = [
      { "Text": "cmd1" },
      { "Delimit": {} },
      {
        "Redirect": {
          "stdin": true,
          "stdout": false,
          "stderr": false,
          "append": false,
          duplicate_out: false,
          "__unused": 0,
        },
      },
      { "Text": "file.txt" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    result = lex`cmd1 0> file.txt`;
    expect(JSON.parse(result)).toEqual(expected);

    expected = [
      { "Text": "cmd1" },
      { "Delimit": {} },
      {
        "Redirect": {
          "stdin": false,
          "stdout": true,
          "stderr": false,
          "append": false,
          duplicate_out: false,
          "__unused": 0,
        },
      },
      { "Text": "file.txt" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    result = lex`cmd1 1> file.txt`;
    expect(JSON.parse(result)).toEqual(expected);

    expected = [
      { "Text": "cmd1" },
      { "Delimit": {} },
      {
        "Redirect": {
          "stdin": false,
          "stdout": false,
          "stderr": true,
          "append": false,
          duplicate_out: false,
          "__unused": 0,
        },
      },
      { "Text": "file.txt" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    result = lex`cmd1 2> file.txt`;
    expect(JSON.parse(result)).toEqual(expected);

    expected = [
      { "Text": "cmd1" },
      { "Delimit": {} },
      {
        "Redirect": {
          "stdin": false,
          "stdout": true,
          "stderr": true,
          "append": false,
          duplicate_out: false,
          "__unused": 0,
        },
      },
      { "Text": "file.txt" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    result = lex`cmd1 &> file.txt`;
    expect(JSON.parse(result)).toEqual(expected);

    expected = [
      { "Text": "cmd1" },
      { "Delimit": {} },
      {
        "Redirect": {
          "stdin": false,
          "stdout": true,
          "stderr": false,
          "append": true,
          duplicate_out: false,
          "__unused": 0,
        },
      },
      { "Text": "file.txt" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    result = lex`cmd1 1>> file.txt`;
    expect(JSON.parse(result)).toEqual(expected);

    expected = [
      { "Text": "cmd1" },
      { "Delimit": {} },
      {
        "Redirect": {
          "stdin": false,
          "stdout": false,
          "stderr": true,
          "append": true,
          duplicate_out: false,
          "__unused": 0,
        },
      },
      { "Text": "file.txt" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    result = lex`cmd1 2>> file.txt`;
    expect(JSON.parse(result)).toEqual(expected);

    expected = [
      { "Text": "cmd1" },
      { "Delimit": {} },
      {
        "Redirect": {
          "stdin": false,
          "stdout": true,
          "stderr": true,
          "append": true,
          duplicate_out: false,
          "__unused": 0,
        },
      },
      { "Text": "file.txt" },
      { "Delimit": {} },
      { "Eof": {} },
    ];
    result = lex`cmd1 &>> file.txt`;
    expect(JSON.parse(result)).toEqual(expected);
  });

  test("obj_ref", () => {
    const expected = [
      {
        Text: "echo",
      },
      {
        Delimit: {},
      },
      {
        Text: "foo",
      },
      {
        Delimit: {},
      },
      {
        Redirect: redirect({ stdout: true }),
      },
      {
        JSObjRef: 0,
      },
      {
        DoubleAmpersand: {},
      },
      {
        Text: "echo",
      },
      {
        Delimit: {},
      },
      {
        Text: "lmao",
      },
      {
        Delimit: {},
      },
      {
        Redirect: redirect({ stdout: true }),
      },
      {
        JSObjRef: 1,
      },
      {
        Eof: {},
      },
    ];
    const buffer = new Uint8Array(1 << 20);
    const buffer2 = new Uint8Array(1 << 20);
    const result = JSON.parse(lex`echo foo > ${buffer} && echo lmao > ${buffer2}`);
    expect(result).toEqual(expected);
  });

  test("arithmetic", () => {
    expect(JSON.parse(lex`echo $((1 + $x * $(echo 2))) "a$((3))" i=$((i+1))`)).toEqual([
      { Text: "echo" },
      { Delimit: {} },
      { ArithBegin: {} },
      { DoubleQuotedText: "1 + " },
      { Var: "x" },
      { DoubleQuotedText: " * " },
      { CmdSubstBegin: {} },
      { CmdSubstQuoted: {} },
      { Text: "echo" },
      { Delimit: {} },
      { Text: "2" },
      { Delimit: {} },
      { CmdSubstEnd: {} },
      { ArithEnd: {} },
      { Delimit: {} },
      { DoubleQuotedText: "a" },
      { ArithBegin: {} },
      { DoubleQuotedText: "3" },
      { ArithEnd: {} },
      { Delimit: {} },
      { Text: "i=" },
      { ArithBegin: {} },
      { DoubleQuotedText: "i+1" },
      { ArithEnd: {} },
      { Eof: {} },
    ]);
  });

  test("$(( that no )) closes is a command substitution", () => {
    expect(JSON.parse(lex`echo $((echo hi); echo there)`)).toEqual([
      { Text: "echo" },
      { Delimit: {} },
      { CmdSubstBegin: {} },
      { OpenParen: {} },
      { Text: "echo" },
      { Delimit: {} },
      { Text: "hi" },
      { Delimit: {} },
      { CloseParen: {} },
      { Semicolon: {} },
      { Text: "echo" },
      { Delimit: {} },
      { Text: "there" },
      { Delimit: {} },
      { CmdSubstEnd: {} },
      { Eof: {} },
    ]);
    expect(() => lex`echo $((1 + 2)`).toThrow("Unclosed command substitution");
  });

  test("cmd_sub_dollar", () => {
    const expected = [
      {
        Text: "echo",
      },
      {
        Delimit: {},
      },
      {
        Text: "foo",
      },
      {
        Delimit: {},
      },
      {
        CmdSubstBegin: {},
      },
      {
        Text: "ls",
      },
      {
        Delimit: {},
      },
      {
        CmdSubstEnd: {},
      },
      {
        Eof: {},
      },
    ];

    const result = lex`echo foo $(ls)`;

    expect(JSON.parse(result)).toEqual(expected);
  });

  test("cmd_sub_dollar_nested", () => {
    const expected = [
      {
        Text: "echo",
      },
      {
        Delimit: {},
      },
      {
        Text: "foo",
      },
      {
        Delimit: {},
      },
      {
        CmdSubstBegin: {},
      },
      {
        Text: "ls",
      },
      {
        Delimit: {},
      },
      {
        CmdSubstBegin: {},
      },
      {
        Text: "ls",
      },
      {
        Delimit: {},
      },
      {
        CmdSubstEnd: {},
      },
      {
        Delimit: {},
      },
      {
        CmdSubstBegin: {},
      },
      {
        Text: "ls",
      },
      {
        Delimit: {},
      },
      {
        CmdSubstEnd: {},
      },
      {
        Delimit: {},
      },
      {
        CmdSubstEnd: {},
      },
      {
        Eof: {},
      },
    ];

    const result = lex`echo foo $(ls $(ls) $(ls))`;
    // console.log(JSON.parse(result));
    expect(JSON.parse(result)).toEqual(expected);
  });

  test("cmd_sub_edgecase", () => {
    const expected = [
      {
        Text: "echo",
      },
      {
        Delimit: {},
      },
      {
        CmdSubstBegin: {},
      },
      {
        Text: "FOO=bar",
      },
      {
        Delimit: {},
      },
      {
        Var: "FOO",
      },
      {
        Delimit: {},
      },
      {
        CmdSubstEnd: {},
      },
      {
        Eof: {},
      },
    ];

    const result = lex`echo $(FOO=bar $FOO)`;

    expect(JSON.parse(result)).toEqual(expected);
  });

  test("cmd_sub_combined_word", () => {
    const expected = [
      {
        Text: "echo",
      },
      {
        Delimit: {},
      },
      {
        CmdSubstBegin: {},
      },
      {
        Text: "FOO=bar",
      },
      {
        Delimit: {},
      },
      {
        Var: "FOO",
      },
      { Delimit: {} },
      {
        CmdSubstEnd: {},
      },
      { Text: "NICE" },
      { Delimit: {} },
      {
        Eof: {},
      },
    ];

    const result = lex`echo $(FOO=bar $FOO)NICE`;

    expect(JSON.parse(result)).toEqual(expected);
  });

  test("cmd_sub_backtick", () => {
    const expected = [
      {
        Text: "echo",
      },
      {
        Delimit: {},
      },
      {
        Text: "foo",
      },
      {
        Delimit: {},
      },
      {
        Text: "`ls`",
      },
      {
        Delimit: {},
      },
      {
        Eof: {},
      },
    ];

    const result = lex`echo foo \`ls\``;

    expect(JSON.parse(result)).toEqual(expected);
  });

  // Where the lexer puts `Delimit` when a word's last part is not plain text
  // (a variable, a closing quote, a brace group), or when the word is split
  // into several tokens. Whitespace and operators delimit such a word; `;`
  // and the end of input do not; the token that splits a word never does.
  test.each([
    [
      "space after a variable",
      "echo $FOO bar",
      [
        { Text: "echo" },
        { Delimit: {} },
        { Var: "FOO" },
        { Delimit: {} },
        { Text: "bar" },
        { Delimit: {} },
        { Eof: {} },
      ],
    ],
    [
      "newline after a variable",
      "echo $FOO\nls",
      [
        { Text: "echo" },
        { Delimit: {} },
        { Var: "FOO" },
        { Delimit: {} },
        { Newline: {} },
        { Text: "ls" },
        { Delimit: {} },
        { Eof: {} },
      ],
    ],
    [
      "escaped newline after a variable",
      "echo $FOO\\\nls",
      [
        { Text: "echo" },
        { Delimit: {} },
        { Var: "FOO" },
        { Delimit: {} },
        { Text: "ls" },
        { Delimit: {} },
        { Eof: {} },
      ],
    ],
    [
      "operator after a variable",
      "$FOO|b",
      [{ Var: "FOO" }, { Delimit: {} }, { Pipe: {} }, { Text: "b" }, { Delimit: {} }, { Eof: {} }],
    ],
    [
      "operator after a space adds no second delimiter",
      "$FOO | b",
      [{ Var: "FOO" }, { Delimit: {} }, { Pipe: {} }, { Text: "b" }, { Delimit: {} }, { Eof: {} }],
    ],
    [
      "space after a closing quote",
      '"a" b',
      [{ DoubleQuotedText: "a" }, { Delimit: {} }, { Text: "b" }, { Delimit: {} }, { Eof: {} }],
    ],
    [
      "space after a brace group",
      "{a,b} c",
      [
        { BraceBegin: {} },
        { Text: "a" },
        { Comma: {} },
        { Text: "b" },
        { BraceEnd: {} },
        { Delimit: {} },
        { Text: "c" },
        { Delimit: {} },
        { Eof: {} },
      ],
    ],
    [
      "semicolon after a variable",
      "$FOO;b",
      [{ Var: "FOO" }, { Semicolon: {} }, { Text: "b" }, { Delimit: {} }, { Eof: {} }],
    ],
    [
      "semicolon after a closing quote",
      '"a";b',
      [{ DoubleQuotedText: "a" }, { Semicolon: {} }, { Text: "b" }, { Delimit: {} }, { Eof: {} }],
    ],
    [
      "semicolon after a brace group",
      "{a,b};c",
      [
        { BraceBegin: {} },
        { Text: "a" },
        { Comma: {} },
        { Text: "b" },
        { BraceEnd: {} },
        { Semicolon: {} },
        { Text: "c" },
        { Delimit: {} },
        { Eof: {} },
      ],
    ],
    ["end of input after a variable", "$FOO", [{ Var: "FOO" }, { Eof: {} }]],
    [
      "variable inside a word",
      "foo$BAR baz",
      [{ Text: "foo" }, { Var: "BAR" }, { Delimit: {} }, { Text: "baz" }, { Delimit: {} }, { Eof: {} }],
    ],
    [
      "glob inside a word",
      "a*b c",
      [{ Text: "a" }, { Asterisk: {} }, { Text: "b" }, { Delimit: {} }, { Text: "c" }, { Delimit: {} }, { Eof: {} }],
    ],
  ])("delimit: %s", (_name, source, expected) => {
    expect(JSON.parse(lex({ raw: [source] }))).toEqual(expected);
  });

  // `${` in a JS template literal starts an interpolation, so the sources
  // here go to the lexer as a raw array.
  describe("${...}", () => {
    // The tokens before the `Eof`.
    const list = (lexed: string) => JSON.parse(lexed).slice(0, -1);
    const tokens = (source: string) => list(lex({ raw: [source] }));
    // The message of the error that the lexer throws.
    const message = (source: string) => {
      try {
        tokens(source);
      } catch (error) {
        return (error as Error).message;
      }
    };
    type Rows = [source: string, expected: object[]][];
    // Every row in one assertion, so that a failure shows each source whose tokens differ.
    const expectTokens = (rows: Rows) => expect(rows.map(([source]) => [source, tokens(source)])).toEqual(rows);
    const param = (op: string, name: string, ...word: object[]) => [
      { ParamBegin: op },
      { Var: name },
      ...word,
      { ParamEnd: {} },
    ];
    const quoted = (op: string, name: string, ...word: object[]) => [
      { ParamBeginQuoted: op },
      { Var: name },
      ...word,
      { ParamEnd: {} },
    ];
    const subst = (...inside: object[]) => [{ CmdSubstBegin: {} }, ...inside, { CmdSubstEnd: {} }];
    const arith = (...inside: object[]) => [{ ArithBegin: {} }, ...inside, { ArithEnd: {} }];
    // A word that is text, with the delimiter behind it.
    const a = [{ Text: "a" }, { Delimit: {} }];
    const b = [{ Text: "b" }, { Delimit: {} }];
    const operators = [":-", "-", ":+", "+", ":=", "=", ":?", "?"];
    const trims = ["#", "##", "%", "%%"];
    const repeat = (text: string, count: number) => Buffer.alloc(text.length * count, text).toString();

    test("${NAME} and ${1} give the tokens of $NAME and $1", () => {
      const rows = [
        ["echo ${PORT}", "echo $PORT"],
        ["echo ${0} ${1} ${9}", "echo $0 $1 $9"],
        ['echo "${X}" "${1}"', 'echo "$X" "$1"'],
        ['echo "a ${X} b"', 'echo "a $X b"'],
        ["${A}${B}", "$A$B"],
        ["${X}{a,b}", "$X{a,b}"],
        ["{${X},b}", "{$X,b}"],
        ["${FOO} bar", "$FOO bar"],
        ["echo ${FOO}\nls", "echo $FOO\nls"],
        ["${FOO};b", "$FOO;b"],
        ["${FOO}|b", "$FOO|b"],
        ["${X}#c", "$X#c"],
        ["$${X}", "$$X"],
        ["é${X}", "é$X"],
        ["${X}é", "$Xé"],
        ["echo $(echo ${X})", "echo $(echo $X)"],
        ["é $(echo ${X})", "é $(echo $X)"],
        ["echo `echo ${X}`", "echo `echo $X`"],
        ["(echo ${X})", "(echo $X)"],
        ["[[ ${X} == ${1} ]]", "[[ $X == $1 ]]"],
        ["echo $(( ${X} + ${1} ))", "echo $(( $X + $1 ))"],
        ["A=${X} echo > ${Y}", "A=$X echo > $Y"],
        ["${X:-${Y}${1}}", "${X:-$Y$1}"],
        ['"${X:-${Y}}"', '"${X:-$Y}"'],
      ];
      expect(rows.map(([braced]) => [braced, tokens(braced)])).toEqual(
        rows.map(([braced, bare]) => [braced, tokens(bare)]),
      );
    });

    test("the braces end the name", () => {
      expectTokens([
        ["echo ${FOO}bar", [{ Text: "echo" }, { Delimit: {} }, { Var: "FOO" }, { Text: "bar" }, { Delimit: {} }]],
        ["a${X}b", [{ Text: "a" }, { Var: "X" }, ...b]],
        ["é${X}b", [{ Text: "é" }, { Var: "X" }, ...b]],
        ["${X}_1", [{ Var: "X" }, { Text: "_1" }, { Delimit: {} }]],
        ["${1}0", [{ VarArgv: 1 }, { Text: "0" }, { Delimit: {} }]],
        ["${_X_1}", [{ Var: "_X_1" }]],
      ]);
    });

    test("${10} and ${#NAME}", () => {
      expectTokens([
        ["${10}", param("value", "10")],
        ["${123}0", [...param("value", "123"), { Text: "0" }, { Delimit: {} }]],
        ['"${10}"', quoted("value", "10")],
        ["${#X}", param("length", "X")],
        ["${#1}", param("length", "1")],
        ["${#10}", param("length", "10")],
        ['"${#X}"', quoted("length", "X")],
        ['"a${#X}b"', [{ DoubleQuotedText: "a" }, ...quoted("length", "X"), { DoubleQuotedText: "b" }]],
      ]);
    });

    test("each operator, behind a name and behind a number", () => {
      expectTokens(
        [...operators, ...trims].flatMap((op): Rows => [
          ["${X" + op + "w}", param(op, "X", { Text: "w" })],
          ["${X" + op + "}", param(op, "X")],
          // The double quotes around a form do not quote a pattern.
          ['"${X' + op + 'w}"', quoted(op, "X", trims.includes(op) ? { Text: "w" } : { DoubleQuotedText: "w" })],
          ["${1" + op + "w}", param(op, "1", { Text: "w" })],
          ["${10" + op + "w}", param(op, "10", { Text: "w" })],
        ]),
      );
      // What is behind the operator is the word, also when it starts like an operator.
      expectTokens([
        ["${X###a}", param("##", "X", { Text: "#a" })],
        ["${X%%%a}", param("%%", "X", { Text: "%a" })],
        ["${X#%a}", param("#", "X", { Text: "%a" })],
        ["${X-b-c}", param("-", "X", { Text: "b-c" })],
        ["${X:-:-}", param(":-", "X", { Text: ":-" })],
      ]);
    });

    test("the word", () => {
      const word = (source: string, ...word: object[]): Rows[number] => [source, param(":-", "X", ...word)];
      const nested = param(":+", "Y", { Text: "b" }, { ParamSpace: " " }, { Var: "Z" });
      expectTokens([
        word("${X:-  a\tb}", { ParamSpace: "  " }, { Text: "a" }, { ParamSpace: "\t" }, { Text: "b" }),
        word("${X:-a \n}", { Text: "a" }, { ParamSpace: " \n" }),
        word("${X:-'a b' \"c d\"}", { SingleQuotedText: "a b" }, { ParamSpace: " " }, { DoubleQuotedText: "c d" }),
        word("${X:-''\"\"}", { SingleQuotedText: "" }, { DoubleQuotedText: "" }),
        // As outside of a form: double quotes with nothing but variables in them end in an empty quoted text.
        word('${X:-"$Y"}', { Var: "Y" }, { DoubleQuotedText: "" }),
        word(
          '${X:-"$Y$1" "a$Y"}',
          { Var: "Y" },
          { VarArgv: 1 },
          { DoubleQuotedText: "" },
          { ParamSpace: " " },
          { DoubleQuotedText: "a" },
          { Var: "Y" },
        ),
        word("${X:-a\\ b\\$c\\'d}", { Text: "a b$c'd" }),
        word("${X:-a\\\nb}", { Text: "ab" }),
        word("${X:-'$Y'\\$Y}", { SingleQuotedText: "$Y" }, { Text: "$Y" }),
        word("${X:-$Y$1 z}", { Var: "Y" }, { VarArgv: 1 }, { ParamSpace: " " }, { Text: "z" }),
        word("${X:-$ a$}", { Text: "$" }, { ParamSpace: " " }, { Text: "a" }, { Text: "$" }),
        // No glob, no brace expansion, no operator and no comment in a word.
        word("${X:-*.js **}", { Text: "*.js" }, { ParamSpace: " " }, { Text: "**" }),
        word("${X:-a;b|c&d<e>f(g)#h{i,j[[k]]}", { Text: "a;b|c&d<e>f(g)#h{i,j[[k]]" }),
        word("${X:-a #b}", { Text: "a" }, { ParamSpace: " " }, { Text: "#b" }),
        // The parser finds the `~` that is the home directory.
        word("${X:-~/a}", { Text: "~/a" }),
        word("${X:-$(a) b}", ...subst(...a), { ParamSpace: " " }, { Text: "b" }),
        word('${X:-"$(a)"}', ...subst({ CmdSubstQuoted: {} }, ...a)),
        word("${X:-`a`}", ...subst(...a)),
        word("${X:-a$((1 + $Y))b}", { Text: "a" }, ...arith({ DoubleQuotedText: "1 + " }, { Var: "Y" }), { Text: "b" }),
        word("${X:-a${Y:+b ${Z}}c}", { Text: "a" }, ...nested, { Text: "c" }),
        word("${X:-${Y%z*}}", ...param("%", "Y", { Text: "z" }, { Asterisk: {} })),
        word("${X:-${#Z}${10}}", ...param("length", "Z"), ...param("value", "10")),
        word('${X:-"${Y:-a b}"}', ...quoted(":-", "Y", { DoubleQuotedText: "a b" })),
        word("${X:-\\${Y}", { Text: "${Y" }),
      ]);
    });

    // The lexer has one reader of a `$` for a word and one for everywhere else.
    test("a $ in the word gives the tokens that it gives outside of a form", () => {
      const rows = [
        ...["$", "$?", "$$", "$#", "$@", "$!", "$-", "$=", "$NAME", "$_a1", "$1", "$10", "$9x"],
        ...["${Y}", "${1}", "${Y:-z}", "${Y/a}", "$(a)", "$((1 + $b))", "$((a); b)"],
      ];
      expect(rows.map(dollar => [dollar, tokens("${X:-" + dollar + "}")])).toEqual(
        rows.map(dollar => {
          const outside = tokens(dollar);
          if ("Delimit" in outside.at(-1)) outside.pop();
          return [dollar, param(":-", "X", ...outside)];
        }),
      );
    });

    test("the word of a form in double quotes", () => {
      const word = (source: string, ...word: object[]): Rows[number] => [source, quoted(":-", "X", ...word)];
      const x = quoted(":-", "X", { DoubleQuotedText: "a" });
      expectTokens([
        word('"${X:-a  b\tc}"', { DoubleQuotedText: "a  b\tc" }),
        // A `'` is text. A pair of `"` and a backslash keep a `}` in the word.
        word('"${X:-\'a}"', { DoubleQuotedText: "'a" }),
        word('"${X:-a"b}c"d}"', { DoubleQuotedText: "ab}cd" }),
        word('"${X:-a\\}b}"', { DoubleQuotedText: "a}b" }),
        word('"${X:-*{a,b~}"', { DoubleQuotedText: "*{a,b~" }),
        word('"${X:-$Y$1}"', { Var: "Y" }, { VarArgv: 1 }),
        word('"${X:-$(a)}"', ...subst({ CmdSubstQuoted: {} }, ...a)),
        word('"${X:-${Y:-a b}}"', ...quoted(":-", "Y", { DoubleQuotedText: "a b" })),
        // Beside other text in the quotes.
        ['"b ${X:-a} c"', [{ DoubleQuotedText: "b " }, ...x, { DoubleQuotedText: " c" }]],
        ['"$Z${X:-a}"', [{ Var: "Z" }, ...x]],
        ["\"${X:-'}'}\"", [...quoted(":-", "X", { DoubleQuotedText: "'" }), { DoubleQuotedText: "'}" }]],
      ]);
    });

    test("an unquoted * is an Asterisk in a pattern and text in any other word", () => {
      const star = { Asterisk: {} };
      expectTokens(
        trims.flatMap((op): Rows => [
          ["${X" + op + "*.js}", param(op, "X", star, { Text: ".js" })],
          ['"${X' + op + '.*}"', quoted(op, "X", { Text: "." }, star)],
        ]),
      );
      expectTokens([
        ["${X%a*b**}", param("%", "X", { Text: "a" }, star, { Text: "b" }, star, star)],
        // A quoted or escaped `*` is text, and so are a `?` and a `[`.
        ["${X%'*'\"*\"\\*}", param("%", "X", { SingleQuotedText: "*" }, { DoubleQuotedText: "*" }, { Text: "*" })],
        ['"${X%"*"}"', quoted("%", "X", { DoubleQuotedText: "*" })],
        ["${X#?[a-z]}", param("#", "X", { Text: "?[a-z]" })],
        ["${X%$Y$(a)}", param("%", "X", { Var: "Y" }, ...subst(...a))],
        // The double quotes around a form do not quote its pattern: a `'`, a backslash and a `~` are in it what
        // they are in a pattern with no quotes around its form.
        ["\"${X%'*'}\"", quoted("%", "X", { SingleQuotedText: "*" })],
        ['"${X%\\.t\\*}"', quoted("%", "X", { Text: ".t*" })],
        ['"${X#~/a b}"', quoted("#", "X", { Text: "~/a" }, { ParamSpace: " " }, { Text: "b" })],
        ['"a${X%b}c"', [{ DoubleQuotedText: "a" }, ...quoted("%", "X", { Text: "b" }), { DoubleQuotedText: "c" }]],
        // They do quote the word of the other operators.
        ['"${X:-\\.t\\*}"', quoted(":-", "X", { DoubleQuotedText: "\\.t\\*" })],
      ]);
      expectTokens(
        operators.flatMap((op): Rows => [
          ["${X" + op + "*}", param(op, "X", { Text: "*" })],
          ['"${X' + op + '*}"', quoted(op, "X", { DoubleQuotedText: "*" })],
        ]),
      );
    });

    test("the first } that is not quoted ends the form", () => {
      expectTokens([
        ["${U:-a}b}", [...param(":-", "U", { Text: "a" }), { Text: "b" }, { BraceEnd: {} }]],
        ["${U:-{a,b}}", [...param(":-", "U", { Text: "{a,b" }), { BraceEnd: {} }]],
        ["${U:-'}'\"}\"\\}}", param(":-", "U", { SingleQuotedText: "}" }, { DoubleQuotedText: "}" }, { Text: "}" })],
        ['"${U:-"}"\\}}"', quoted(":-", "U", { DoubleQuotedText: "}}" })],
        ['"${U:-a}b}"', [...quoted(":-", "U", { DoubleQuotedText: "a" }), { DoubleQuotedText: "b}" }]],
      ]);
    });

    test("a form beside other tokens", () => {
      const x = param(":-", "X", { Text: "a" });
      const to = { Redirect: redirect({ stdout: true }) };
      expectTokens([
        ["${X:-a}", x],
        // A blank or an operator behind the form gives a `Delimit`. Text and a `;` give none, as behind `$X`.
        ["${X:-a} ", [...x, { Delimit: {} }]],
        ["${X:-a} b", [...x, { Delimit: {} }, ...b]],
        ["${X:-a}\nb", [...x, { Delimit: {} }, { Newline: {} }, ...b]],
        ["${X:-a}|b", [...x, { Delimit: {} }, { Pipe: {} }, ...b]],
        ["${X:-a}&&b", [...x, { Delimit: {} }, { DoubleAmpersand: {} }, ...b]],
        ["${X:-a}>b", [...x, { Delimit: {} }, to, ...b]],
        ["${X:-a};b", [...x, { Semicolon: {} }, ...b]],
        ["${X:-a}b", [...x, ...b]],
        ["b${X:-a}b", [{ Text: "b" }, ...x, ...b]],
        ['${X:-a}"b"', [...x, { DoubleQuotedText: "b" }]],
        ["${X:-a}$Y*", [...x, { Var: "Y" }, { Asterisk: {} }]],
        ["${X:-a}${X:-a}", [...x, ...x]],
        ["${10} ${#X} b", [...param("value", "10"), { Delimit: {} }, ...param("length", "X"), { Delimit: {} }, ...b]],
        ["b>${X:-a}", [...b, to, ...x]],
        ["A=${X:-a} b", [{ Text: "A=" }, ...x, { Delimit: {} }, ...b]],
        ["(${X:-a})", [{ OpenParen: {} }, ...x, { CloseParen: {} }]],
        ["{${X:-a},b}", [{ BraceBegin: {} }, ...x, { Comma: {} }, { Text: "b" }, { BraceEnd: {} }]],
        ["[[ ${X:-a} ]]", [{ DoubleBracketOpen: {} }, ...x, { Delimit: {} }, { DoubleBracketClose: {} }]],
        ["$(b ${X:-a})", subst(...b, ...x, { Delimit: {} })],
        ["`b ${X:-a}`", subst(...b, ...x, { Delimit: {} })],
        // The `$(...)` is in double quotes, and the form in it is not.
        ['"$(b ${X:-a})"', subst({ CmdSubstQuoted: {} }, ...b, ...x, { Delimit: {} })],
        // An expression is read like the inside of double quotes, and so is a form in it.
        ["$((1 + ${X:-a}))", arith({ DoubleQuotedText: "1 + " }, ...quoted(":-", "X", { DoubleQuotedText: "a" }))],
      ]);
    });

    test("an escaped or quoted $ or { starts no form", () => {
      const x = param(":-", "X", { Text: "d" });
      expectTokens([
        ["\\${X:-d}${X:-d}", [{ Text: "$" }, { BraceBegin: {} }, { Text: "X:-d" }, { BraceEnd: {} }, ...x]],
        ["$\\{X:-d}${X:-d}", [{ Text: "$" }, { Text: "{X:-d" }, { BraceEnd: {} }, ...x]],
        ["'${X:-d}'${X:-d}", [{ SingleQuotedText: "${X:-d}" }, ...x]],
        ['"\\${X:-d}"${X:-d}', [{ DoubleQuotedText: "${X:-d}" }, ...x]],
        ['"$"{X}${X:-d}', [{ DoubleQuotedText: "$" }, { BraceBegin: {} }, { Text: "X" }, { BraceEnd: {} }, ...x]],
        ["\\${X}${X}", [{ Text: "$" }, { BraceBegin: {} }, { Text: "X" }, { BraceEnd: {} }, { Var: "X" }]],
        // Nor does one in a comment.
        ["${X:-d} # ${X", [...x, { Delimit: {} }]],
      ]);
    });

    test("a form that Bun Shell does not have is a bad substitution", () => {
      const bad = (text: string) => param("bad", text);
      const forms = [
        ...["${}", "${X/a/b}", "${X:1:2}", "${X^^}", "${X,,}", "${!X}", "${#}", "${?}", "${@}", "${X[0]}", "${X@Q}"],
        ...["${1x}", "${X:}", "${#X:-y}", "${ X }", "${:-a}", "${X: -1}", "${a.b}"],
        // A `:` is in front of `-`, `+`, `=` and `?` only.
        ...trims.map(op => "${X:" + op + "a}"),
      ];
      expectTokens(forms.map(text => [text, bad(text)]));
      // Its `}` is the `}` that would end a word, and nothing in it is a token.
      expectTokens([
        ["b ${X/a/b} b", [...b, ...bad("${X/a/b}"), { Delimit: {} }, ...b]],
        ["a${X^^}b ${X^^};b", [{ Text: "a" }, ...bad("${X^^}"), ...b, ...bad("${X^^}"), { Semicolon: {} }, ...b]],
        ["${X/ a / b }|b", [...bad("${X/ a / b }"), { Delimit: {} }, { Pipe: {} }, ...b]],
        ["${X/'}'/\"}\"\\}}${Y}", [...bad("${X/'}'/\"}\"\\}}"), { Var: "Y" }]],
        ["${X/$(echo })/`echo }`${Y:-}}}", [...bad("${X/$(echo })/`echo }`${Y:-}}"), { BraceEnd: {} }]],
        ['"a ${X/"}"/b} c"', [{ DoubleQuotedText: "a " }, ...quoted("bad", '${X/"}"/b}'), { DoubleQuotedText: " c" }]],
        ["${X:-${Y/a}}", param(":-", "X", ...bad("${Y/a}"))],
        ["$((${X/a}))", arith(...quoted("bad", "${X/a}"))],
      ]);
    });

    test("a form that does not end is an error", () => {
      const unclosed = "Unclosed parameter expansion";
      const rows = [
        // The script ends in the name, in the word, or in quotes in the word.
        ["${", unclosed],
        ["${X", unclosed],
        ["${#X", unclosed],
        ["${10", unclosed],
        ["${X/a", unclosed],
        ["${X:-", unclosed],
        ["${X:-a b", unclosed],
        ["${X%a*", unclosed],
        ["${X:-a\\}", unclosed],
        ["${X:-'a}", unclosed],
        ['${X:-"a}', unclosed],
        ['"${X:-a', unclosed],
        ['"${X:-a"', unclosed],
        ['"${X:-"a}"', unclosed],
        ["${X:-${Y}", unclosed],
        ["${X:-${Y:-a}", unclosed],
        ["${A:-b} ${X:-a", unclosed],
        ["echo ${Y:-z; echo ${X?need X}", unclosed],
        // What the form is in ends inside the word.
        ["$(echo ${X:-a)", unclosed + "\nUnclosed command substitution"],
        ["$(echo ${X)", unclosed + "\nUnclosed command substitution"],
        ["`echo ${X:-a`", unclosed + "\nUnclosed command substitution"],
        ["`echo ${X:-a`true`echo b}`", unclosed + "\nUnclosed command substitution"],
        ["(echo ${X:-a)", unclosed + "\nUnclosed subshell"],
        // What is in the word does not end.
        ["${X:-$(echo}", "Unclosed command substitution\n" + unclosed],
        ["${X:-`echo}", "Unclosed command substitution\n" + unclosed],
      ];
      expect(rows.map(([source]) => [source, message(source)])).toEqual(rows);
    });

    test("forms nest to the depth of $(...)", () => {
      const forms = (source: string) => tokens(source).filter((token: object) => "ParamBegin" in token).length;
      // Too deep is the error that it is for `$(...)`.
      const tooDeep = message(repeat("$(echo ", 129) + repeat(")", 129));
      expect(tooDeep).toBeString();
      const nested = (depth: number) => repeat("${A:-", depth) + "x" + repeat("}", depth);
      expect(forms(nested(128))).toBe(128);
      expect(message(nested(129))).toBe(tooDeep);
      // A form is one level of `$(...)`, whichever of the two is in the other.
      const inSubst = (depth: number) => repeat("$(echo ", depth) + "${A:-x}" + repeat(")", depth);
      expect(forms(inSubst(127))).toBe(1);
      expect(message(inSubst(128))).toBe(tooDeep);
      const aroundSubst = (depth: number) => repeat("${A:-", depth) + "$(echo x)" + repeat("}", depth);
      expect(forms(aroundSubst(127))).toBe(127);
      expect(message(aroundSubst(128))).toBe(tooDeep);
    });

    // The search for the `))` of a `$((` asks what each `$((` inside it is. It asks once for each.
    test("expressions nest to the depth of $(...)", () => {
      const count = (source: string, name: string) => tokens(source).filter((token: object) => name in token).length;
      const nested = (depth: number) => repeat("$(( 1 + ", depth) + "1" + repeat(" ))", depth);
      expect(count(nested(128), "ArithBegin")).toBe(128);
      expect(message(nested(129))).toBe(message(repeat("$(echo ", 129) + repeat(")", 129)));
      // A `$((` that is a command substitution, around an expression.
      const mixed = (depth: number) => repeat("$((echo ", depth) + "$((1 + $((2))))" + repeat(") | cat)", depth);
      expect([count(mixed(20), "CmdSubstBegin"), count(mixed(20), "ArithBegin")]).toEqual([20, 2]);
    });

    // A nest of `$((` that are no expressions doubled the time of the search with each level. The scripts run in a
    // process of their own, so that the test fails where the lexer would not come back.
    test("a deep nest of $(( that is no expression is read in one pass", async () => {
      const scripts: [script: string, stdout: string, exitCode: number][] = [
        ["echo " + repeat("$((echo ", 64) + "a" + repeat(") | cat)", 64), "a\n", 0],
        ["echo " + repeat("$((x ", 64), "", 1],
        ["echo " + repeat("$((x ", 2000), "", 1],
      ];
      const results: [string, number | null][] = [];
      for (const [script] of scripts) {
        await using proc = Bun.spawn({
          cmd: [bunExe(), "exec", script],
          env: bunEnv,
          stdout: "pipe",
          stderr: "ignore",
        });
        results.push([await proc.stdout.text(), await proc.exited]);
      }
      expect(results).toEqual(scripts.map(([, stdout, exitCode]) => [stdout, exitCode]));
    });

    // The `))` of a `$((` is found before the expression is lexed. That search and the reader of a word must agree
    // on where a form ends.
    test("a form in $(( )) ends where it ends anywhere else", () => {
      // A word, and how many `$((` and `${` it has.
      const words: [word: string, arith: number, forms: number][] = [
        ["1", 0, 0],
        [")", 0, 0],
        ["))", 0, 0],
        ["(", 0, 0],
        ["((", 0, 0],
        ['"))"', 0, 0],
        ["'))'", 0, 0],
        ["\\)\\)", 0, 0],
        ["\\}))", 0, 0],
        ['"}))"', 0, 0],
        ['$(echo "))")', 0, 0],
        ["$(echo ')' )", 0, 0],
        ['`echo "))"`', 0, 0],
        ["${Y:-))}", 0, 1],
        ['${Y:-"}))"}', 0, 1],
        ["$((2))", 1, 0],
        ["$(( ${Y:-))} ))", 1, 1],
        ["a b ))", 0, 0],
      ];
      // A script around `${X:-word}`, and how many `$((` and `${` it has with that form.
      const scripts: [script: (word: string) => string, arith: number, forms: number][] = [
        [word => "echo $(( ${X:-" + word + "} + 1 )) after", 1, 1],
        [word => "echo $(( 1 + ${X:-" + word + "} )) after", 1, 1],
        [word => "echo $(echo $(( ${X:-" + word + "} ))) after", 1, 1],
        [word => 'echo "$(( ${X:-' + word + '} ))" after', 1, 1],
        [word => "echo ${Z:-$(( ${X:-" + word + "} ))} after", 1, 2],
        [word => "echo $(( $(echo ${X:-" + word + "}) + 1 )) after", 1, 1],
        [word => "echo $(( $(( ${X:-" + word + "} )) + 1 )) after", 2, 1],
      ];
      const count = (all: object[], ...names: string[]) =>
        all.filter(token => names.some(name => name in token)).length;
      const after = [{ Text: "after" }, { Delimit: {} }];
      for (const [word, arithInWord, formsInWord] of words) {
        for (const [script, arith, forms] of scripts) {
          const source = script(word);
          const all = tokens(source);
          expect({
            source,
            arith: [count(all, "ArithBegin"), count(all, "ArithEnd")],
            forms: [count(all, "ParamBegin", "ParamBeginQuoted"), count(all, "ParamEnd")],
            end: all.slice(-2),
          }).toEqual({
            source,
            arith: [arith + arithInWord, arith + arithInWord],
            forms: [forms + formsInWord, forms + formsInWord],
            end: after,
          });
        }
        // A bad substitution is read to the same `}`.
        const bad = "${X/" + word + "}";
        expect(tokens("echo " + bad + " after")).toEqual([
          { Text: "echo" },
          { Delimit: {} },
          ...param("bad", bad),
          { Delimit: {} },
          ...after,
        ]);
      }
    });

    // `'` is text in an expression, whose forms are read as in double quotes, also in an expression in another one.
    test("a ' in a form in $(( )) is text", () => {
      const sources = [
        "echo $(( ${X:-'} + 1 )) after",
        "echo $(( $(echo $(( ${X:-'} ))) + 1 )) after",
        "echo $(( ${Z:-$(( ${X:-'} ))} + 1 )) after",
        "echo $(( $(( ${X:-'} )) + $(( ${X:-'} )) )) after",
      ];
      const count = (all: object[], name: string) => all.filter(token => name in token).length;
      expect(
        sources.map(source => {
          const all = tokens(source);
          return [source, count(all, "ArithBegin") - count(all, "ArithEnd"), count(all, "CmdSubstBegin"), all.at(-2)];
        }),
      ).toEqual([
        [sources[0], 0, 0, { Text: "after" }],
        [sources[1], 0, 1, { Text: "after" }],
        [sources[2], 0, 0, { Text: "after" }],
        [sources[3], 0, 0, { Text: "after" }],
      ]);
    });

    // A value of JavaScript is data. It is never the name of a parameter or a part of the operator.
    test("a JavaScript value behind ${ leaves the $ as text", () => {
      const text = (Text: string) => [{ Text: "$" }, { BraceBegin: {} }, { Text }, { BraceEnd: {} }];
      const rows: [name: string, lexed: string, expected: object[]][] = [
        ["the name", lex`${{ raw: "${" }}${"FOO"}}`, text("FOO")],
        ["the number", lex`${{ raw: "${" }}${1}}`, text("1")],
        ["the end of the name", lex`${{ raw: "${FOO" }}${"BAR"}}`, text("FOOBAR")],
        ["the operator", lex`${{ raw: "${FOO" }}${":-other"}}`, text("FOO:-other")],
        ["the end of the operator", lex`${{ raw: "${NONE:" }}${"-other"}}`, text("NONE:-other")],
        ["the name behind #", lex`${{ raw: "${#" }}${"FOO"}}`, text("#FOO")],
        ["the end of the name behind #", lex`${{ raw: "${#FOO" }}${"BAR"}}`, text("#FOOBAR")],
        ["a value with a blank", lex`${{ raw: "${" }}${"a b"}}`, text("a b")],
        ["the name in a word", lex`${{ raw: "${X:-${" }}${"FOO"}}`, param(":-", "X", { Text: "$" }, { Text: "{FOO" })],
      ];
      expect(rows.map(([name, lexed]) => [name, list(lexed)])).toEqual(
        rows.map(([name, , expected]) => [name, expected]),
      );
    });

    test("a JavaScript value in a word is text of the word", () => {
      const open = { raw: "${X:-" };
      const word = (...word: object[]) => param(":-", "X", ...word);
      const rows: [name: string, lexed: string, expected: object[]][] = [
        ["the word", lex`${open}${"d"}}`, word({ Text: "d" })],
        ["a part of the word", lex`${open}a${"b"}c}`, word({ Text: "abc" })],
        ["a number", lex`${open}${5}}`, word({ Text: "5" })],
        ["blanks and operators", lex`${open}${"a; echo  X"}}`, word({ Text: "a; echo  X" })],
        ["substitutions and a glob", lex`${open}${"$(x) `y` $Z ${Z:-z} *"}}`, word({ Text: "$(x) `y` $Z ${Z:-z} *" })],
        ["a closing brace", lex`${open}${"a}b"}}`, word({ Text: "a}b" })],
        ["a tilde", lex`${open}${"~"}}`, word({ DoubleQuotedText: "~" })],
        ["an empty string", lex`${open}${""}}`, word({ DoubleQuotedText: "" })],
        ["in double quotes", lex`"${open}${"a b"}}"`, quoted(":-", "X", { DoubleQuotedText: "a b" })],
        ["in a pattern", lex`${{ raw: "${X%" }}${"*"}}`, param("%", "X", { Text: "*" })],
        ["behind the form", lex`${open}a}${"b c"}`, [...word({ Text: "a" }), { Text: "b c" }, { Delimit: {} }]],
      ];
      expect(rows.map(([name, lexed]) => [name, list(lexed)])).toEqual(
        rows.map(([name, , expected]) => [name, expected]),
      );
      expect(() => lex`${open}${new Uint8Array(1)}}`).toThrow("JS object reference not allowed in parameter expansion");
    });

    // Behind a `${` in the script, a value with no special character comes to the lexer by reference, as a value
    // with one always does. Which of the two a value is must not change the tokens around it.
    test("a value with and without a special character give the same tokens behind a $", () => {
      // The tokens that are not text, or the error.
      const syntax = (source: string[], value: string) => {
        try {
          return list(lex({ raw: source }, value)).filter((token: object) => !Object.keys(token)[0].endsWith("Text"));
        } catch (error) {
          return String(error);
        }
      };
      // A byte that the lexer learns to read behind `${` must be here.
      const alphabet = ["{", "}", "?", ":", "-", "+", "=", "a", "1", "#", "%", "!", '"', "'", "/", "*", " "];
      const short = ["", ...alphabet, ...alphabet.flatMap(first => alphabet.map(second => first + second))];
      const tails = ["", "{a", "{1"].flatMap(head => short.map(tail => head + tail));
      const differences = tails.filter(tail => {
        const source = ["echo $" + tail, "}"];
        return JSON.stringify(syntax(source, "bc")) !== JSON.stringify(syntax(source, "b c"));
      });
      expect(differences).toEqual([]);
      // One of them, where the value is the word.
      expect(tails).toContain("{a:-");
      expect(syntax(["echo ${a:-", "}"], "b c")).toEqual([{ Delimit: {} }, ...param(":-", "a")]);
    });

    test("a script that is not ASCII gives the same tokens", () => {
      const sources = [
        "${X} ${1} ${10} ${#X}",
        "${X:-a b} ${X:=${Y:+c}}",
        '"${X:-a b}" "${X%.*}"',
        "${X##*/}${X%'*'\"}\"\\}}",
        "${X:-$(echo ${Y:?z}) `echo ${Y#a}` $((1 + ${Z:-2}))}",
        "[[ ${X:-a} == ${#Y} ]] && echo $(( ${X:-1} + 1 ))",
        "A=${X:-a} echo > ${Y:-f}",
        "echo ${X/a/b} after",
      ];
      expect(sources.map(source => [source, tokens("é " + source)])).toEqual(
        sources.map(source => [source, [{ Text: "é" }, { Delimit: {} }, ...tokens(source)]]),
      );
      const accent = { Text: "é" };
      expectTokens([
        ["é${X:-é é}é", [accent, ...param(":-", "X", accent, { ParamSpace: " " }, accent), accent, { Delimit: {} }]],
        ['"${X%é*}"é', [...quoted("%", "X", accent, { Asterisk: {} }), accent, { Delimit: {} }]],
        ["${X/é/b} é", [...param("bad", "${X/é/b}"), { Delimit: {} }, accent, { Delimit: {} }]],
        ["${é} é", [...param("bad", "${é}"), { Delimit: {} }, accent, { Delimit: {} }]],
        // The form is the end of the script.
        ["é ${X^^}", [accent, { Delimit: {} }, ...param("bad", "${X^^}")]],
        ["${é}", param("bad", "${é}")],
      ]);
      // The form is the end of the script, in a quote that the script leaves open.
      expect(message('é "${X/a/b}')).toBe("Unclosed double quote");
    });
  });

  describe("errors", async () => {
    // This is disallowed because the js object references get turned into special vars: $__bun_0, $__bun_1, etc.
    // this will break things inside of a quote.
    test("JS object ref in quotes", async () => {
      const buffer = new Uint8Array(1);
      await TestBuilder.command`FOO=bar ${BUN} -e "console.log(process.env) > ${buffer}"`
        .error("JS object reference not allowed in double quotes")
        .run();
    });

    test("interpolated values in arithmetic", () => {
      const message = (run: () => unknown) => {
        try {
          run();
        } catch (e) {
          return (e as Error).message;
        }
      };
      expect(message(() => lex`echo $((${"1 + 1"}))`)).toBe(
        "Interpolated value in arithmetic expansion must be an integer",
      );
      // The rest of the expression is read: one error for each value, and none for the `))`.
      expect(message(() => lex`echo $((${new Uint8Array(1)} + 1)) $((${"x"}))`)).toBe(
        "JS object reference not allowed in arithmetic expansion\nInterpolated value in arithmetic expansion must be an integer",
      );
      // A value with a sign is one operand. After the expression, a value is the text it was before.
      expect(JSON.parse(lex`echo $(( ${5} * ${"0x10"}-${-2} )) ${"x"} y${"z"}=1`)).toEqual([
        { Text: "echo" },
        { Delimit: {} },
        { ArithBegin: {} },
        { DoubleQuotedText: " 5 * 0x10-(-2) " },
        { ArithEnd: {} },
        { Delimit: {} },
        { Text: "x" },
        { Delimit: {} },
        { Text: "yz=1" },
        { Delimit: {} },
        { Eof: {} },
      ]);
    });

    describe("Unexpected ')'", async () => {
      TestBuilder.command`echo )`.error("Unexpected ')'").runAsTest("lone closing paren");
      TestBuilder.command`echo (echo hi)`.error("Unexpected token: `(`").runAsTest("subshell in invalid position");
      TestBuilder.command`echo "()"`.stdout("()\n").runAsTest("quoted parens");
    });

    test("Unexpected EOF", async () => {
      await TestBuilder.command`echo hi |`.error("Unexpected EOF").run();
      await TestBuilder.command`echo hi &`.stdout("hi\n").run();
    });

    test("Unclosed subshell", async () => {
      await TestBuilder.command`echo hi && $(echo uh oh`.error("Unclosed command substitution").run();
      await TestBuilder.command`echo hi && $(echo uh oh)`
        .stdout("hi\n")
        .stderr("bun: command not found: uh\n")
        .exitCode(1)
        .run();

      await TestBuilder.command`echo hi && ${{ raw: "`echo uh oh" }}`.error("Unclosed command substitution").run();
      await TestBuilder.command`echo hi && ${{ raw: "`echo uh oh`" }}`
        .stdout("hi\n")
        .stderr("bun: command not found: uh\n")
        .exitCode(1)
        .run();

      await TestBuilder.command`echo hi && (echo uh oh`.error("Unclosed subshell").run();
    });

    describe("Unclosed quote", () => {
      // The message that the `$` tag throws, or undefined when the tag accepts the script.
      const thrown = (tag: () => unknown): string | undefined => {
        try {
          tag();
        } catch (e) {
          return (e as Error).message;
        }
      };
      const lexError = (script: string) => thrown(() => $`${{ raw: script }}`);

      test.each([
        ["at the end of the script", `echo "abc`],
        ["that swallows the rest of the script", `echo "start; touch MARKER; echo done`],
        ["with a backslash as the last byte", `echo "abc\\`],
        ["whose closing quote is escaped", `echo "abc\\"`],
        ["around a path that ends in a backslash", `echo "C:\\foo\\"`],
        ["at the end of a word", `echo hi"`],
        ["in an assignment", `FOO="a`],
        ["in a non-ASCII script", `echo "héllo`],
        ["that a closing backtick cuts off", 'echo `echo "hi`'],
        ["that a closing backtick cuts off inside a quoted word", 'echo "`echo "hi`"'],
        ["in two backtick substitutions", 'echo `echo "a` `echo b"`'],
      ])("double quote %s", (_, script) => {
        expect(lexError(script)).toBe("Unclosed double quote");
      });

      test.each([
        ["at the end of the script", `echo 'abc`],
        ["that swallows the rest of the script", `echo 'start; touch MARKER`],
        ["with a backslash as the last byte", `echo 'a\\`],
        ["at the end of a word", `echo hi'`],
        ["used as an apostrophe", `echo it's done`],
        ["after a complete command", `echo a; '`],
        ["in a non-ASCII script", `echo 'héllo`],
      ])("single quote %s", (_, script) => {
        expect(lexError(script)).toBe("Unclosed single quote");
      });

      // A lexer reports its open quote only when no lexer error came before it. These scripts were
      // refused before the quote check existed, and only the first one gets a new message.
      test.each([
        ["a later error follows the quote error", 'echo `echo "hi` )', "Unclosed double quote\nUnexpected ')'"],
        ["an earlier error stands alone", 'echo ) ; echo `echo "hi`', "Unexpected ')'"],
        ["a quote open at the end of a command substitution", `echo $(echo "hi`, "Unclosed command substitution"],
        ["a command substitution open at the end of a quote", `echo "$(echo hi`, "Unclosed command substitution"],
        ["a quote open at the end of a subshell", `(echo 'hi`, "Unclosed subshell"],
        ["a single quote that makes the closing backtick literal", "echo `echo 'hi`", "Unclosed command substitution"],
        [
          "`|&` stops the sublexer and leaves the rest of the script unpaired",
          `echo "$(cmd |& tr -d '"')"`,
          "Piping stdout and stderr (`|&`) is not supported yet. Please file an issue on GitHub.",
        ],
      ])("with another lexer error: %s", (_, script, message) => {
        expect(lexError(script)).toBe(message);
      });

      test("with another lexer error: a JS object reference stops the sublexer inside its quote", () => {
        expect(thrown(() => $`echo $(echo "${new Uint8Array(1)}")`)).toBe(
          "JS object reference not allowed in double quotes",
        );
      });

      // A lexer error stops the parse, so the open quote is reported in place of the parser's error.
      test.each([
        ["a background command", 'sleep 1 & echo "done', "Unclosed double quote"],
        ["a subshell with a redirect", "(echo a) > x; echo it's", "Unclosed single quote"],
        ["an `if` with no `fi`", 'if true; then echo "x', "Unclosed double quote"],
        ["a redirect with no file", 'a>"', "Unclosed double quote"],
      ])("in place of a parser error: %s", (_, script, message) => {
        expect(lexError(script)).toBe(message);
      });

      // Every quote below is closed, or is data and not syntax.
      for (const [name, script, stdout] of [
        ["a path that ends in an escaped backslash", `echo "C:\\foo\\\\"`, "C:\\foo\\\n"],
        ["a backslash before the closing single quote", `echo 'abc\\'`, "abc\\\n"],
        ["a quote inside a command substitution inside a quote", `echo "a $(echo "b") c"`, "a b c\n"],
        ["a quoted paren inside a command substitution", `echo "$(echo ")")"`, ")\n"],
        ["a closed quote inside backticks inside a quote", 'echo "`echo "hi"`"', "hi\n"],
        ["a quote that spans a newline", `echo "a\nb"`, "a\nb\n"],
        ["an apostrophe inside double quotes", `echo "it's"`, "it's\n"],
        ["an escaped apostrophe", `echo it\\'s`, "it's\n"],
        ["an apostrophe in a comment", `echo hi # it's a comment`, "hi\n"],
      ]) {
        TestBuilder.command`${{ raw: script }}`.quiet().stdout(stdout).runAsTest(`accepted: ${name}`);
      }
      TestBuilder.command`echo ${'"'} ${"it's"}`
        .quiet()
        .stdout(`" it's\n`)
        .runAsTest("accepted: interpolated quotes are data");
    });

    // https://github.com/oven-sh/bun/issues/33235
    TestBuilder.command`(((( |||`
      .error("Unexpected EOF\nUnclosed subshell\nUnclosed subshell\nUnclosed subshell")
      .runAsTest("multiple errors are newline separated");
  });
});
