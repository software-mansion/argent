# Argent

## Tests

Add a test when it catches a specific behavior regression that existing tests would miss.
Avoid change detectors, such as tests that search source files for a string or copy a
list of constants just to assert that it stays the same.

## Writing style

For English prose throughout the repository:

- Use American English.
- Use sentence case for headings.
- Use the serial comma in lists of three or more items.
- Use curly quotation marks and apostrophes. Preserve literal characters in code and commands.
- Put commas and periods inside closing quotation marks. Put question marks and
  exclamation points inside only when they belong to the quoted text.
- After a colon, capitalize the first word if it is a proper noun or starts a
  complete sentence. Otherwise, use lowercase.
- Use the ellipsis character (…) and treat it as a word for spacing.
- Use em dashes sparingly, only when they convey meaning or emphasis better than other
  punctuation. Do not put spaces around them.

## Documentation

Update the docs in the same pull request as the change. If no update is needed, say so in
the pull request description. See [`packages/docs/AGENTS.md`](packages/docs/AGENTS.md) for
which pages to update, writing style, and checks.

## Agent-facing text

For skills, MCP tool descriptions and responses, and other text written for agents,
follow the general writing style with these refinements:

- Use simple, direct language. Say what to do and when.
- Save tokens by cutting filler and repetition. Keep details that affect the agent's decision.
- Put details where the agent needs them: parameters in tool schemas, workflows in skills.
  When linking to a reference, say when to read it.
- Use straight quotation marks and apostrophes for more efficient tokenization.
