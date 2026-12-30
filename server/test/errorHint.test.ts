import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/util/db', () => ({
  default: { query: () => Promise.resolve({ rows: [], rowCount: 0 }) },
}));
import compiler from '../src/util/compiler';
import { cleanCloneError, errorHint } from '../src/util/errorHint';
import { lintUndeclared } from '../src/util/sourceLint';

describe('advice for bot authors', () => {
  it('separates dry-run advice from parseable diagnostics', async () => {
    const lint = await compiler.check('const speed=1; speeed++;');
    expect(lint).toMatchObject({
      stage: 'lint',
      valid: false,
      errorCode: 'E027',
      hint: 'Did you mean speed?',
    });
    expect(lint.message).toBe("'speeed' is not defined (line 1, char 16).");
    expect(await compiler.check('bot.setname("Test")')).toMatchObject({
      stage: 'load',
      errorCode: 'E017',
      hint: 'Did you mean bot.setName?',
    });
  });
  it.each([
    ['Unexpected end of input (line 11, char 5)', 'missing closing'],
    ["Unexpected token ')'", 'extra )'],
    ["Unexpected token '}'", 'extra }'],
    ['missing ) after argument list', 'commas'],
    [
      'await is only valid in async functions and the top level bodies of modules',
      'async function',
    ],
    ['bot.setname is not a function', 'bot.setName'],
    ['bot.radar.scna is not a function', 'bot.radar.scan'],
    ['bot.turret.fir is not a function', 'bot.turret.fire'],
    ['bto is not defined', 'bot'],
  ])('explains %s', (input, expected) => {
    expect(errorHint(input)).toContain(expected);
  });

  it('uses only visible declarations and avoids ambiguous guesses', () => {
    const names: string[] = [];
    const findings = lintUndeclared(
      'const speed=5; function move() { const speeded=4; } /* let speeds */ speeed++;',
      names
    );
    expect(errorHint(findings[0].message, names)).toBe('Did you mean speed?');
    expect(names).not.toContain('speeded');
    expect(errorHint('goal is not defined', ['goat', 'coal'])).not.toContain(
      'Did you mean'
    );
    expect(errorHint('bot.getZ is not a function')).not.toContain(
      'Did you mean'
    );
  });

  it('hides the internal getter bridge, without treating every clone error as a method', () => {
    const message = cleanCloneError(
      '() => _bot_turret_getOrientation().copy() could not be cloned.'
    );
    expect(message).toBe('bot.turret.getOrientation could not be cloned.');
    expect(cleanCloneError('() => __botState().to could not be cloned.')).toBe(
      message
    );
    expect(errorHint(message)).toContain('bot.turret.getOrientation()');
    expect(errorHint('An object could not be cloned.')).toBeUndefined();
  });
  it('leaves unknown and overlong messages alone', () => {
    expect(errorHint('broken')).toBeUndefined();
    expect(errorHint('x'.repeat(100000) + ' is not defined')).toBeUndefined();
  });
});
