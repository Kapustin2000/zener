// harness/communication/intercom.test.ts

import { test, expect } from '@jest/globals';
import {
  parseAdmission, verifyAdmission, parseProgress, parseCompletion,
  classifyMessage, isContactLost, IntercomParseError,
  parseHookAdmission, parseProviderFailureReport,
  parseHookProgress, parseHookTerminal,
  type Admission,
} from './intercom.ts';

const REAL = 'M12B ADMISSION provider=zai-coding-cn model=glm-5.3-flash thinking=low session_id=01a09f6b-3d45-7f79-bdfe-b817c603a256 run_id=M12B-20260914T101639Z task_id=M12B';

const CONTRACT: Admission = {
  task_id: 'M12B',
  run_id: 'M12B-20260914T101639Z',
  session_id: '01a09f6b-3d45-7f79-bdfe-b817c603a256',
  provider: 'zai-coding-cn',
  model: 'glm-5.3-flash',
  thinking: 'low',
};

test('parseAdmission: real wire format in use', () => {
  expect(parseAdmission(REAL)).toStrictEqual(CONTRACT);
});

test('parseAdmission: missing field => named error', () => {
  const missing = 'M12B ADMISSION provider=zai-coding-cn model=glm-5.3-flash thinking=low run_id=r-1 task_id=M12B';
  try {
    parseAdmission(missing);
    throw new Error('expected throw');
  } catch (e) {
    expect(e instanceof IntercomParseError).toBeTruthy();
    expect((e as IntercomParseError).kind).toBe('missing_field');
    expect((e as IntercomParseError).field).toBe('session_id');
    expect((e as IntercomParseError).message).toMatch(/session_id/);
  }
});

function admission(overrides: Partial<Admission>): Admission {
  return { ...CONTRACT, ...overrides };
}

test('verifyAdmission: child real session_id admits and is retained', () => {
  const actual = admission({ session_id: '01a0b598-a698-73a6-real-child-session' });
  expect(verifyAdmission(CONTRACT, actual)).toStrictEqual({ ok: true });
  expect(actual.session_id).toBe('01a0b598-a698-73a6-real-child-session');
});

test('verifyAdmission: PROVIDER mismatch FAILS the launch, field named', () => {
  const v = verifyAdmission(CONTRACT, admission({ provider: 'anthropic' }));
  expect(v.ok).toBe(false);
  if (v.ok === false) {
    expect(v.field).toBe('provider');
    expect(v.expected).toBe('zai-coding-cn');
    expect(v.actual).toBe('anthropic');
  }
});

test('MALFORMED message => TASK-level failure, NEVER contact loss', () => {
  const garbage = 'asdkjh 234 ))) no markers at all';
  const cls = classifyMessage(garbage);
  expect(cls.type).toBe('task_failure');
  expect((cls as { reason: string }).reason).toBe('marker_mismatch');

  // Malformed-but-marker-bearing also fails at task level, not contact level.
  const cls2 = classifyMessage('M12B ADMISSION provider=zai-coding-cn');
  expect(cls2.type).toBe('task_failure');

  // And the parse-failure path can never feed contact loss: a task_failure
  // does not depend on, or alter, the contact-loss predicate.
  const lost = isContactLost({
    alive: true, lastMessageAt: 1_000, now: 1_050, silenceThresholdMs: 60_000,
  });
  expect(lost).toBe(false); // alive but only briefly silent => contact intact
});

test('contact loss is a SEPARATE condition: alive AND silent', () => {
  const base = { lastMessageAt: 1_000, now: 2_000, silenceThresholdMs: 500 };
  // alive + silent beyond threshold => lost
  expect(isContactLost({ ...base, alive: true })).toBe(true);
  // dead process is never "contact lost" (it exited)
  expect(isContactLost({ ...base, alive: false })).toBe(false);
  // alive but within threshold => not lost
  expect(isContactLost({ ...base, alive: true, now: 1_400 })).toBe(false);
  // never received any message
  expect(isContactLost({ alive: true, lastMessageAt: NaN, now: 10_000, silenceThresholdMs: 500 })).toBe(true);
});

test('classifyMessage routes admission / progress / completion', () => {
  expect(classifyMessage(REAL).type).toBe('admission');
  expect(classifyMessage('M12B step 1/3 done: intercom tests').type).toBe('progress');
  const c = classifyMessage('M12B COMPLETE: all green');
  expect(c.type).toBe('completion');
  if (c.type === 'completion') expect(c.completion.summary).toBe('all green');
});

// --- pi-hooks Lane 3: hook-sourced grammars ---------------------------------

const HOOK = 'HOOK_ADMISSION task_id=M12B run_id=M12B-20260914T101639Z session_id=01a09f6b-3d45-7f79-bdfe-b817c603a256 provider=zai-coding-cn model=glm-5.3-flash thinking=low';

test('parseHookAdmission: the session_start hook line populates the same Admission struct verifyAdmission reads', () => {
  const actual = parseHookAdmission(HOOK);
  expect(actual).toStrictEqual(CONTRACT);
  expect(verifyAdmission(CONTRACT, actual)).toStrictEqual({ ok: true });
});
