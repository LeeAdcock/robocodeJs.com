import { analyzeSource, BOT_API_GLOBALS, SourceAnalysis } from './sourceLint';

// Beginner-friendly hints for the most common bot-code errors (GitHub #543).
//
// `hintFor` maps an error message, plus the app's source where that helps, to
// one optional sentence of advice. Hints are advisory: they sit in a field of
// their own beside the untouched message and never affect what passes or fails.
// An error it can't explain with confidence gets no hint, because a wrong hint
// is worse than none.
//
// Both inputs are untrusted (a bot can throw any text), so the work is bounded:
// long messages are skipped, patterns are linear, "did you mean" only tests for
// a single edit, and the source is parsed at most once per SourceScan.

const MAX_MESSAGE_LENGTH = 500;
// Parsing runs on the main thread and can take a second for the largest source
// an app may have (256 KB), so big sources only get hints that don't need it.
const MAX_PARSED_SOURCE = 40_000;

// The bot API by object, used for "did you mean". Hand-kept, but
// errorHints.test.ts walks the real isolate and fails if this drifts.
export const BOT_API: Record<string, string[]> = {
  bot: [
    'radar',
    'turret',
    'on',
    'getId',
    'getSpeed',
    'getOrientation',
    'getHealth',
    'getX',
    'getY',
    'setSpeed',
    'setOrientation',
    'dropMarker',
    'setName',
    'isTurning',
    'turn',
    'send',
    'turnTowards',
    'RADIUS',
    'MAX_SPEED',
    'ACCELERATION',
    'TURN_RATE',
  ],
  'bot.radar': [
    'getOrientation',
    'setOrientation',
    'isTurning',
    'turn',
    'turnTowards',
    'scan',
    'onReady',
    'isReady',
    'TURN_RATE',
  ],
  'bot.turret': [
    'getOrientation',
    'setOrientation',
    'isTurning',
    'turn',
    'turnTowards',
    'fire',
    'onReady',
    'isReady',
    'TURN_RATE',
    'BULLET_SPEED',
    'BULLET_DAMAGE',
  ],
  arena: [
    'getWidth',
    'getHeight',
    'createMarker',
    'createContact',
    'contains',
    'getNearestWall',
  ],
  clock: ['getTime', 'on'],
  console: ['log', 'info', 'warn', 'error', 'debug'],
  logger: ['log', 'info', 'trace', 'debug', 'warn', 'error'],
  Event: [
    'RECEIVED',
    'FIRED',
    'SCANNED',
    'COLLIDED',
    'START',
    'TICK',
    'HIT',
    'DETECTED',
    'DEATH',
  ],
};

const API_PATHS = Object.entries(BOT_API).flatMap(([object, members]) =>
  members.map((member) => `${object}.${member}`)
);

// Names worth suggesting for an undeclared variable, beyond the author's own.
const KNOWN_NAMES = [
  ...Object.keys(BOT_API_GLOBALS),
  'Math',
  'true',
  'false',
  'null',
  'undefined',
];

// --- naming API functions -------------------------------------------------

// The per-tick state cache's keys (compiler.init), by the getter each serves.
const STATE_GETTERS: Record<string, string> = {
  x: 'bot.getX',
  y: 'bot.getY',
  o: 'bot.getOrientation',
  s: 'bot.getSpeed',
  h: 'bot.getHealth',
  to: 'bot.turret.getOrientation',
  ro: 'bot.radar.getOrientation',
  t: 'clock.getTime',
};

const NOT_CLONED = ' could not be cloned.';

// Passing a function to a bot command fails with V8 quoting that function's
// SOURCE: "() => _bot_turret_isReady().copy() could not be cloned." For an API
// method that is our bridge code, which means nothing to a player, so name the
// method instead. The author's own functions, and every other message, are
// returned unchanged.
export const nameApiFunctions = (message: string): string => {
  if (message.length > MAX_MESSAGE_LENGTH || !message.endsWith(NOT_CLONED))
    return message;
  const prefix = message.startsWith('TypeError: ') ? 'TypeError: ' : '';
  const code = message.slice(prefix.length, -NOT_CLONED.length);
  const native = /\b_bot_(?!register)(?:(radar|turret)_)?([A-Za-z]+)/.exec(
    code
  );
  const state = /^\(\) => __botState\(\)\.([a-z]+)$/.exec(code);
  let name: string | undefined;
  if (native) name = ['bot', native[1], native[2]].filter(Boolean).join('.');
  else if (state) name = STATE_GETTERS[state[1]];
  else if (code.includes('__rawScan')) name = 'bot.radar.scan';
  else if (code.includes('__rng')) name = 'Math.random';
  else if (/\b__(?:timer|handler|make|botState)/.test(code))
    name = 'a built-in function';
  return name ? prefix + name + NOT_CLONED : message;
};

// --- did you mean ---------------------------------------------------------

const flat = (name: string) => name.replace(/\./g, '').toLowerCase();

// The one element matching a predicate, or undefined when none or several do.
const only = (names: Iterable<string>, test: (name: string) => boolean) => {
  let found: string | undefined;
  for (const name of new Set(names)) {
    if (!test(name)) continue;
    if (found !== undefined) return undefined;
    found = name;
  }
  return found;
};

// Whether two names are one typo apart: a letter added, dropped, changed, or
// swapped with its neighbour. Pairs that look like deliberately different names
// don't count: short ones, a different first letter (getX/setX), and ones that
// differ in a digit or in their ending (enemyX/enemyY, enemy/enemyX).
const isTypo = (a: string, b: string): boolean => {
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1)
    return false;
  if (a[0].toLowerCase() !== b[0].toLowerCase()) return false;
  if (a.replace(/\D/g, '') !== b.replace(/\D/g, '')) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (i >= a.length - 1) return false;
    return (
      a.slice(i + 1) === b.slice(i + 1) ||
      (a[i] === b[i + 1] &&
        a[i + 1] === b[i] &&
        a.slice(i + 2) === b.slice(i + 2))
    );
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (i === short.length && /[A-Z]/.test(long[i])) return false;
  return short.slice(i) === long.slice(i + 1);
};

const didYouMean = (name: string | undefined) =>
  name && `Did you mean \`${name}\`?`;

const undeclaredHint = (name: string, scan?: SourceScan) => {
  // Only trust the message when the parser agrees the name is undeclared.
  const found = scan?.analysis.undeclared.get(name);
  if (!found) return undefined;
  if (name === 'Date')
    return '`Date` is not available to bots. For the match time, use `clock.getTime()`.';
  if (found.declaredElsewhere)
    return (
      `\`${name}\` is declared inside a different function or block, so it ` +
      `can't be used here. To share it, declare it outside both, or store it ` +
      `as \`this.${name}\`.`
    );
  // Usually a missing handler parameter rather than a miscased `Event`.
  if (name === 'event') return undefined;
  const names = [...found.visible, ...KNOWN_NAMES];
  return didYouMean(
    only([...names, ...API_PATHS], (n) => flat(n) === flat(name)) ??
      only(API_PATHS, (path) => path.endsWith(`.${name}`)) ??
      only(names, (n) => isTypo(n, name))
  );
};

const notAFunctionHint = (path: string) => {
  const dot = path.lastIndexOf('.');
  const object = path.slice(0, dot);
  const name = path.slice(dot + 1);
  if (!Object.hasOwn(BOT_API, object) || BOT_API[object].includes(name))
    return undefined;
  const methods = API_PATHS.filter((p) => /\.[a-z]\w*$/.test(p)).filter(
    (p) => !Object.hasOwn(BOT_API, p)
  );
  return didYouMean(
    only(methods, (p) => flat(p) === flat(path)) ??
      only(
        methods,
        (p) =>
          p.slice(0, p.lastIndexOf('.')) === object &&
          isTypo(p.slice(p.lastIndexOf('.') + 1), name)
      ) ??
      only(methods, (p) => p.toLowerCase().endsWith(`.${name.toLowerCase()}`))
  );
};

const notClonedHint = (what: string, scan?: SourceScan) => {
  const source = scan?.source ?? '';
  // A getter mentioned without calling it. `what` is safe to put in a pattern:
  // it has just been found in our own list of API paths.
  if (
    API_PATHS.includes(what) &&
    /\.(?:get|is)[A-Z]\w*$/.test(what) &&
    new RegExp(`\\b${what.replace(/\./g, '\\.')}\\b(?!\\s*\\()`).test(source)
  )
    return `\`${what}\` is a function. Add \`()\` to get its value: \`${what}()\`.`;
  const timer = /\b(setInterval|setTimeout)\(\s*\d+\s*,/.exec(source);
  if (timer)
    return `In \`${timer[1]}\`, the function comes first and the delay second: \`${timer[1]}(() => { ... }, 100)\`.`;
  return 'A function, or an object such as `bot`, was used where a plain value like a number or text is needed.';
};

// --- syntax errors --------------------------------------------------------

// The source runs inside a wrapper (wrapSource in compiler.ts) whose closing
// `})()` follows the author's last line. A bracket left open swallows part of
// that, so V8 blames a token the author never wrote, one line past the end of
// their code: a missing `}` is reported as "Unexpected token ')'". Those cases
// need different advice from the same message inside the author's code.
const isPastEnd = (line: string, scan?: SourceScan) =>
  !!scan && Number(line) > scan.lineCount;

const closeParenHint = (line: string, scan?: SourceScan) =>
  isPastEnd(line, scan)
    ? 'A `{` was opened but never closed. Check that every block has a matching `}`.'
    : 'Look just before this `)`. There may be one `)` too many, an unfinished expression, or a `{` or `[` that was never closed.';

const closeBraceHint = (line: string, scan?: SourceScan) => {
  if (!scan || !isPastEnd(line, scan))
    return 'Look just before this `}`. There may be one `}` too many, an unfinished line, or a `(` that was never closed.';
  // An extra `}` ends the wrapper early, so V8 only notices at the wrapper's own
  // `}`. Parsing the source without the wrapper finds the real one.
  const error = scan.analysis.syntaxError;
  if (error?.message === 'Unexpected token }')
    return `The \`}\` on line ${error.line} doesn't match any \`{\`. Remove it, or add the \`{\` that is missing before it.`;
  if (error?.message === 'Unexpected token')
    return 'The code ends too early. Look for a `(` or `[` that was never closed, or an unfinished last line.';
  return undefined;
};

// --- the table ------------------------------------------------------------

type Rule = [
  RegExp,
  (match: RegExpExecArray, scan?: SourceScan) => string | undefined,
];

// Syntax rules require the location only V8 adds, so text a bot throws itself
// doesn't match by accident.
const RULES: Rule[] = [
  [
    /^Unexpected end of input \(line \d+, char \d+\)$/,
    (_, scan) =>
      scan?.analysis.syntaxError?.message === 'Unterminated template'
        ? 'Text that starts with a backtick (`) was never closed. Add the matching backtick at its end.'
        : 'A `{` or `(` was opened but never closed. Check that every block has a matching `}` and every call a matching `)`.',
  ],
  [
    /^Unexpected token '\)' \(line (\d+), char \d+\)$/,
    (m, scan) => closeParenHint(m[1], scan),
  ],
  [
    /^Unexpected token '\}' \(line (\d+), char \d+\)$/,
    (m, scan) => closeBraceHint(m[1], scan),
  ],
  [
    /^missing \) after argument list \(line \d+, char \d+\)$/,
    () =>
      'Something is missing in this function call. Look for a missing `)`, a missing comma between values, or a missing quote around text.',
  ],
  [
    /^await is only valid in async functions\b/,
    () =>
      '`await` only works inside an `async` function. For an event handler, add `async` before its parameters: `async () => { ... }`.',
  ],
  [
    /^'?([A-Za-z_$][\w$]*)'? is not defined\.?$/,
    (m, scan) => undeclaredHint(m[1], scan),
  ],
  [
    /^([A-Za-z]+(?:\.[A-Za-z_$][\w$]*)+) is not a function$/,
    (m) => notAFunctionHint(m[1]),
  ],
  [/^([\s\S]+) could not be cloned\.$/, (m, scan) => notClonedHint(m[1], scan)],
];

// An app's source, parsed the first time a hint needs it and then remembered,
// so an error repeating every tick doesn't re-parse the source every tick.
export class SourceScan {
  private parsed?: SourceAnalysis;
  constructor(readonly source: string) {}

  get analysis(): SourceAnalysis {
    if (!this.parsed) {
      // Set first: if the parser throws (say, on absurdly deep nesting), later
      // errors must not pay for the attempt again.
      this.parsed = { undeclared: new Map() };
      if (this.source.length <= MAX_PARSED_SOURCE)
        this.parsed = analyzeSource(this.source);
    }
    return this.parsed;
  }

  get lineCount(): number {
    return this.source.split(/\r\n|[\n\r\u2028\u2029]/).length;
  }
}

// A plain-text hint for an error message (as shown to the author, i.e. already
// through cleanErrorMessage), or undefined when there is nothing sure to say.
export const hintFor = (
  message: string,
  scan?: SourceScan
): string | undefined => {
  if (message.length > MAX_MESSAGE_LENGTH) return undefined;
  try {
    for (const [pattern, hint] of RULES) {
      const match = pattern.exec(message);
      if (match) return hint(match, scan);
    }
  } catch {
    // Advice must never turn into a failure of its own.
  }
  return undefined;
};
