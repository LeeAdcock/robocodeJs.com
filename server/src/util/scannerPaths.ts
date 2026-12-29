// Paths that only vulnerability scanners ask this site for: dotfiles, server-side
// scripts, WordPress, leaked backups and the consoles of products we don't run.
//
// Without this, a probe that no route or static file matches reaches the SPA
// fallback, which answers with the HTML shell and a 200. Nothing leaks, but a 200
// for /.env or /wp-login.php looks like a hit and invites more probing. (The
// fallback's own 404, isSubresourceRequest in staticAssets.ts, only covers
// extensions a browser would fetch for a page.)
//
// The rules were derived from 30 days of production traffic. Prefer a general rule
// to a literal path, and leave out anything the site could plausibly use itself:
// generic names scanners also try (/login, /admin, /backup, /config) must keep
// reaching the SPA. test/scannerPaths.test.ts checks every UI route and every file
// in ui/public against them.
//
// Each pattern runs on every request, over attacker-chosen input, so keep them free
// of nested or adjacent unbounded quantifiers.
const SCANNER_PATTERNS: readonly RegExp[] = [
  // Any segment starting with a dot: /.env, /.git/config, /app/.aws/credentials,
  // /../../etc/passwd. /.well-known is the one dotted name with real endpoints
  // under it (MCP clients discover our OAuth server there), so it is exempt.
  /\/\.(?!well-known(?:\/|$))/i,

  // Server-side scripts, none of which this server runs. The lookahead ends the
  // extension without requiring the end of the path, so /index.php/x and
  // /config.php.bak match too.
  /\.(?:php\d?|phtml|phar|aspx?|ashx|asmx|jspx?|cgi|cfm|do|action)(?![\w-])/i,

  // WordPress, at the root or under a guessed prefix (/blog/wp-admin/).
  /\/(?:wp-(?:admin|config|content|includes|json|login)|wordpress)(?![\w-])/i,
  /^\/wp(?:-|\/|$)/i,

  // Installers, archives, database dumps, keys and server config, plus the ~
  // that editors append to backup copies.
  /\.(?:msi|exe|dll|jar|war|sh|bat|ps1|zip|tar|t?gz|bz2|xz|7z|rar|sql|sqlite3?|db|dump|bak|backup|old|orig|original|save|swp|tmp|log|env|conf|config|cfg|ini|inc|ya?ml|toml|properties|tfstate|tfvars|pem|key|crt|p12|pfx)(?![\w-])/i,
  /~$/,

  // Root paths of specific third-party products and debug consoles.
  /^\/(?:actuator|autodiscover|cgi-bin|developmentserver|ecp|geoserver|owa|phpinfo|phpmyadmin|rdweb|server-status|solr|telescope|zabbix|_ignition|_profiler)(?:\/|$)/i,
];

// Undo the encodings scanners use to slip past literal filters (/%2eenv, //.git,
// /..%5c). Express leaves req.path encoded. Decoded once: a doubly encoded path
// means nothing to this server either way.
const normalize = (requestPath: string): string => {
  let decoded = requestPath;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    // Malformed escapes: match what was sent.
  }
  return decoded.replace(/[\\/]+/g, '/');
};

export const isScannerPath = (requestPath: string): boolean => {
  const normalized = normalize(requestPath);
  return SCANNER_PATTERNS.some((pattern) => pattern.test(normalized));
};
