# pi-files

Personal [Pi](https://pi.dev) extensions, skills, prompts, and themes.

## Development

Requires the Pi version pinned in `package.json` and a supported Node.js runtime.

```bash
npm install
npm run check
npm run check:pi-version
pi install "$(pwd)"
```

`pi install` adds this directory as a local package without copying it. Use `/reload` after changing auto-discovered package resources, or restart Pi.

The manifest pin, installed `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui`, and external `pi` CLI must have the same version. The check deliberately ignores npm's prepended `node_modules/.bin`; it resolves `pi` from the remaining `PATH`. Set `PI_CLI_PATH=/absolute/path/to/pi` or pass `npm run check:pi-version -- --pi /absolute/path/to/pi` to choose the CLI explicitly. `npm run check` verifies the installed development packages and checks the CLI whenever one is available; `--allow-missing-cli` is used there to support package-only environments. To require an installed CLI, run `npm run check:pi-version`. To also check a development source checkout, clone Pi at `pi-source/` and run `npm run check:pi-version -- --require-source`.

## Container sessions

Run `sepi` from the project directory to start Pi in a rootless Podman container. Use `sesh` directly for a shell or another program.

```sh
sepi                     # Pi can edit the current directory
sepi copy                # Pi edits a separate copy
sepi --local             # Use the model bridge without host Pi sign-ins
sepi -- --mode rpc       # Pass arguments to Pi
sesh mount . -- /bin/sh  # Open a shell in the mounted project
```

See [Container sessions](sesh/README.md) for configuration, image updates, and how to interpret the Pi footer. Starting a container does not start a VM.

## Orcha worker sessions

`extensions/orcha-worker.ts` supplies the opt-in worker protocol. Include that file in the selected package's `extensions` filter. Keep the existing `src` program folder selected; it contains the capture helper. Normal sessions register no worker tools unless `--orcha-worker` is set.

The orchestrator supplies `--orcha-turn`, a correlation UUID in `--orcha-token`, an immutable `--orcha-base-revision`, and `--orcha-max-patch-bytes`. It runs Pi in native JSON mode. `--orcha-output` defaults to the retained `/home/session/output` directory. Missing or invalid worker arguments do not enable the tools.

- `requestUserInput` ends the current turn with a bounded question. It does not capture or commit changes.
- `finishJob` reports completed or failed work. A terminal tool must be called alone.
- Successful completion packages changes against the selected base commit. Capture disables Git hooks and filesystem monitoring, creates a local packaging commit when needed, and writes an atomic, bounded `change.patch` artifact. It does not access remotes, push, or create PRs.
- Native `entry_appended` events carry an `orcha-worker-result` custom entry. Protocol version 2 includes the turn, correlation UUID, base revision, outcome, and nullable artifact metadata. The backend also requires `agent_settled`; ordinary assistant text is not completion.
- Capture failure reports failed work. The backend retains the checkout. The host verifies shutdown and reads the artifact before its separate publication path runs.

There is no standalone worker script to install in the project image. The worker environment must supply both the extension and its capture helper. This does not change the selected host settings or credentials automatically.

## Local configuration

Copy `config/settings.json.example` and `config/keybindings.json.example` only when needed. Never commit populated configuration, credentials, sessions, or analytics data.

### Independent review (interactive Pi only)

Load `extensions/review.ts` in the local package's extension filter if needed. Keep `src/` available in container sessions. Restart Pi or run `/reload`.

- `/review` compares the tracked working tree with `HEAD`, including staged changes in their current working form.
- `/review staged` compares the index with `HEAD`. Later unstaged edits are not part of this diff. Git still consults working-tree `.gitattributes` for patch rendering. If effective `diff` attributes differ from the index for a changed path, staged review stops rather than guessing which files are text.
- Append `--model provider/model-id` to either command for an exact, one-time override. Otherwise the command uses the active model. It respects Pi's model scope and rejects virtual routers. It never switches the implementation model or retries with a fallback.

The preview shows the provider, model, configured HTTP(S) origin when available, evidence size, selected paths and exclusions. It omits URL user information, paths, queries and fragments. The origin is a configuration hint, not a verified destination: Pi can override the base URL at request time. **Only confirm if the configured provider and endpoint are authorized for the source.** Inspect the diff locally first. Name and secret-pattern filters are best effort, not a guarantee. The extension sends only selected paths and numbered text hunks (including deleted lines and six context lines per side), not conversation history, tools or project instructions. It relies on Pi's trusted runtime and provider configuration, not an OS sandbox.

Untracked and intent-to-add working copies are not sent, even when they replace a previously tracked file. A staged deletion can still include the deleted `HEAD` lines at the same path. The local report counts untracked working copies and lists up to 12 names; check `git status --short --untracked-files=all` for the full list. Stage intended new files yourself and rerun. Repository-ignored files are outside coverage.

Working reviews report partial coverage if Git marks files `assume-unchanged` or `skip-worktree`, or if the index listing exceeds the output limit. The collector checks index flags, not hidden working contents. Git can show a staged version while omitting later working edits. Index-only reviews do not need this check.

The collector uses the default repository index, not an alternate `GIT_INDEX_FILE`, and disables global/system Git configuration and external diff helpers. Use a standard checkout with an existing `HEAD`, no unresolved conflicts and no local clean/process filters. The collector excludes paths with a filter attribute active in either `HEAD` or the reviewed index or working tree. Restricted paths, symlinks, submodules, binaries and mode-only changes are not reviewed. Renames appear as deletions and additions. Authentication paths such as `auth.ts` and `auth/` remain restricted even for source code. Invalid UTF-8 excludes the affected patch; invalid Git metadata stops review because paths must be unambiguous.

Limits: 64 changed paths, 128 KiB (131,072 bytes) of serialized evidence, one model request, no automatic retries and at most six findings. The 180-second inference deadline starts after confirmation and the preflight freshness check. Inference time measures the SDK request, including provider setup. Total elapsed time also includes confirmation and Git checks. Git subprocesses have separate time and output limits. Press **Esc** to cancel. Cancellation cannot recall sent data or guarantee that provider billing stops.

The preview estimates one prompt token per three UTF-8 bytes of evidence and instructions. This is a sizing heuristic, not a tokenizer. The output allowance includes any reasoning tokens:

| Estimated prompt tokens | Requested output ceiling |
| ----------------------- | ------------------------ |
| Up to 6,000             | 4,096                    |
| 6,001–18,000            | 8,192                    |
| 18,001–32,000           | 12,288                   |
| Above 32,000            | 16,384                   |

The preview caps the request at the model's output limit and remaining context after the estimated prompt and a 4,096-token reserve. If fewer than 4,096 output tokens fit, the model explicitly disallows an output cap, or the change exceeds the collection limits, review stops before sending. The extension never cuts the patch to fit. Actual tokenization and provider limits can differ. An output-limit stop discards even valid-looking partial findings; retry manually with a smaller change.

Evidence bytes measure the serialized files, not the whole prompt. Pi counts prompt tokens as input + cache read + cache write. Output can include reasoning. The extension requests no cache retention, but that does not guarantee zero cache writes. These counters do not establish billing, subscription usage or retention.

After confirmation, the extension rechecks the previewed snapshot before submission and again before displaying findings. If it changed, rerun the review. These checks do not lock the repository. Responses must contain only the requested findings array and the specified fields on each finding; unexpected fields invalidate the assessment.

The terminal report is advisory. Citations refer to changed lines (`base` for deletions); the extension checks locations, not the truth of claims. It does not execute tests, write reports to the session, apply fixes or approve changes. Missing evidence, unsupported output or a changed snapshot can prevent assessment. A partial review covers only the supplied hunks. To evaluate locally, try different staged and unstaged edits to the same file plus an untracked test in a disposable repository. Compare the previews, decline to test without sending, then use an approved model to compare findings with the actual diffs.

### Code kata mode

`code-kata` does not change the selected model. Run `/kata on`, `/kata off`, `/kata toggle`, or `/kata status`, or press F7. The footer shows a `● kata` indicator while the extension is loaded. Add a `.katafile` to a project and put the learning goal in it as plain text. The extension then enables code-kata at session start and uses that text as the focus. `/kata off` prevents automatic activation for the rest of the extension runtime. Without a non-empty `.katafile`, enabling the mode asks what you want to learn. If you run Pi without an interactive UI, the agent asks for your focus before implementation. Code kata mode leaves one useful, bounded piece of coding work for you, helps keep unfinished code from breaking the project, and reviews your attempt. It does not change the selected model. The mode and focus reset when the extension runtime restarts.

Add `code-kata.ts` to the configured extensions filter to load it.

### Protected commands

`command-permission` is loaded by default. It requires approval for agent Bash tool calls that match `git commit`, `git commit-tree`, or `git push`. It blocks some matches without a prompt, such as Git writes prefixed with a shell assignment. Without an interactive UI, it blocks protected commands.

Run `pi --danger-mode` to skip the built-in Git approvals and blocks for that run only. The flag does not change your settings or disable configured script approvals. Start Pi without the flag to use your normal settings.

To protect additional commands, copy `config/command-permission.json.example` to `~/.pi/agent/command-permission.json` and add command prefixes under `scripts`. To turn off built-in Git protection for all runs that use that configuration, set `includeDefaultGitCommands` to `false`.

Other sessions use these protections only if they load the extension. If you use a different `PI_CODING_AGENT_DIR`, make sure its settings load the package and add any script rules to that directory. `--no-extensions` disables this protection.

The settings example loads code-kata, command-permission, and the container status extension. It disables package skills, prompts, and themes. See [the analytics capability matrix](docs/analytics-capability-matrix.md) for the local recorder's privacy boundary.
