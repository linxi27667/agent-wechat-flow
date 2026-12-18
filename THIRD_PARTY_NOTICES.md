# Third-Party Notices

This repository (`agent-wechat-flow`) is licensed under the [MIT License](./LICENSE) and incorporates designs, protocol definitions, and algorithms adapted from the following MIT-licensed open-source projects:

1. **weflow-cli** (`zhuobichen/weflow-cli`, MIT License)
   - Base local WeChat 4.x / 3.x database decryption, FTS search, and CLI engine.

2. **wecom-archive** (`TorbenXiong/wecom-archive`, MIT License)
   - Reference architecture for Windows Enterprise WeChat (`WXWork`) data root discovery (`HKCU\Software\Tencent\WXWork`), WinVerifyTrust Authenticode signer verification, read-only `OpenProcess` memory key probe, consistent DB+WAL+SHM snapshot copying, wxSQLite3 raw-key validation (`fragment` + `cipherBlock`), WAL replay, directory resolution, and WeCom Protobuf message/profile decoding (`native/wecom-bridge/`, `src/wecom/protobuf.ts`, `src/wecom/store.ts`).

3. **SQLite3MultipleCiphers** (`utelle/SQLite3MultipleCiphers`, MIT License)
   - wxSQLite3 AES-128-CBC page-1 clear header fragment layout, `sAlT` per-page MD5 key derivation, and Schrage PRNG initial vector formula implemented in pure Rust inside `native/wecom-bridge/src/wxsqlite.rs`.
