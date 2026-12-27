// tests/support/jest-assert.ts — jest helpers that keep node:assert semantics
// where plain `expect` would silently change a test's meaning. See
// for when each one is required.
import { expect } from '@jest/globals';

// `expect` has no message argument. node:assert messages in this repo cite the
// spec a test enforces, so they must survive into the failure output:
//   assert.equal(a, b, 'msg')  ->  expectMsg(a, 'msg').toBe(b)
// Works through .not / .resolves / .rejects and async matchers.
export function expectMsg<T>(actual: T, message: string): ReturnType<typeof expect<T>> {
  return annotate(expect(actual), message) as ReturnType<typeof expect<T>>;
}

function annotate(target: object, message: string): object {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value = Reflect.get(t, prop, receiver);
      if (prop === 'not' || prop === 'resolves' || prop === 'rejects') return annotate(value as object, message);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const prefix = (e: unknown): never => {
          if (e !== null && typeof e === 'object' && 'message' in e) {
            (e as { message: string }).message = `${message}\n\n${(e as { message: string }).message}`;
          }
          throw e;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(t, args);
          return result !== null && typeof (result as Promise<unknown>)?.then === 'function'
            ? (result as Promise<unknown>).then(undefined, prefix)
            : result;
        } catch (e) {
          return prefix(e);
        }
      };
    },
  });
}

// Realm-safe replacement for `e instanceof Error` in test bodies. Under jest,
// errors raised by Node core (fs, net, child_process) come from the host realm
// and fail `instanceof Error`; Error.isError is a brand check across realms.
export function isError(e: unknown): e is Error {
  return (Error as ErrorConstructor & { isError(value: unknown): value is Error }).isError(e);
}

// node:assert.throws(fn, /re/) tests the RegExp against String(error), i.e.
// "Name: message"; jest's toThrow(/re/) tests error.message only. Use these to
// keep node's semantics exactly for RegExp validators.
export function expectThrowsMatching(fn: () => unknown, re: RegExp, message?: string): void {
  let thrown: unknown;
  let threw = false;
  try { fn(); } catch (e) { threw = true; thrown = e; }
  const m = message ?? 'expected function to throw';
  expectMsg(threw, m).toBe(true);
  expectMsg(String(thrown), m).toMatch(re);
}

// Async twin with the same String(err) semantics. For the await-first
// conversion (RJSONL-ASYNC-PLAN §1d) pass a FUNCTION, not a promise: the call
// then runs inside the try, so a callee that still throws SYNCHRONOUSLY today
// and rejects after its flip fails the same assertion both ways:
//   expectThrowsMatching(() => recorder.record(bad), /re/)
//   -> await expectRejectsMatching(() => recorder.record(bad), /re/)
// A promise argument is evaluated by the caller, so a synchronous throw would
// escape before this helper runs.
export async function expectRejectsMatching(p: PromiseLike<unknown> | (() => unknown), re: RegExp, message?: string): Promise<void> {
  let thrown: unknown;
  let threw = false;
  try { await (typeof p === 'function' ? p() : p); } catch (e) { threw = true; thrown = e; }
  const m = message ?? 'expected promise to reject';
  expectMsg(threw, m).toBe(true);
  expectMsg(String(thrown), m).toMatch(re);
}
