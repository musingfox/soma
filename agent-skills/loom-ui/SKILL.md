---
name: loom-ui
description: Build or change a Loom document (.loom files) and prove it works headless with loomc. Use when the task asks for a Loom screen, widget or component. Loom is a declarative UI engine for macOS; loomc is its CLI.
allowed-tools: Bash(loomc *), Bash(${LOOMC:-loomc} *), Bash(/Users/nickhuang/workspace/Loom/.build/out/Products/Release/loomc *), Read
---

# Build a Loom document and prove it

Loom compiles a `.loom` file to a UI that renders natively. `loomc` is the compiler, test runner and renderer. Everything below runs headless.

## Find loomc

Use `${LOOMC:-loomc}`. On this Mac it is `/Users/nickhuang/workspace/Loom/.build/out/Products/Release/loomc`. Run `loomc docs start` once to see that it works. If neither runs, stop and tell the human; do not guess at the language.

## The loop

1. Read `loomc docs start`, then `loomc docs state`, then the topic for the task (`start` has the index). Do not write Loom from memory. `loomc docs <Name>` explains one view, modifier or function.
2. Write `<id>.loom`, `<id>.test.loom` and `<id>.mock.json` side by side (`loomc new screen <dir>/<id>` scaffolds all three). Read `loomc docs testing` before the tests and the mock.
3. `loomc check <dir> --trust user` until it reports 0 errors and 0 warnings. Use the trust the task names; `user` for plugins and widgets, `untrusted` for previews.
4. `loomc test <id>.loom --trust user`. It prints `N passed, 0 failed`.
5. `loomc shot <id>.loom <id>.png` and `loomc shot <id>.loom --dark <id>-dark.png`. Look at both PNGs with the Read tool. A shot can succeed while the layout is wrong.

A document that imports a host library (`import host`) needs `--library host.json` on all of check, test and every shot; without it each fails with `unknown library host`. `host.json` is a manifest declaring each function with its kind and access: copy `Devkit/Templates/widget/host.json` from the Loom checkout (`/Users/nickhuang/workspace/Loom`) and edit it. Test a call with `expectCall("host.fn", args: [...])`.

## Rules that catch most mistakes

- Key every loop over records: `for item in list key item.id`. A `for` outside a `List` also needs a bound, `slice(list, 0, 20)`, or check warns.
- Give an `.id` to everything a test touches, inside the viewport (400 × 700 pt unless the mock sets `width` and `height`).
- Do not add state slots for tests or shots; slots are the host contract. Large data goes in the mock.
- Use theme tokens and `l10n` keys, not literal colours; keep geometry on whole points.
- A root view shorter than the viewport is centred vertically: end the root `VStack` with `Spacer()` or use a `ScrollView`.
- A test body has no `let`, `if` or `for`, and `expect` takes no lambdas; see `loomc docs testing`.

## Done

Done means `check`, `test` and both shots succeeded in this turn. Report the PNG paths and the number of tests passed. Never report done from a check alone; if a step fails, say which and why.
