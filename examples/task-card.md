# EX-1 — Reject empty names in the greeting helper

You are the dispatched agent for this task.

## Goal

`greet(name)` returns `"Hello, !"` when `name` is empty or only whitespace. Make it throw a
`RangeError` with the message `name must not be empty`. Other inputs keep their current result.

## Owned paths

- `src/greet.js`
- `test/greet.test.js`

Read anything else you need. Write only to these two files.

## Decisions

- Throw; do not return a default greeting.
- Do not trim valid names in the output.
- Do not add a dependency.

## Acceptance criteria

- `greet("")` and `greet("   ")` throw the `RangeError` described above.
- `greet("Ada")` still returns `"Hello, Ada!"`.
- Each of these three cases has a test.

## Verification

```sh
node --test test/greet.test.js
```

Expected: exit code 0.

## Report

File one leaf-report with the files changed, the verification command, its exit code and
anything you did not check.
