# Sandbox for capture runs: pinned CLI versions get npm-installed and executed in here, not on the host.
# A sweep runs dozens of historical builds, each with postinstall-script rights — that trust belongs in a
# container. Node runs the CLI and npm; bun runs this tool.
FROM node:22-slim
# tmux drives the interactive TUI capture (`--interactive`): the CLI needs a real terminal, and tmux
# supplies the pty, so the container itself needs no TTY. `git` is here because the CLI shells out to it
# when composing the environment block.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tmux git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=oven/bun:1 /usr/local/bin/bun /usr/local/bin/bun
# A fixed, world-writable home: the container runs as the invoking host uid (so captures/ stays owned by
# that user), which has no passwd entry in here — HOME is set explicitly by the runner script.
RUN mkdir -p /home/capture/.claude && chmod -R 0777 /home/capture
WORKDIR /work
