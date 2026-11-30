# Basalt image

This repository builds the latest [Basalt release](https://github.com/jesdga95/basalt/releases) using its unmodified Dockerfile and publishes the release tag and `latest` at `ghcr.io/sky-zhang01/basalt`.

The workflow checks daily and can also be started manually. It skips builds for release tags already in the registry. Published images use a Docker v2 manifest and are checked for anonymous access.

Run the workflow boundary tests with `node --test test/workflow.test.mjs`.
