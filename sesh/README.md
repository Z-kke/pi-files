# Container sessions

Use `sepi` to run Pi. Use `sesh` to run a command in a rootless Podman container. The scripts in this directory belong to the deprecated `pi-sesh` launcher. Neither current command reads `pi-sesh.json` or uses `prepare.ts`.

## Choose a workspace

- `sepi` mounts the current directory at `/workspace`. Edits change the host files.
- `sepi copy` creates an independent copy. Use `sesh list` to find it after exit. Save any changes you need before you discard the copy with `sesh remove --id UUID`.
- `sesh mount . -- /bin/sh` runs a shell without the Pi wrapper. Use `sesh copy . -- /bin/sh` for a separate copy. Both commands default to no network access.

## Configure Pi

`~/.local/bin/sepi` selects the `localhost/go-sesh-dev:sepi` image. It passes `~/.config/sesh/pi-models.json` and `~/.config/sesh/sepi-bootstrap.py` to the container. The bootstrap prepares the temporary Pi configuration and starts Pi. Put Pi arguments after `--`, for example `sepi -- --version`.

`sepi` selects `~/.config/sesh/sepi-network.json` by default. `sepi --local` selects `~/.config/sesh/sepi-network-local.json` instead. These private host files define separate network modes and service lists. Add a service to the local policy only if local sessions need it. Start a new session after a policy change. No image rebuild is required.

By default, `sepi` enables networking and passes selected host settings and usable Pi credentials. It does not mount the host credential store or pass OAuth refresh tokens. Use `sepi --local` to disable ordinary container networking and omit host Pi sign-ins. The HTTP bridge to Bifrost stays available. This mode requires Bifrost to advertise a model.

## Itsaplan MCP

Run `sepi -- mcp list` to check the connection **inside the container**. The default profile gives the workload access to your Itsaplan tools, including writes. Use only trusted projects. A workspace copy does not isolate remote changes. Use `sepi --local` to exclude the Itsaplan bridge route and server entry.

The bootstrap writes the container's `mcp.json` with the relay URL `http://127.0.0.1:18391/mcp`. The bridge forwards requests to host port 43121. It reads the Itsaplan access token from the host's private `~/.pi/agent/mcp-auth.json` on each request. It does not copy that file or the refresh token to the container.

If the token expires during a session, run `pi mcp list` on the host to refresh it. If necessary, run `pi mcp login itsaplan` on the host. Reconnect through `/mcp` inside Pi. The bridge uses the updated host token without an image rebuild.

## Update the container profile

The `pi_profile` stage in `go-sesh/Containerfile.dev` copies selected extensions, their dependencies, and skills from `pi-files` into the image. `sepi` sets `SEPI_PROFILE=1` for both workspace modes. The image launcher loads the profile from `/opt/sesh/pi-profile`.

To add an extension, include its imports in the image build. Rebuild the image with the updated `pi-files` source. Start a new session. Changing the host package filter or running `/reload` on the host does not update an existing image.

## Read the footer

The status extension shows `sesh NAME` when `PI_SESH_SESSION` is set. This includes sessions started by `sepi`. The name identifies the container, not the host or VM that runs it. `Pi · no session` means that Pi received no session name. It does not identify a VM.

The current `sesh` runtime still sets `PI_SESH_SESSION` and `PI_SESH_SESSION_ID`. Keep `extensions/pi-sesh-status.ts` in the package filter and image build. The filename and the `pi-sesh` metadata key are compatibility names, not launch instructions.
