# CodexHost · Personal edition

[简体中文](../../README.md) · English · [한국어](README.ko.md)

[xuchangzhen/codex-host](https://github.com/xuchangzhen/codex-host) is an independently maintained fork for project-based group chats and work across machines. Development takes place on `custom/daily`. We bring in selected upstream fixes.

## Work across machines

1. [Pair your hosts](../product/multi-remote-peers.md). Install and sign in to each Harness on the machine that will run it.
2. Create a group from the workspace menu. Expand the group to see member conversations and delegated threads. The host and path together identify the workspace.
3. Choose a host and directory when adding members. The task is visible to the group. Only the seats added by this request receive a targeted wake.
4. Start a conversation from the group. Sending the first message links the new thread to the group. Retry a failed join from the banner.

Opening a handed-off thread normally follows its successor. Use **View original conversation** to read the source. Startup restores the last selected thread.

## Build from source

Use Node.js 22.x from 22.19 or 24.x, npm 11.8.0 and the [pinned Rust toolchain](../../rust-toolchain.toml).

```sh
git clone --branch custom/daily https://github.com/xuchangzhen/codex-host.git
cd codex-host
npm ci
npm run build:web
```

Save active work before running `npm run start:web` or `npm run start:app`. These commands may restart the shared Host. Upstream installers and automatic updates may omit this fork’s changes. Identify a source build with `git rev-parse --short HEAD`.

[Documentation](../index.md) · [Contributing](../../CONTRIBUTING.md) · [Privacy](../PRIVACY.md)

Based on [BytePioneer-AI/codex-host](https://github.com/BytePioneer-AI/codex-host). Thanks to its authors and contributors. [GNU LGPL v3.0](../../LICENSE).
