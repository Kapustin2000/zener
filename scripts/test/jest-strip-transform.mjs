// Jest transform that strips TypeScript with Node's own built-in stripper — the
// same erasure Node applies to type-stripped modules by default (no flag needed
// as of Node 22.18+), so jest and node:test load byte-identical JavaScript. No
// type checking, no downlevelling.
import { stripTypeScriptTypes } from 'node:module';

export default {
  process(source) {
    return { code: stripTypeScriptTypes(source, { mode: 'strip' }) };
  },
};
