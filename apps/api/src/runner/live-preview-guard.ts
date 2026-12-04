// The runner's AI-mode live-preview instrumentation appends `test.beforeEach(...)` hooks to a spec
// in place. That is only valid when the spec itself binds `test` - Autonomous QE specs use the
// custom `qe` fixture from ./fixtures and have no `test` binding, so instrumenting them wrote
// broken code ("test is not defined") into the suite. Pure check, no I/O.

/** True when the module binds an identifier named `test` via an import (named, aliased or default). */
export function specBindsTestIdentifier(source: string): boolean {
  for (const m of source.matchAll(/^\s*import\s+([^;]*?)\s+from\s+["'][^"']+["']/gm)) {
    const clause = m[1];
    if (/^test\b/.test(clause.trim())) return true; // default import named test
    const named = clause.match(/\{([^}]*)\}/)?.[1] ?? "";
    for (const part of named.split(",")) {
      const [orig, alias] = part.trim().split(/\s+as\s+/);
      if ((alias ?? orig)?.trim() === "test") return true;
    }
  }
  return /^\s*(?:const|let|var)\s+(?:test\b|\{[^}]*\btest\b[^}]*\})\s*=/m.test(source);
}
