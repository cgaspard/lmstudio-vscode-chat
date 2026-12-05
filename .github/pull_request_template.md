## What and why

<!-- What this changes, and the issue it fixes (Fixes #N). -->

## Regression check

<!-- Every fix ships with a test that fails without it. See AGENTS.md. -->

- [ ] A test reproduces the problem, and I watched it fail before the fix
- [ ] The test names the issue (`… (#N)` in its title or a `// #N:` comment)
- [ ] I looked for the same mistake elsewhere, including the sibling extensions (Ollama, opencode, vLLM)
- [ ] `npm run check-types && npm test` pass, plus `npm run test:engine` / the integration suite if this touches the engine or the panel
