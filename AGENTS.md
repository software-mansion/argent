# Argent

## Tests

Add a test when it catches a specific behavior regression that existing tests would miss.
Avoid change detectors, such as tests that search source files for a string or copy a
list of constants just to assert that it stays the same.

## Documentation

Update the docs in the same pull request as the change. If no update is needed, say so in
the pull request description. See [`packages/docs/AGENTS.md`](packages/docs/AGENTS.md) for
which pages to update, writing style, and checks.
