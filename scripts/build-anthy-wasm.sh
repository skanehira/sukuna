#!/usr/bin/env bash
# anthy-unicode の変換のライブラリを emcc で WASM にビルドし、src/front/ime/anthy/ に置く。
# 使い方: bash scripts/build-anthy-wasm.sh
# emcc が PATH に無ければ nix shell nixpkgs#emscripten の中で実行し直す。
# 終了コード: 0 は成功、それ以外は取得かビルドの失敗。
set -euo pipefail

ANTHY_REPOSITORY="https://github.com/fujiwarat/anthy-unicode"
ANTHY_COMMIT="fc2260cf60100bb868c20f7ca493e8c2e01dcf11"

if ! command -v emcc >/dev/null 2>&1; then
  exec nix shell nixpkgs#emscripten -c bash "$0" "$@"
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/src/front/ime/anthy"
work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT

export EM_CACHE="${EM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/sukuna/emscripten}"
mkdir -p "$EM_CACHE"

source_dir="$work/anthy-unicode"
git init -q "$source_dir"
git -C "$source_dir" fetch -q --depth 1 "$ANTHY_REPOSITORY" "$ANTHY_COMMIT"
git -C "$source_dir" checkout -q FETCH_HEAD

config_dir="$work/config"
mkdir -p "$config_dir"
cat >"$config_dir/config.h" <<'CONFIG'
#define PACKAGE "anthy-unicode"
#define VERSION "1.0.0.20260213-wasm"
#define HAVE_STRERROR_R 1
CONFIG

sources=()
for file in diclib file_dic filemap xstr xchar alloc conf logger ruleparser; do
  sources+=("$source_dir/src-diclib/$file.c")
done
for file in word_dic dic_util wtype texttrie textdict record word_lookup use_dic priv_dic mem_dic ext_ent matrix feature_set; do
  sources+=("$source_dir/src-worddic/$file.c")
done
for file in candswap candsort commit relation infosort candhistory; do
  sources+=("$source_dir/src-ordering/$file.c")
done
for file in wordlist metaword depgraph splitter evalborder compose lattice segclass; do
  sources+=("$source_dir/src-splitter/$file.c")
done
for file in main context; do
  sources+=("$source_dir/src-main/$file.c")
done

exports='["_anthy_init","_anthy_create_context","_anthy_release_context","_anthy_context_set_encoding","_anthy_set_string","_anthy_get_stat","_anthy_get_segment_stat","_anthy_get_segment","_anthy_resize_segment","_anthy_commit_segment","_malloc","_free"]'
runtime='["FS","ENV","UTF8ToString","stringToUTF8","lengthBytesUTF8","HEAPU8","HEAP32"]'

mkdir -p "$out"
emcc -O2 -ffile-prefix-map="$work/"= -I"$config_dir" -I"$source_dir" -DCONF_DIR='"/etc"' \
  "${sources[@]}" -o "$out/anthy.mjs" \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createAnthy -sENVIRONMENT=web \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=32MB -sSTACK_SIZE=1MB -sFORCE_FILESYSTEM=1 \
  -sEXPORTED_FUNCTIONS="$exports" \
  -sEXPORTED_RUNTIME_METHODS="$runtime"
cp "$source_dir/COPYING" "$out/COPYING"
ls -l "$out/anthy.mjs" "$out/anthy.wasm"
