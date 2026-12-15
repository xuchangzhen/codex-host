# CodexHost · 개인 관리 버전

[简体中文](../../README.md) · [English](README.en.md) · 한국어

[xuchangzhen/codex-host](https://github.com/xuchangzhen/codex-host)는 프로젝트별 그룹 채팅과 여러 컴퓨터 간 협업을 위해 독립적으로 관리하는 포크입니다. `custom/daily` 브랜치에서 개발하며 필요한 변경 사항만 선별해 반영합니다.

## 프로젝트에서 협업하기

1. [호스트를 연결](../product/multi-remote-peers.md)하고 각 작업을 실행할 컴퓨터에 해당 Harness를 설치한 뒤 로그인합니다.
2. 작업 공간 메뉴에서 그룹을 만들고 사이드바에서 그룹을 펼쳐 멤버 대화와 위임된 하위 대화를 확인합니다.
3. 멤버를 추가할 때 호스트와 작업 폴더를 선택합니다. 작업 메시지는 그룹 전체에 공개되며 이번에 추가한 멤버만 호출됩니다.
4. 그룹에서 새 대화를 시작하고 첫 메시지를 보내면 대화가 그룹에 연결됩니다. 연결에 실패하면 상단 배너에서 다시 시도할 수 있습니다.

인계된 대화를 열면 후속 대화로 이동합니다. 원래 대화를 보려면 인계 구분선에서 원본 보기를 선택하세요. 앱을 다시 시작하면 마지막으로 선택한 대화가 복원됩니다.

## 소스에서 빌드하기

Node.js 22.19 이상의 22.x 또는 24.x, npm 11.8.0, [지정된 Rust 도구 체인](../../rust-toolchain.toml)이 필요합니다.

```sh
git clone --branch custom/daily https://github.com/xuchangzhen/codex-host.git
cd codex-host
npm ci
npm run build:web
```

`npm run start:web` 또는 `npm run start:app`을 실행하면 공유 Host가 재시작될 수 있으므로 작업을 먼저 저장하세요. 원본 프로젝트의 설치 파일이나 자동 업데이트에는 이 버전의 기능이 빠질 수 있습니다.

[문서](../index.md) · [기여 안내](../../CONTRIBUTING.md) · [개인정보 처리](../PRIVACY.md)

[BytePioneer-AI/codex-host](https://github.com/BytePioneer-AI/codex-host)를 기반으로 합니다. 원작자와 기여자 여러분께 감사드립니다. [GNU LGPL v3.0](../../LICENSE).
