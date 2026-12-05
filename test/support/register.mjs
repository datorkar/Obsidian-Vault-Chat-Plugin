// Resolve `obsidian` to the test stub when loading src/ under Node (node --import ./test/support/register.mjs).
import { registerHooks } from 'node:module';
const stub = new URL('./obsidian-stub.cjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'obsidian') return { url: stub, shortCircuit: true, format: 'commonjs' };
    return next(specifier, context);
  },
});
