# Linux setup

Linux uses the shared engine, Codex adapter, and POSIX process supervisor.
Connection credentials use the desktop Secret Service through `/usr/bin/secret-tool`.

## Prerequisites

- Node.js 22.13.0 or newer and npm.
- The provider CLI on the engine's `PATH`, signed in locally when using a subscription.
- `secret-tool` from libsecret, a session D-Bus, and an unlocked Secret Service collection for saved credentials.

Build and start the app from the repository:

```sh
npm ci
npm run build
npm start
```

Open <http://127.0.0.1:4381>.
The default workspace is `.aeh`; use `AEH_DATA_DIRECTORY` to select another directory.
A workspace has one engine owner, so stop a running service before starting another engine against the same directory.

In Settings, discover Codex and check that its local account is detected.
Use discovered model IDs rather than assuming that an account can access every model.
Choose the target model, question bank, and tools in Run setup.
Configure an independent judge or researcher separately when needed.
Research is bounded and starts only when explicitly launched.

Jev is optional and remains disabled until a TypeSafe / Jev connection is saved in Settings.
Credentials belong in connection settings, never prompts, configuration JSON, or the service unit.
Windows credentials do not transfer; enter them again on Linux.

## Workstation service

The validated workstation runs `agent-evaluation-harness.service` as a user service, enabled for login.
This is a workstation-specific setup; cloning and building the repository does not install the service.
Its unit lives at `~/.config/systemd/user/agent-evaluation-harness.service`, serves the compiled build, and uses the repository's `.aeh` workspace.
If you create a similar unit, configure the installed Node executable and provider search path, and update those paths if the installed runtime moves.

```sh
systemctl --user status agent-evaluation-harness.service
systemctl --user stop agent-evaluation-harness.service
npm run build
systemctl --user start agent-evaluation-harness.service
journalctl --user -u agent-evaluation-harness.service -n 50
```

Stopping the service interrupts active work.
Restart only while idle or after deliberately pausing or halting it.
The server binds to loopback and is available only on this machine.

## Guarantees and verification

The POSIX driver owns cooperative provider process groups using durable scope records and a watchdog.
It checks process identity during recovery and blocks admissions when cleanup cannot be verified.
It does not provide Windows Job Object containment, a hard descendant limit, or containment of deliberately detached processes.
Linux and macOS use the same driver, but Linux validation does not establish native Mac acceptance.

Ordinary tests cover process cancellation, timeouts, output limits, descendant cleanup, engine exit and recovery, typed MCP answer submission, and secret-store failure handling without provider calls.
The desktop credential fixture is opt-in because CI and headless systems may not have an unlocked keyring:

```sh
AEH_TEST_LINUX_KEYRING=1 npx vitest run src/runtime/secrets/linux.test.ts
```

The fixture creates a unique dummy credential and deletes it during cleanup.
No plaintext credential fallback is supported.

### Workstation acceptance

Verified on November 29, 2026, on Arch Linux x86_64 with Node.js 26.12.0 and Codex CLI 0.163.0:

- Formatting, architecture boundaries, typecheck, lint, and production build passed.
- The ordinary suite passed 437 tests, with six platform or native-credential skips.
- The opt-in credential suites passed 28 tests, with only the native Mac fixture skipped.
- The running user service saved, replaced, and deleted a dummy connection credential through its HTTP API.
- A Luna baseline and one Sol-proposed candidate both submitted the correct answer and received positive independent Luna judgments.
- Sol retrieved saved evidence and preserved one conversation across two researcher turns.
- Restart preserved both completed runs, the research session, and the reusable blueprint, with no unresolved process-scope records.
- The compiled CLI retrieved the persisted workspace from the running service.

This one-question smoke check proves local integration, not analytical quality or an accuracy improvement.
Jev, Tableau live calls, and visual browser acceptance were not part of that initial smoke check.
Native Windows and macOS behavior was not rerun on this workstation.

Additional workstation acceptance on November 30, 2026, with Codex CLI 0.172.0:

- A live Tableau MCP evaluation completed all 112 Spider question-bank questions without execution failures.
- Deterministic grading and Jev both graded all 112 submitted answers; Jev recorded no grading errors.
- Saved-answer reassessment verified binary grading, low-confidence review warnings, and expanded-context retries without invoking the target again.
- Browser checks verified the prepared Run setup and the displayed grading coverage, review warnings, and expanded-context provenance.

These checks establish the tested Linux integrations and recorded grading coverage, not guaranteed answer accuracy or native Mac acceptance.
