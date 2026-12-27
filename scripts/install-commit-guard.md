# Commit guard

The guard is intentionally not armed by this task. Install it from the repository root with:

```sh
mkdir -p .git/hooks && printf '#!/bin/sh\nexec node scripts/commit-guard.ts hook\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit
```

Remove it with one command:

```sh
rm -f .git/hooks/pre-commit
```

Because Git does not pass `git commit` pathspec arguments to hooks, commits must use the
small wrapper, which both supplies the explicit pathspec to the hook and repeats it for
Git:

```sh
node scripts/commit-guard.ts commit -m 'type(scope): message' -- path/a path/b
```

The hook parses `git status --porcelain=v1 -z`, including both sides of R/C entries,
and refuses every staged path absent from that explicit list. A normal single-lane
commit therefore passes; an unscoped `git commit` (or a wrapper invocation with no
paths) is refused. The hook does not depend on packages outside Node built-ins.

For an orchestrator repair that intentionally commits across lanes, use the narrow,
explicit escape hatch for that invocation only:

```sh
ZENER_COMMIT_GUARD_BYPASS=1 git commit -m 'chore(repair): ...' -- path/a path/b
```

Do not disable/remove the hook for the repair. The bypass is auditable in the command
line and is deliberately not the default.
