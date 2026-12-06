# Anthy の WASM

- 種別: README
- 読み手: 入力欄の日本語入力が使う変換の部品を、確かめるか差し替えてビルドし直す開発者

このディレクトリの `anthy.wasm` と `anthy.mjs` は、anthy-unicode の変換のライブラリを emscripten でビルドしたものである。入力欄の日本語入力 (`docs/design/features/prompt-ime.md`) が、ブラウザの中でかな漢字変換に使う。`anthy.d.mts` は `anthy.mjs` の型で、ビルドでは作らず手で書く。

## ソース

| 項目 | 値 |
| --- | --- |
| リポジトリ | https://github.com/fujiwarat/anthy-unicode |
| コミット | `fc2260cf60100bb868c20f7ca493e8c2e01dcf11` |
| ライセンス | LGPL 2.1 以降 (本文は同じディレクトリの `COPYING`) |

辞書 (`anthy.dic`) はここに含めない。画面のサーバーが、Mac に入っている anthy-unicode の辞書を配る。

## ビルドの手順

リポジトリの最上位で次を実行する。emcc が無ければ、スクリプトが `nix shell nixpkgs#emscripten` の中で実行し直す。

```bash
bash scripts/build-anthy-wasm.sh
```

スクリプトは次のことを行う。

1. anthy-unicode を上のコミットで取得する
2. `config.h` を作る。`PACKAGE` は `"anthy-unicode"`、`VERSION` は `"1.0.0.20260213-wasm"`、`HAVE_STRERROR_R` は 1 にする
3. 変換に要る C のファイルを emcc でビルドし、`anthy.mjs` と `anthy.wasm` をこのディレクトリに書く
4. anthy-unicode の `COPYING` をこのディレクトリに写す

ビルドするファイルとリンクの指定は `scripts/build-anthy-wasm.sh` と `docs/design/features/prompt-ime.md`「変換の部品 (Anthy の WASM)」にある。

## 差し替え

`anthy.wasm` は、画面が別のファイルとして読み込む。手順のスクリプトでビルドし直したファイルに置き換えれば、アプリのほかのファイルを変えずに差し替えられる。
