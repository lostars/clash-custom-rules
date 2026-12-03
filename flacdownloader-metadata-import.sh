#!/usr/bin/env bash
# Usage: bash flacdownloader-metadata-import.sh [--dry-run] 'Artist - Album.json'
# Album JSON beside album directory; single JSON beside audio.
# Remote: curl -fsSL URL | bash -s -- 'Artist - Album.json'
# Requires bash, jq, ffmpeg, ffprobe, base64, and standard Unix utilities.
# Optional metaflac: native FLAC tag editing with true multivalue comments.
# Version 1.1.0
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }
dry=0
manifest=''
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    -h|--help) echo 'Usage: bash flacdownloader-metadata-import.sh [--dry-run] FILE.json'; exit 0 ;;
    *) [[ -z "$manifest" ]] || fail '只能指定一个 JSON 文件'; manifest=$arg ;;
  esac
done
[[ -n "$manifest" ]] || fail '请指定 JSON 文件'
for cmd in jq ffmpeg ffprobe base64 mktemp stat chmod mv cp cmp; do
  command -v "$cmd" >/dev/null 2>&1 || fail "缺少依赖：$cmd"
done
have_metaflac=0
if command -v metaflac >/dev/null 2>&1; then have_metaflac=1; fi
[[ -f "$manifest" ]] || fail 'JSON 文件不存在'
root=$(cd -- "$(dirname -- "$manifest")" && pwd -P)
manifest="$root/$(basename -- "$manifest")"

# Reject ambiguous paths, duplicate files and malformed tags before writing.
jq -e '
  def safe: type=="string" and length>0 and .!="." and .!=".." and (test("[/\\\\\u0000-\u001f]")|not);
  def tagset: type=="object" and length>0 and all(to_entries[];
    (.key|test("^(TITLE|ARTIST|ALBUM|ALBUMARTIST|TRACKNUMBER|TRACKTOTAL|DISCNUMBER|DISCTOTAL|GENRE|DATE|LENGTH|BPM|PUBLISHER|ISRC|BARCODE|ITUNESADVISORY|COPYRIGHT|COMPOSER|PRODUCER|WORK|SOURCE|SOURCEID)$")) and
    (.value|type=="array" and length>0 and all(.[];type=="string" and length>0 and (contains("\u0000")|not))));
  .schema=="flacdownloader-metadata/v1" and (.kind=="album" or .kind=="single") and
  (if .kind=="album" then (.name|safe) else true end) and
  (.tracks|type=="array" and length>0 and all(.[];(.file|safe) and (.tags|tagset))) and
  ([.tracks[].file]|length==(unique|length)) and
  ((.covers // {})|type=="object")
' "$manifest" >/dev/null || fail '无效的元数据 JSON（格式、标签或文件名错误）'
kind=$(jq -r '.kind' "$manifest")
audio_dir=$root
if [[ "$kind" == album ]]; then
  audio_dir="$root/$(jq -r '.name' "$manifest")"
  [[ -d "$audio_dir" && ! -L "$audio_dir" ]] || fail "找不到同级专辑目录：$audio_dir"
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/music-tag.XXXXXXXX")
output=''
cleanup() { [[ -z "$output" ]] || rm -f -- "$output"; rm -rf -- "$work"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if printf 'YQ==' | base64 -d >/dev/null 2>&1; then decode=-d; else decode=-D; fi

# GNU and BSD stat, including file identity and change timestamps.
fingerprint() { stat -c '%d:%i:%s:%y:%z' -- "$1" 2>/dev/null || stat -f '%d:%i:%z:%m:%c' "$1"; }
modeof() { stat -c '%a' -- "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
probe() { ffprobe -v error -show_streams -show_format -of json "$1"; }
# Hash demuxed encoded audio packets, not tags or container bytes.
audio_hash() { ffmpeg -nostdin -v error -xerror -i "$1" -map 0:a -c copy -f streamhash -hash sha256 -; }

# Modify only FLAC metadata blocks, on a temporary copy for atomic replacement.
# Remove only keys supplied by the manifest; preserve unrelated tags and blocks.
native_flac() {
  local item=$1 src=$2 dst=$3 pic=$4 key val
  local -a edits
  edits=()
  cp -p -- "$src" "$dst" || return 1
  chmod u+w "$dst" || return 1
  while IFS= read -r key; do
    edits+=("--remove-tag=$key")
  done < <(jq -r '.tags|keys[]' <<<"$item")
  while IFS= read -r -d '' key && IFS= read -r -d '' val; do
    edits+=("--set-tag=$key=$val")
  done < <(jq -j '.tags|to_entries[]|.key as $k|.value[]|$k,"\u0000",.,"\u0000"' <<<"$item")
  metaflac --no-utf8-convert "${edits[@]}" "$dst" || return 1
  if [[ -n "$pic" ]]; then
    metaflac --remove --block-type=PICTURE "$dst" || return 1
    metaflac --import-picture-from="$pic" "$dst" || return 1
    metaflac --export-picture-to=- "$dst" > "$work/verified-cover" || return 1
    cmp -s "$pic" "$work/verified-cover" || { echo '封面字节校验失败' >&2; return 1; }
  fi
  # Compare all values individually through native metaflac, not ffprobe's
  # flattened dictionary. Compare exact UTF-8 bytes in original value order.
  while IFS= read -r key; do
    jq -r --arg k "$key" '.tags[$k][]|$k+"="+.' <<<"$item" > "$work/expected-tag" || return 1
    metaflac --no-utf8-convert --show-tag="$key" "$dst" > "$work/actual-tag" || return 1
    cmp -s "$work/expected-tag" "$work/actual-tag" || { printf '标签校验失败：%s\n' "$key" >&2; return 1; }
  done < <(jq -r '.tags|keys[]' <<<"$item")
}

process() {
  local item=$1 name file suffix fmt before mode key val pic='' mime codec count oldhash newhash coverref i expected missing backend
  local -a args tags mux
  name=$(jq -r '.file' <<<"$item") || return 1
  file="$audio_dir/$name"
  suffix=$(printf '%s' "${name##*.}" | tr '[:upper:]' '[:lower:]')
  case "$suffix" in flac) fmt=flac;; mp3) fmt=mp3;; m4a|mp4) fmt=mp4;; *) echo "不支持的格式：$suffix" >&2; return 1;; esac
  [[ -f "$file" && ! -L "$file" ]] || { echo '音频不存在或是符号链接' >&2; return 1; }
  [[ ! -e "$file.aria2" && ! -L "$file.aria2" ]] || { echo '存在 .aria2 控制文件，请先完成下载' >&2; return 1; }
  before=$(fingerprint "$file") || return 1
  mode=$(modeof "$file") || return 1
  probe "$file" > "$work/input.json" || return 1
  # Music files must contain audio and optionally embedded pictures only.
  jq -e '([.streams[]|select(.codec_type=="audio")]|length)>0 and all(.streams[]; .codec_type=="audio" or (.codec_type=="video" and .disposition.attached_pic==1))' "$work/input.json" >/dev/null || { echo '不是支持的纯音频文件' >&2; return 1; }
  case "$fmt" in
    flac) expected=flac;; mp3) expected=mp3;; mp4) expected=mov;;
  esac
  jq -e --arg f "$expected" '.format.format_name|split(",")|index($f)!=null' "$work/input.json" >/dev/null || { echo '实际文件格式与扩展名不符' >&2; return 1; }
  coverref=$(jq -r '.cover // ""' <<<"$item") || return 1
  if [[ -n "$coverref" ]]; then
    mime=$(jq -er --arg k "$coverref" '.covers[$k].mime | select(.=="image/jpeg" or .=="image/png")' "$manifest") || { echo '封面引用无效' >&2; return 1; }
    if [[ "$mime" == image/jpeg ]]; then pic="$work/cover.jpg"; codec=mjpeg; else pic="$work/cover.png"; codec=png; fi
    jq -er --arg k "$coverref" '.covers[$k].data|select(type=="string" and length>0 and length<=16777216)' "$manifest" | base64 "$decode" > "$pic" || { echo '封面 Base64 无效' >&2; return 1; }
    count=$(wc -c < "$pic") || return 1
    (( count >= 128 && count <= 12582912 )) || { echo '封面大小无效' >&2; return 1; }
    [[ $(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of default=nw=1:nk=1 "$pic") == "$codec" ]] || { echo '封面格式无效' >&2; return 1; }
    ffmpeg -nostdin -v error -xerror -i "$pic" -frames:v 1 -f null - || return 1
  fi
  backend=ffmpeg
  if [[ "$fmt" == flac ]] && ((have_metaflac)); then backend=metaflac; fi
  if ((dry)); then printf '检查通过：%s [%s]\n' "$name" "$backend"; return 0; fi
  oldhash=$(audio_hash "$file") || return 1
  output=$(mktemp "$audio_dir/.music-tag.XXXXXXXX") || return 1
  if [[ "$backend" == metaflac ]]; then
    native_flac "$item" "$file" "$output" "$pic" || return 1
    probe "$output" > "$work/output.json" || return 1
  else
    if [[ "$fmt" == flac ]]; then echo '提示：未安装 metaflac，使用 FFmpeg，多值标签将合并。' >&2; fi

  args=(-nostdin -hide_banner -loglevel error -xerror -y -i "$file")
  [[ -z "$pic" ]] || args+=(-i "$pic")
  args+=(-map 0:a)
  if [[ -n "$pic" ]]; then
    args+=(-map 1:v:0 -disposition:v:0 attached_pic -metadata:s:v:0 title=cover -metadata:s:v:0 'comment=Cover (front)')
  else
    while IFS= read -r i; do [[ -z "$i" ]] || args+=(-map "0:$i"); done < <(jq -r '.streams[]|select(.disposition.attached_pic==1)|.index' "$work/input.json")
  fi
  args+=(-map_metadata 0 -c copy)
  tags=()
  # FFmpeg's metadata dictionary stores one string per key. Join multivalue tags.
  while IFS= read -r -d '' key && IFS= read -r -d '' val; do
    case "$key" in
      TRACKNUMBER) key=track;; DISCNUMBER) key=disc;; ALBUMARTIST) key=album_artist;;
      *) key=$(printf '%s' "$key" | tr '[:upper:]' '[:lower:]');;
    esac
    tags+=(-metadata "$key=$val")
  done < <(jq -j '.tags|to_entries[]|.key,"\u0000",(.value|join("; ")),"\u0000"' <<<"$item")
  mux=()
  case "$fmt" in
    mp3) mux=(-id3v2_version 4 -write_id3v1 0);;
    mp4) mux=(-movflags +faststart);;
  esac
  ffmpeg "${args[@]}" "${tags[@]}" "${mux[@]}" -f "$fmt" "$output" || return 1
  probe "$output" > "$work/output.json" || return 1
  # Ensure primary tags are actually readable. MP4 uses standard iTunes-style tags.
  jq -e --argjson item "$item" '
    (.format.tags // {} | with_entries(.key |= ascii_downcase)) as $actual |
    all($item.tags|to_entries[]|select(.key=="TITLE" or .key=="ARTIST" or .key=="ALBUM" or .key=="ALBUMARTIST" or .key=="TRACKNUMBER" or .key=="DISCNUMBER");
      (.key|ascii_downcase|if .=="albumartist" then "album_artist" elif .=="tracknumber" then "track" elif .=="discnumber" then "disc" else . end) as $k |
      ($actual[$k] // $actual[(.key|ascii_downcase)]) == (.value|join("; ")))
  ' "$work/output.json" >/dev/null || { echo '核心标签验证失败' >&2; return 1; }
  missing=$(jq -r --argjson item "$item" '
    (.format.tags // {} | with_entries(.key |= ascii_downcase)) as $actual |
    [$item.tags|to_entries[]|
      (.key|ascii_downcase|if .=="albumartist" then "album_artist" elif .=="tracknumber" then "track" elif .=="discnumber" then "disc" else . end) as $k |
      select(($actual[$k] // $actual[(.key|ascii_downcase)]) != (.value|join("; ")))|.key] | join(", ")
  ' "$work/output.json") || return 1
  if [[ -n "$missing" ]]; then
    if [[ "$fmt" == flac ]]; then
      printf '标签验证失败：%s\n' "$missing" >&2; return 1
    fi
    printf '提示：以下标签未原样写入（保留在 JSON 中）：%s\n' "$missing" >&2
  fi
  fi # FFmpeg branch; native FLAC already verified all tags
  if [[ -n "$pic" ]]; then
    jq -e --arg codec "$codec" 'any(.streams[];.codec_name==$codec and .disposition.attached_pic==1)' "$work/output.json" >/dev/null || { echo '封面验证失败' >&2; return 1; }
  else
    [[ $(jq '[.streams[]|select(.disposition.attached_pic==1)]|length' "$work/input.json") == $(jq '[.streams[]|select(.disposition.attached_pic==1)]|length' "$work/output.json") ]] || { echo '原封面未完整保留' >&2; return 1; }
  fi
  newhash=$(audio_hash "$output") || return 1
  [[ "$oldhash" == "$newhash" ]] || { echo '音频包 SHA-256 校验不一致，保留原文件' >&2; return 1; }
  [[ ! -L "$file" && ! -e "$file.aria2" && ! -L "$file.aria2" && $(fingerprint "$file") == "$before" ]] || { echo '处理期间源文件发生变化' >&2; return 1; }
  chmod "$mode" "$output" || return 1
  mv -f -- "$output" "$file" || return 1
  output=''
  printf '已写入 [%s]：%s%s\n' "$backend" "$name" "$( [[ -n "$pic" ]] || printf '（JSON 无封面，保留原封面）' )"
}

ok=0; failed=0
# Read manifest records from a separate FD; never let FFmpeg consume piped script input.
while IFS= read -r item <&3; do
  if process "$item"; then ((ok+=1)); else
    ((failed+=1)); printf '失败：%s\n' "$(jq -r '.file' <<<"$item")" >&2
    if [[ -n "$output" ]]; then rm -f -- "$output"; output=''; fi
  fi
done 3< <(jq -c '.tracks[]' "$manifest")
printf '完成：成功 %s / 失败 %s\n' "$ok" "$failed"
((failed==0))
