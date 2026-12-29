import fs from 'fs';
import path from 'path';
import { Linter } from 'eslint';
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../src/util/db', () => ({
  default: { query: () => Promise.resolve({ rows: [], rowCount: 0 }) },
}));

import compiler from '../src/util/compiler';
import Bot from '../src/types/bot';
import { Process } from '../src/types/environment';
import Simulation from '../src/util/simulation';
import appService from '../src/services/AppService';
import { logger, LogEvent } from '../src/util/logger';
import {
  BOT_API,
  hintFor,
  MAX_PARSED_SOURCE,
  nameApiFunctions,
  scanSource,
  SourceScan,
} from '../src/util/errorHints';
import { makeSimEnv } from './simEnv';

// Most of these go through compiler.check, i.e. a real isolate, and pin V8's own
// wording: if an upgrade rewords a message its hint would silently vanish, and
// these fail instead.

const handler = (body: string) => `clock.on(Event.TICK, () => {\n${body}\n})`;

describe('syntax error hints (real V8 messages)', () => {
  it.each([
    // [what is wrong, source, message, hint]
    [
      'a handler never closed',
      'clock.on(Event.TICK, () => {\n  bot.turn(5)',
      'Unexpected end of input (line 3, char 5)',
      /`{` or `\(` was opened but never closed/,
    ],
    [
      'an unclosed backtick',
      'bot.setName(`Rusty)',
      /^Unexpected end of input \(/,
      /backtick/,
    ],
    [
      // V8 blames a `)` the author never wrote, past the end of their code.
      'a block never closed',
      'if (bot.getX() > 5) {\n  bot.turn(5)',
      "Unexpected token ')' (line 3, char 2)",
      /^A `{` was opened but never closed/,
    ],
    [
      'an extra )',
      'bot.turn(5))',
      /^Unexpected token '\)' \(line 1,/,
      /^Look just before this `\)`/,
    ],
    [
      'an unfinished expression',
      'if (bot.getX() > ) {}',
      /^Unexpected token '\)' \(line 1,/,
      /unfinished expression/,
    ],
    [
      // V8 reports line 4, past the end; the extra brace is on line 2.
      'an extra }',
      'bot.turn(5)\n}\n',
      "Unexpected token '}' (line 4, char 1)",
      /^The `}` on line 2 doesn't match any `{`/,
    ],
    [
      'an unfinished line before a }',
      handler('  const x ='),
      /^Unexpected token '}' \(line 3,/,
      /^Look just before this `}`/,
    ],
    [
      'an array never closed',
      'const a = [1, 2',
      "Unexpected token '}' (line 2, char 1)",
      /`\(` or `\[` that was never closed/,
    ],
    [
      'a call never closed',
      handler('  bot.turn(5'),
      /^missing \) after argument list \(line 2,/,
      /missing `\)`/,
    ],
    [
      'a missing comma',
      'arena.createMarker(1 2)',
      /^missing \) after argument list \(/,
      /missing comma/,
    ],
    [
      'an apostrophe in single quotes',
      "console.log('don't fire')",
      /^missing \) after argument list \(/,
      /use double quotes around it/,
    ],
    [
      'a missing quote',
      'bot.setName("Rusty)',
      'Invalid or unexpected token (line 1, char 34)',
      /no matching closing quote/,
    ],
    [
      'mismatched quotes',
      `bot.setName("Rusty')`,
      /^Invalid or unexpected token \(/,
      /same kind of quote/,
    ],
    [
      'curly quotes',
      'bot.setName(\u201cRusty\u201d)',
      /^Invalid or unexpected token \(/,
      /^Curly quotes/,
    ],
    [
      'a name starting with a number',
      'const 2fast = 5',
      /^Invalid or unexpected token \(/,
      /can't start with a number/,
    ],
    [
      'a pasted invisible character',
      'bot.turn(5)\u200b',
      /^Invalid or unexpected token \(/,
      /type it again/,
    ],
    [
      'a missing comma in an object',
      'const a = { x: 1 y: 2 }',
      "Unexpected identifier 'y' (line 1, char 39)",
      /^Look just before `y`\. A comma/,
    ],
    [
      'a missing dot',
      'bot turn(5)',
      /^Unexpected identifier 'turn' \(/,
      /^Did you mean `bot\.turn`\?$/,
    ],
    [
      'a misspelt keyword',
      'cosnt speed = 5',
      /^Unexpected identifier 'speed' \(/,
      /^Did you mean `const`\?$/,
    ],
    [
      'if without parentheses',
      'if x > 5 { bot.turn(5) }',
      /^Unexpected identifier 'x' \(/,
      /^`if` needs its condition in parentheses/,
    ],
    [
      'a word operator',
      'const x = 1\nif (x > 0 and x < 5) {}',
      /^Unexpected identifier 'and' \(line 2,/,
      /as `&&`/,
    ],
    [
      // The extra brace, not the innocent word after it.
      'an extra } earlier in the code',
      'bot.turn(5)\n}\nbot.turn(6)',
      "Unexpected identifier 'bot' (line 3, char 1)",
      /^The `}` on line 2 doesn't match any `{`/,
    ],
    [
      'await outside async',
      handler('  await bot.turn(5)'),
      'await is only valid in async functions and the top level bodies of modules (line 2, char 3)',
      /add `async` before its parameters/,
    ],
  ])('%s', async (_, source, message, hint) => {
    const result = await compiler.check(source);
    expect(result).toMatchObject({ valid: false, errorCode: 'E017' });
    expect(result.stage).toBe('compile');
    expect(result.message).toMatch(message);
    expect(result.hint).toMatch(hint);
  });
});

it('gives no hint when the parser cannot say what the token is', async () => {
  const result = await compiler.check('bot.turn(5) \\');
  expect(result.message).toMatch(/^Invalid or unexpected token/);
  expect(result.hint).toBeUndefined();
});

describe('undeclared names', () => {
  const hint = async (source: string) => {
    const result = await compiler.check(source);
    expect(result).toMatchObject({ stage: 'lint', errorCode: 'E027' });
    return result.hint;
  };

  it.each([
    ["the author's own variable", 'const speed = 5\nbot.turn(sped)', '`speed`'],
    ['swapped letters', 'const target = 5\nbot.turn(tagret)', '`target`'],
    ['wrong case', 'Bot.turn(5)', '`bot`'],
    ['a miscased literal', 'const on = True', '`true`'],
    ['a missing object', 'setSpeed(5)', '`bot.setSpeed`'],
    ['a missing bot.', 'turret.fire()', '`bot.turret`'],
    ['a missing dot', 'botsetSpeed(5)', '`bot.setSpeed`'],
    ['a missing Event.', 'clock.on(TICK, () => {})', '`Event.TICK`'],
  ])('suggests the fix for %s', async (_, source, name) => {
    expect(await hint(source)).toBe(`Did you mean ${name}?`);
  });

  it('explains a variable that belongs to another block', async () => {
    const text = await hint(
      `bot.on(Event.START, () => { const speed = 5 })\n${handler('bot.setSpeed(speed)')}`
    );
    expect(text).toMatch(/^`speed` is declared inside a different function/);
    expect(text).toContain('`this.speed`');
  });

  it('points Date at the clock', async () => {
    expect(await hint('Date.now()')).toContain('`clock.getTime()`');
  });

  const VALUE =
    'Check the spelling, or add quotes if this is text. A new variable needs `let` or `const` first.';

  it.each([
    [
      'text without quotes',
      'bot.setName(Rusty)',
      "If `Rusty` is text, put quotes around it: `'Rusty'`. Otherwise, check the spelling.",
    ],
    ['a value', 'if (closest) {}', VALUE],
    [
      'an assignment',
      'target = 5',
      'If `target` is a new variable, put `let` in front of it: `let target`.',
    ],
    [
      'a name read before it is assigned',
      'if (closest) {}\nclosest = 5',
      'If `closest` is a new variable, put `let` in front of it: `let closest`.',
    ],
    [
      // Not "Did you mean `bot.radar`?"
      'a variable named like part of the API',
      'radar = bot.radar',
      'If `radar` is a new variable, put `let` in front of it: `let radar`.',
    ],
    [
      'a property read',
      'enemy.x',
      'Check the spelling. A new variable needs `let` or `const` first.',
    ],
    [
      'a call',
      'isReady()',
      'There is no function named `isReady` here. Check the spelling, and whether it needs something in front, such as `bot.`.',
    ],
  ])('advises on %s', async (_, source, text) => {
    expect(await hint(source)).toBe(text);
  });

  it.each([
    ['a pair of coordinates', 'const enemyX = 1\nbot.turn(enemyY)'],
    ['numbered names', 'const pos1 = 1\nbot.turn(pos2)'],
    ['a longer name', 'const enemyX = 1\nbot.turn(enemy)'],
    ['a short name', 'const ax = 1\nbot.turn(ay)'],
    [
      'two equally close names',
      'const tarrget = 2, targett = 3\nbot.turn(target)',
    ],
  ])('suggests no name for %s', async (_, source) => {
    expect(await hint(source)).toBe(VALUE);
  });

  it('leaves the parsed message format alone', async () => {
    const result = await compiler.check('sped = 1\ntrget = 2');
    expect(result.message).toBe(
      "'sped' is not defined (line 1, char 1); 'trget' is not defined (line 2, char 1)."
    );
  });
});

describe('unknown bot methods', () => {
  it.each([
    ['bot.setname("x")', 'bot.setname', 'bot.setName'],
    ['bot.setSped(5)', 'bot.setSped', 'bot.setSpeed'],
    ['bot.radarscan()', 'bot.radarscan', 'bot.radar.scan'],
    ['bot.fire()', 'bot.fire', 'bot.turret.fire'],
    ['bot.getWidth()', 'bot.getWidth', 'arena.getWidth'],
  ])('%s', async (source, called, meant) => {
    const result = await compiler.check(source);
    expect(result.message).toBe(`${called} is not a function`);
    expect(result.hint).toBe(`Did you mean \`${meant}\`?`);
  });

  it.each([
    'bot.getZ()', // getX and getY are equally close
    'bot.setHealth(5)', // not getHealth
    'bot.isReady()', // turret or radar
    'bot.explode()',
    'bot.turret()',
    'const mine = {}; mine.setname()',
  ])('stays quiet about %s', async (source) => {
    const result = await compiler.check(source);
    expect(result.message).toMatch(/ is not a function$/);
    expect(result.hint).toBeUndefined();
  });
});

describe('"could not be cloned"', () => {
  it.each([
    [
      'bot.turn(bot.turret.getOrientation)',
      'bot.turret.getOrientation could not be cloned.',
      /Add `\(\)` to get its value: `bot\.turret\.getOrientation\(\)`/,
    ],
    [
      'if (bot.turret.isReady()) {}\nbot.turn(bot.turret.isReady)',
      'bot.turret.isReady could not be cloned.',
      /Add `\(\)`/,
    ],
    [
      'setInterval(100, () => {})',
      '() => {} could not be cloned.',
      /function comes first and the delay second/,
    ],
    [
      // V8 names the first function it finds inside `bot`, which the author
      // never mentioned, so the hint must not tell them to call it.
      'bot.turn(bot)',
      'bot.radar.getOrientation could not be cloned.',
      /^A function, or an object such as `bot`,/,
    ],
    ['bot.turn(() => 5)', '() => 5 could not be cloned.', /^A function, or/],
  ])('%s', async (source, message, hint) => {
    const result = await compiler.check(source);
    expect(result.message).toBe(message);
    expect(result.hint).toMatch(hint);
  });

  it('leaves other messages alone', () => {
    for (const text of ['boom', '_bot_turn failed', 'x could not be cloned.'])
      expect(nameApiFunctions(text)).toBe(text);
  });
});

describe('the bot API list', () => {
  // Walk the real sandbox so neither the list nor the names given to leaked
  // bridge code can drift from what compiler.init builds.
  const walk = () => {
    const { env, processes } = makeSimEnv();
    const process = new Process('walk');
    processes.push(process);
    const bot = new Bot(env, process);
    process.bots.push(bot);
    compiler.init(env, process, bot);
    const run = (code: string) =>
      process
        .getSandbox()
        .compileScriptSync(code)
        .runSync(bot.getContext(), { copy: true });
    return { process, run };
  };

  it('matches the sandbox', () => {
    const { process, run } = walk();
    try {
      for (const [object, members] of Object.entries(BOT_API)) {
        const actual = (run(`Object.keys(${object})`) as string[]).filter(
          (key) => `${object}.${key}` !== 'bot.scope' // internal
        );
        expect([...members].sort(), object).toEqual(actual.sort());
      }
    } finally {
      process.dispose();
    }
  });

  it('names every API method without leaking internals', () => {
    const { process, run } = walk();
    try {
      for (const [object, members] of Object.entries(BOT_API))
        for (const member of members) {
          const path = `${object}.${member}`;
          if (run(`typeof ${path}`) !== 'function') continue;
          const raw = run(
            `try { _bot_setName(${path}); '' } catch (e) { e.message }`
          ) as string;
          expect(raw, path).toMatch(/ could not be cloned\.$/);
          const named = nameApiFunctions(raw);
          expect(named, path).not.toMatch(/_bot_|__/);
          // Renamed ones must get the right name.
          if (named !== raw && !named.startsWith('a built-in'))
            expect(named).toBe(`${path} could not be cloned.`);
        }
    } finally {
      process.dispose();
    }
  });
});

describe('untrusted input', () => {
  it('ignores V8 lookalikes a bot throws itself', async () => {
    for (const text of [
      'Unexpected end of input',
      "Unexpected token '}'",
      'enemy is not defined',
      'mine is not a function',
    ]) {
      const result = await compiler.check(`throw new Error("${text}")`);
      expect(result.message).toBe(text);
      expect(result.hint).toBeUndefined();
    }
  });

  it('survives object-prototype names', () => {
    for (const name of ['__proto__', 'constructor', 'hasOwnProperty']) {
      expect(
        hintFor(`${name}.x is not a function`, new SourceScan(''))
      ).toBeUndefined();
      expect(
        hintFor(`bot.${name} is not a function`, new SourceScan(''))
      ).toBeUndefined();
    }
  });

  it('parses the samples but not oversized sources', () => {
    const dir = path.join(process.cwd(), '..', 'ui', 'public', 'samples');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js')))
      expect(
        fs.readFileSync(path.join(dir, file), 'utf-8').length * 2,
        file
      ).toBeLessThan(MAX_PARSED_SOURCE);

    const padded = (length: number) => 'missing;'.padEnd(length);
    const message = 'missing is not defined';
    expect(
      hintFor(message, scanSource(padded(MAX_PARSED_SOURCE)))
    ).toBeTruthy();
    expect(
      hintFor(message, scanSource(padded(MAX_PARSED_SOURCE + 1)))
    ).toBeUndefined();
  });

  it('does bounded work on hostile sources and messages', () => {
    const sources = [
      '('.repeat(250_000),
      '/*'.repeat(125_000),
      'setInterval(' + ' '.repeat(250_000),
      '{let a;'.repeat(4_000),
      Array.from({ length: 6_000 }, (_, i) => `u${i}`).join(';'),
    ];
    const messages = [
      'u5 is not defined',
      "Unexpected token '}' (line 999999, char 1)",
      'x could not be cloned.',
      ' '.repeat(1_000_000),
      'bot' + '.a'.repeat(500_000) + ' is not a function',
    ];
    const started = performance.now();
    for (const source of sources) {
      const scan = new SourceScan(source);
      for (const message of messages)
        expect(() => hintFor(message, scan)).not.toThrow();
    }
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('live errors', () => {
  afterEach(() => vi.restoreAllMocks());

  // Load one app's source into `count` real bots, as an arena does.
  const load = async (source: string, count = 1) => {
    vi.spyOn(appService, 'get').mockResolvedValue({
      getSource: () => source,
    } as never);
    const world = makeSimEnv({ run: (env) => Simulation.run(env) });
    const process = new Process('app1');
    world.processes.push(process);
    for (let i = 0; i < count; i++) {
      const bot = new Bot(world.env, process);
      process.bots.push(bot);
      compiler.init(world.env, process, bot);
    }
    await Promise.all(process.bots.map((bot) => bot.execute(process)));
    const logs = () =>
      world.events
        .filter((e) => e.name === 'log')
        .map((e) => e.payload as Record<string, unknown>)
        .filter((entry) => Number(entry.level) >= 40);
    return { ...world, process, logs };
  };

  it('adds the hint to the log record and the fault, leaving the text as is', async () => {
    const world = await load('bot.setname("x")');
    expect(world.logs()).toHaveLength(1);
    expect(world.logs()[0]).toMatchObject({
      msg: 'E017: TypeError: bot.setname is not a function',
      hint: 'Did you mean `bot.setName`?',
    });
    expect(world.faults[0]).toMatchObject({
      message: 'bot.setname is not a function',
      hint: 'Did you mean `bot.setName`?',
    });
    world.process.dispose();
  });

  it('logs one line per bot when all five fail, without tripping the flood guard', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const world = await load('if (true) {', 5);
    expect(world.logs()).toHaveLength(5);
    for (const entry of world.logs())
      expect(entry.hint).toMatch(/^A `{` was opened/);
    const kinds = warn.mock.calls
      .map(([fields]) => fields as { event?: string; kind?: string })
      .filter((f) => f.event === LogEvent.BOT_FAULT)
      .map((f) => f.kind);
    expect(kinds).toEqual(Array(5).fill('load'));
    world.process.dispose();
  });

  it('explains an error inside a handler (E013) and an async one (E019)', async () => {
    const sync = await load(handler('bot.fire()'));
    await sync.tick(2);
    expect(sync.logs()[0]).toMatchObject({
      msg: expect.stringMatching(/^E013: /),
      hint: 'Did you mean `bot.turret.fire`?',
    });
    sync.process.dispose();

    const async_ = await load(
      'const speed = 5\nclock.on(Event.TICK, async () => { bot.turn(sped) })'
    );
    await async_.tick(2);
    expect(async_.logs()[0]).toMatchObject({
      msg: 'E019: ReferenceError: sped is not defined',
      hint: 'Did you mean `speed`?',
    });
    async_.process.dispose();
  });

  it('never parses the source unless an error needs it, and then only once', async () => {
    const verify = vi.spyOn(Linter.prototype, 'verify');
    const good = await load(handler('bot.turn(5)'), 5);
    await good.tick(3);
    good.process.dispose();
    const plain = await load('throw new Error("unexplained")', 5);
    plain.process.dispose();
    expect(verify).not.toHaveBeenCalled();

    // Five bots, two loads (a restart, or a second arena): one parse.
    const source = 'if (true) {}\nbot.turn(neverDeclared)';
    for (let i = 0; i < 2; i++) (await load(source, 5)).process.dispose();
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('gives an unexplained error no hint field', async () => {
    const world = await load('throw new Error("boom")');
    expect(world.logs()[0].msg).toBe('E017: Error: boom');
    expect(world.logs()[0]).not.toHaveProperty('hint');
    world.process.dispose();
  });
});
