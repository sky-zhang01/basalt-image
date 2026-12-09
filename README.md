# Basalt image

This repository builds the latest [Basalt release](https://github.com/jesdga95/basalt/releases) using its unmodified Dockerfile and publishes the release tag and `latest` at `ghcr.io/sky-zhang01/basalt`.

The workflow checks daily and can also be started manually. It skips builds for release tags already in the registry. Published images use a Docker v2 manifest and are checked for anonymous access.

Before a new image is pushed, the workflow runs the candidate's own config parser and the engine flags it lists (`basalt --list-flags`) over `config/basalt_config.sample.json`. If a key is rejected, the flag list cannot be read or the sample cannot be parsed, neither `latest` nor the version tag is pushed, and the reason is in the job log and summary. When a config key is added on either deployment, add it to the sample as well.

Run the tests with `node --test test/*.test.mjs` (they need `python3`).
