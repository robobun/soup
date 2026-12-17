// Compares Bun.ms() with the npm package ms.
//
//   bun bench/snippets/ms.mjs                           Bun.ms reads durations
//   ROWS=write bun bench/snippets/ms.mjs                Bun.ms writes numbers
//   FORCE_NPM=1 bun bench/snippets/ms.mjs               the package, on Bun
//   FORCE_NPM=1 ROWS=write bun bench/snippets/ms.mjs
//   node bench/snippets/ms.mjs                          the package, on Node.js
//
// Strings and numbers run in processes of their own, so that a function sees one kind of argument.
// Each row has a function of its own, takes its input from a list of 1,024, and uses what it gets:
// the JIT drops a result that nothing reads, and the package writes a number as a rope of two
// strings, which costs little until a character of it is read.
//
// BUN_JSC_useDFGJIT=0 and BUN_JSC_useJIT=0 give the rows for code that is not compiled yet.
import npm from "ms";
import { bench, run } from "../runner.mjs";

const useNpm = process.env.FORCE_NPM || typeof globalThis.Bun?.ms !== "function";
const ms = useNpm ? npm : Bun.ms;
const label = useNpm ? "npm ms" : "Bun.ms";
const writes = process.env.ROWS === "write";

const COUNT = 1024;
const list = make => Array.from({ length: COUNT }, (_, index) => make(index));
// A copy of the text in a string of its own, 8-bit or 16-bit.
const narrow = text => Buffer.from(text, "latin1").toString("latin1");
const wide = text => Buffer.from(text, "utf16le").toString("utf16le");

let sum = 0;
let at = 0;
const next = () => (at = (at + 1) & (COUNT - 1));
const ropes = {};

if (writes) {
  const long = { long: true };
  const minutes = list(index => ((index % 59) + 1) * 60_000);
  const days = list(index => ((index % 300) + 1) * 86_400_000);
  const below = list(index => (index % 999) + 1);
  const uneven = list(index => 1_000 + index * 7_919.5);

  bench(`${label} minutes`, function minutesRow() {
    sum += ms(minutes[next()]).charCodeAt(0);
  });
  bench(`${label} minutes, long`, function minutesLongRow() {
    sum += ms(minutes[next()], long).charCodeAt(0);
  });
  bench(`${label} days`, function daysRow() {
    sum += ms(days[next()]).charCodeAt(0);
  });
  bench(`${label} any number`, function unevenRow() {
    sum += ms(uneven[next()]).charCodeAt(0);
  });
  bench(`${label} below a second`, function belowRow() {
    sum += ms(below[next()]).charCodeAt(0);
  });
  bench(`${label} minutes in a message`, function messageRow() {
    sum += ("took " + ms(minutes[next()])).charCodeAt(5);
  });
} else {
  const words = list(index => narrow(`${(index % 59) + 1} minutes`));
  const letters = list(index => narrow(`${(index % 23) + 1}h`));
  const plain = list(index => narrow(`${index + 100}`));
  const fractions = list(index => narrow(`${(index % 9) + 1}.5 hours`));
  const sixteen = list(index => wide(`${(index % 59) + 1} minutes`));
  const none = list(index => narrow(`soon ${index}`));
  const tooLong = list(index => narrow(`${index}`.padStart(101, "9")));
  const parts = list(index => narrow(`timeout=${(index % 59) + 1} minutes`).slice(8));
  ropes.two = list(index => narrow(`${(index % 59) + 1} min`) + narrow("utes"));
  ropes.nine = list(index => {
    let text = narrow(`${(index % 59) + 1}`);
    for (const piece of [" ", "m", "i", "n", "u", "t", "e", "s"]) text += narrow(piece);
    return text;
  });
  const counts = list(index => (index % 59) + 1);

  bench(`${label} "5 minutes"`, function wordsRow() {
    sum += ms(words[next()]);
  });
  bench(`${label} "5h"`, function lettersRow() {
    sum += ms(letters[next()]);
  });
  bench(`${label} "100"`, function plainRow() {
    sum += ms(plain[next()]);
  });
  bench(`${label} "1.5 hours"`, function fractionsRow() {
    sum += ms(fractions[next()]);
  });
  bench(`${label} "5 minutes", 16-bit`, function sixteenRow() {
    sum += ms(sixteen[next()]);
  });
  bench(`${label} no duration`, function noneRow() {
    sum += ms(none[next()]) === undefined ? 1 : 0;
  });
  bench(`${label} 101 characters`, function tooLongRow() {
    sum += ms(tooLong[next()]) === undefined ? 1 : 0;
  });
  bench(`${label} a part of a string`, function partsRow() {
    sum += ms(parts[next()]);
  });
  bench(`${label} a rope of two, read again`, function twoRow() {
    sum += ms(ropes.two[next()]);
  });
  bench(`${label} a rope of nine, read again`, function nineRow() {
    sum += ms(ropes.nine[next()]);
  });
  bench(`${label} a new rope: count + "m"`, function newRopeRow() {
    sum += ms(counts[next()] + "m");
  });
}

await run();

// What the rope rows measured: `Bun.ms` leaves a rope as it is, and the package resolves it at the first read.
if (typeof Bun !== "undefined" && !writes) {
  const { isRope } = await import("bun:jsc");
  for (const [name, strings] of Object.entries(ropes)) {
    console.log(`${label}: ${strings.filter(isRope).length} of ${COUNT} strings of "${name}" are ropes after the run`);
  }
}
if (!Number.isFinite(sum)) throw new Error("a row did not get a number");
