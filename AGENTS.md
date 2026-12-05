# Working on LM Studio Code

Notes for anyone changing this repo, human or agent.

## Every issue gets fixed, with a regression test

When you find a problem, fix it and add a test that would have caught it. This applies wherever the problem comes from: a GitHub issue, a failing CI run, a code review, a sibling repo, or something you noticed while working on something else. Don't just note it and move on.

1. **Reproduce it in a test first.** Write the test, run it, and watch it fail for the reason the bug report gives. A test that passes before the fix doesn't guard anything.
2. **Fix it.** The test now passes, and so do the existing suites.
3. **Name the issue in the test.** Put the issue number in the test title (`it('… (#19)')`) or a comment just above it (`// #20: …`). If there is no GitHub issue yet, file one, so the test, the commit and the release notes all point at the same thing.
4. **Fix the whole class, not just the one case.** Look for the same mistake elsewhere: the same pattern in other files, the other code path that does the same job (live vs history, sidebar vs editor tab), and the sibling extensions. ollama-vscode-chat, opencode-vscode-chat and vllm-vscode-chat share most of this code. Port the fix and its test there, or note in the issue why it doesn't apply.
5. **Cite it in the release notes.** A `fixed:` item ends with `(#N)`. `node scripts/check-regressions.js <version>` fails the release when a cited issue has no test that names it. It runs in the release workflow and in the publish skill.

If a fix truly can't be tested automatically, say why in the commit message, and add the closest guard you can. For example, every bundle patch in `scripts/build-opencode-sdk.js` throws at build time if the upstream code it rewrites has changed. Don't drop a guard to make a build pass.

## Where a test goes

| What broke | Test | Run with |
|---|---|---|
| Pure logic (URL handling, context math, permission rules, translating engine events) | `test/*.test.ts` against `src/core/` or `src/opencode/translate.ts` | `npm test` |
| How the embedded engine behaves (subagents, Stop, skills, models, build patches, temp dirs) | `test/engine/engine.etest.ts`, against the built bundle and a scripted fake model | `node scripts/build-opencode-sdk.js` then `npm run test:engine` |
| What the panel shows or does (webview, composer, cards, menus, settings) | `test-integration/suite/*.itest.ts`, driving the real webview through the test hook | `ITEST_GREP='live LM Studio' ITEST_INVERT=1 npm run test:integration` |
| A whole flow against a real model | `test-integration/e2e/*.e2e.ts` | `npm run test:e2e` (about 10 minutes; see the model rules below) |

Prefer the cheapest layer that fails without the fix. Move a bug into a pure function you can unit-test when that's a reasonable refactor. When the bug is in how the engine reacts, the engine QA suite reproduces it in seconds, with no model and no VS Code.

## Rules for tests

- **Never reach a real model server outside the live suite and e2e.** The engine's own LM Studio, Ollama and vLLM plugins poll ports 1234, 11434 and 8000 on their own. `test-integration/modelPortGuard.ts` refuses those connections in the engine QA suite and in every integration run that leaves out the live suite. Keep it that way. Use the fake servers (`test/engine/fakeModel.ts`, the integration suites' fakes) for anything a model would do.
- **Model-backed runs** (e2e, the live suite) use only the small test model (`qwen/qwen3-vl-4b`). They never run at the same time as an Ollama model run on the same machine. They leave loaded any model they didn't load themselves, and unload the ones they did.
- **Integration suites share one webview.** A suite sets up its own preconditions rather than relying on what an earlier suite left behind. If a failure only shows up in the full run, rerun that suite alone (`ITEST_GREP='<suite name>'`) before you call it a regression, then fix the leak between suites.

## Before you push

```bash
npm run check-types && npm test
node scripts/build-opencode-sdk.js && npm run test:engine
ITEST_GREP='live LM Studio' ITEST_INVERT=1 npm run test:integration
```

CI runs type checks, unit tests and the engine QA suite on every push to `main`. Releases follow `.claude/skills/publish/SKILL.md`: an odd minor version is a Marketplace pre-release, an even one is stable.
