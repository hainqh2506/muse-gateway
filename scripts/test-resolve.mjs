// Lets `node --test` load the app's extensionless imports (`./speech`), which
// Next resolves but Node's ESM loader doesn't: a relative import without an
// extension is retried as `.ts`. `@/x` is the app's alias for `src/x`, and
// `next/server` needs its extension outside Next.
import { registerHooks } from 'node:module';

const SRC = new URL('../src/', import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) specifier = new URL(specifier.slice(2), SRC).href;
    if (specifier === 'next/server') specifier = 'next/server.js';
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (/^(\.|file:)/.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw err;
    }
  },
});
