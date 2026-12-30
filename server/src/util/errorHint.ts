// Public methods exposed in compiler.ts. A misspelling should only be
// compared with methods on that receiver, never with host bridge names.
const rotating = [
  'getOrientation',
  'setOrientation',
  'isTurning',
  'turn',
  'turnTowards',
];
const receivers = new Map([
  [
    'bot',
    [
      ...rotating,
      'getSpeed',
      'setSpeed',
      'getId',
      'getHealth',
      'getX',
      'getY',
      'dropMarker',
      'setName',
      'send',
      'on',
    ],
  ],
  ['bot.turret', [...rotating, 'fire', 'onReady', 'isReady']],
  ['bot.radar', [...rotating, 'scan', 'onReady', 'isReady']],
  [
    'arena',
    [
      'getWidth',
      'getHeight',
      'createMarker',
      'contains',
      'getNearestWall',
      'createContact',
    ],
  ],
  ['clock', ['getTime', 'on']],
]);

// Compare at most 64-character identifiers. Allow one insertion, deletion,
// substitution or adjacent transposition, or a case change.
function closeTo(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1 || a.length < 3) return false;
  if (a.length > b.length) return closeTo(b, a);
  a = a.toLowerCase();
  b = b.toLowerCase();
  if (a === b) return true;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i) === b.slice(i + 1);
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2))
  );
}

function suggest(
  name: string,
  candidates: string[],
  fallback: string,
  prefix = ''
) {
  const matches = new Set(candidates.filter((c) => closeTo(name, c)));
  if (matches.size !== 1 || matches.has(name)) return fallback;
  return 'Did you mean ' + prefix + [...matches][0] + '?';
}

// Replace only the implementation detail in V8's clone error. Preserve the
// public API name and error suffix, including any source location.
const cachedGetters = new Map([
  ['ro', 'bot.radar.getOrientation'],
  ['to', 'bot.turret.getOrientation'],
  ['s', 'bot.getSpeed'],
  ['o', 'bot.getOrientation'],
  ['h', 'bot.getHealth'],
  ['x', 'bot.getX'],
  ['y', 'bot.getY'],
  ['t', 'clock.getTime'],
]);
export const cleanCloneError = (message: string) => {
  if (!message.startsWith('() => _')) return message;
  return message
    .replace(
      /^\(\) => __botState\(\)\.([a-z]{1,2})(?= could not be cloned\.)/,
      (wrapper, field: string) => cachedGetters.get(field) ?? wrapper
    )
    .replace(
      /^\(\) => _((?:bot|arena|clock)(?:_(?:turret|radar))?_[a-zA-Z]{1,64})\(\)\.copy\(\)(?= could not be cloned\.)/,
      (_, path: string) => path.replace(/_/g, '.')
    );
};

// Untrusted messages can be arbitrarily long. Only inspect short, known
// patterns, and never copy arbitrary message text into a hint.
export function errorHint(
  message: string,
  names: string[] = []
): string | undefined {
  if (message.length > 512) return;
  const text = message.replace(/ \(line \d+, char \d+\)\.?$/, '');
  if (text === 'Unexpected end of input')
    return 'Check for a missing closing brace, parenthesis or bracket earlier in the app.';
  if (text === "Unexpected token ')'")
    return 'Check for an extra ) or an unfinished expression just before it.';
  if (text === "Unexpected token '}'")
    return 'Check for an extra } or an unfinished line just before it.';
  if (text === 'missing ) after argument list')
    return 'Check the closing ), commas and quotes in this call.';
  if (text.startsWith('await is only valid in async functions'))
    return 'Use await inside an async function. For an event handler, put async before its parameters.';
  const clone =
    /^((?:bot(?:\.turret|\.radar)?|arena|clock))\.([a-zA-Z]{1,64}) could not be cloned\.$/.exec(
      text
    );
  if (clone && receivers.get(clone[1])?.includes(clone[2]))
    return (
      'Pass the result of the method. Call it with (), for example ' +
      clone[1] +
      '.' +
      clone[2] +
      '().'
    );
  const missing =
    /^(['"]?)([a-zA-Z_$][a-zA-Z0-9_$]{0,63})\1 is not defined\.?$/.exec(text);
  if (missing)
    return suggest(
      missing[2],
      [
        ...receivers.keys(),
        'Event',
        'console',
        'logger',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        ...names.slice(0, 128),
      ],
      'Check the spelling and whether the variable is visible here.'
    );
  const method =
    /^(?:(bot(?:\.turret|\.radar)?|arena|clock)\.)?([a-zA-Z_$][a-zA-Z0-9_$]{0,63}) is not a function$/.exec(
      text
    );
  if (method)
    return suggest(
      method[2],
      method[1] ? (receivers.get(method[1]) ?? []) : names.slice(0, 128),
      'Check the spelling, capital letters and the dot before the method name.',
      method[1] ? method[1] + '.' : ''
    );
}
