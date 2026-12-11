# Suites

Record each test with a plain name such as `add-post`. The recorder saves to `.argent/e2e/` and names cannot include `/`. After finishing, move the dependent tests into a dedicated folder such as `.argent/e2e/posts/`. Put `suite.config.yaml` in that folder. A `tests:` list at the root of `.argent/e2e/` would exclude other root tests from directory runs.

```yaml
tests:
  - add-post
  - delete-post
continueOnFailure: false
```

With `tests`, only the named files run, in that order. Omit it for filename order. A failure skips later tests in the suite by default. Set `continueOnFailure: true` when later tests should still run. A target skipped by `requires` does not count as a failure. Running a single file bypasses the suite.

After moving the tests, fix relative `run:` and `script.path` references, including `run:` references from other files. Check where each moved test expects its snapshot baselines and move the baseline images if needed. Run `argent e2e run .argent/e2e/posts` from the project root. Use `argent e2e run .argent/e2e --recursive` to include the suite in an all-tests run.
