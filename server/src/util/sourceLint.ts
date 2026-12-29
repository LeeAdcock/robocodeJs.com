import { Linter, Rule, Scope } from 'eslint';
import globals from 'globals';

// Static no-undef lint over bot source, run by compiler.check between the
// compile and load stages. Bot code executes in strict mode (see wrapSource),
// so referencing — or assigning to — a variable that was never declared throws
// a ReferenceError at runtime; this catches it at check time instead, with a
// line number, including inside event handlers that a dry-run load never
// executes. Surfaced as E027.
//
// The globals list is a hand-kept mirror of the isolate surface compiler.init
// builds: the ES builtins (which V8 provides in every isolate) minus the two
// compiler.init removes for determinism — Date and Intl — plus the bot API.
// The `_bot_*`/`__*` bridge internals are deliberately NOT listed: they exist
// at runtime but are not contract, and the lint steering authors off them is a
// feature. Keep this in sync when compiler.init gains or removes a global.
export const BOT_API_GLOBALS: Record<string, 'readonly'> = {
  bot: 'readonly',
  arena: 'readonly',
  clock: 'readonly',
  Event: 'readonly',
  console: 'readonly',
  logger: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
};

const LINT_GLOBALS: Record<string, 'readonly' | 'off'> = {
  ...Object.fromEntries(
    Object.keys(globals.builtin).map((k) => [k, 'readonly'])
  ),
  Date: 'off',
  Intl: 'off',
  ...BOT_API_GLOBALS,
};

const linter = new Linter();

// Undeclared names analyzeSource describes; more than this isn't a typo.
const MAX_UNDECLARED_NAMES = 20;

const lint = (source: string) =>
  linter.verify(source, {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      parserOptions: { ecmaFeatures: { globalReturn: true } },
      globals: LINT_GLOBALS,
    },
    rules: { 'no-undef': 'error' },
  });

export interface LintFinding {
  message: string; // e.g. "'speeed' is not defined."
  line: number;
  column: number;
}

// Returns the undeclared-variable findings for a piece of bot source, in
// source order. Empty when clean. The source is linted RAW (not wrapSource'd)
// so line AND column numbers match the author's editor exactly; globalReturn
// mirrors the fact that the runtime wraps the source in a function body, where
// a top-level `return` is legal.
export const lintUndeclared = (source: string): LintFinding[] => {
  const messages = lint(source);
  // A parse error espree hits that V8 accepted (the compile stage has already
  // passed by the time we lint) is a parser disagreement, not an author error —
  // don't fail the check on it.
  if (messages.some((m) => m.fatal)) return [];
  return messages.map((m) => ({
    message: m.message,
    line: m.line,
    column: m.column,
  }));
};

export interface SourceAnalysis {
  // Where the raw source stops parsing, when it does.
  syntaxError?: { message: string; line: number; column: number };
  // Every undeclared name, with the author's own names in scope where it is
  // first used, whether the same name is declared in some other scope, and how
  // it is used.
  undeclared: Map<
    string,
    { visible: string[]; declaredElsewhere: boolean; use: UndeclaredUse }
  >;
}

// How an undeclared name is used: `name = 1`, `name()`, passed to something that
// takes text, as a value in its own right, or some other way (`name.x`, `name++`).
export type UndeclaredUse = 'assigned' | 'called' | 'text' | 'value' | 'other';

const useOf = ({ identifier }: Scope.Reference): UndeclaredUse => {
  // ESLint links every node to its parent while linting.
  const node = identifier as Rule.Node;
  const { parent } = node;
  switch (parent?.type) {
    case 'AssignmentExpression':
      if (parent.left !== node) return 'value';
      return parent.operator === '=' ? 'assigned' : 'other';
    case 'ForOfStatement':
    case 'ForInStatement':
      return parent.left === node ? 'assigned' : 'other';
    case 'CallExpression': {
      if (parent.callee === node) return 'called';
      const { callee } = parent;
      return callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        callee.property.type === 'Identifier' &&
        (['console', 'logger'].includes(callee.object.name) ||
          (callee.object.name === 'bot' && callee.property.name === 'setName'))
        ? 'text'
        : 'value';
    }
    case 'Property':
      return parent.parent.type === 'ObjectPattern' ? 'other' : 'value';
    case 'MemberExpression':
    case 'UpdateExpression':
    case 'NewExpression':
    case 'ArrayPattern':
    case 'ClassDeclaration':
      return 'other';
    default:
      return 'value';
  }
};

// The facts errorHints.ts needs about a source that failed. Same parse as
// lintUndeclared, so the two can't disagree about what is undeclared.
export const analyzeSource = (source: string): SourceAnalysis => {
  const undeclared: SourceAnalysis['undeclared'] = new Map();
  const fatal = lint(source).find((m) => m.fatal);
  if (fatal)
    return {
      syntaxError: {
        message: fatal.message.replace(/^Parsing error: /, ''),
        line: fatal.line,
        column: fatal.column,
      },
      undeclared,
    };
  const { globalScope, scopes } = linter.getSourceCode().scopeManager;
  // Variables with a definition are the author's; the rest are globals.
  const declared = (scope: Scope.Scope) =>
    scope.variables.filter((v) => v.defs.length > 0).map((v) => v.name);
  const everywhere = new Set(scopes.flatMap(declared));
  for (const reference of globalScope?.through ?? []) {
    const { identifier, from } = reference;
    const use = useOf(reference);
    const seen = undeclared.get(identifier.name);
    if (seen) {
      // Assigned anywhere, it is meant as a variable everywhere.
      if (use === 'assigned') seen.use = use;
      continue;
    }
    if (undeclared.size >= MAX_UNDECLARED_NAMES) break;
    const visible: string[] = [];
    for (let scope: Scope.Scope | null = from; scope; scope = scope.upper)
      visible.push(...declared(scope));
    undeclared.set(identifier.name, {
      visible,
      declaredElsewhere: everywhere.has(identifier.name),
      use,
    });
  }
  return { undeclared };
};
