# shellcheck shell=bash
# Fonts the engine loads on demand (engine/src/LazyFiles.cpp): Arimo, Tinos and Cousine, which have
# the metrics of Arial, Times New Roman and Courier New, Noto Serif, Noto Sans Mono and the Noto
# Sans italics cut by script (a page with Latin text needs about 20 KB of a font instead of 180 KB),
# the symbol fonts and the characters only Noto Sans Math has cut into Unicode blocks, Noto for more
# scripts as they are, Chinese, Japanese and Korean cut into the slices of Google Fonts, emoji
# (COLRv1) cut by Unicode emoji group (deps/tools/slice-fonts.py with fonttools). Everything goes to
# sysroot/lazy/fonts, which
# the engine build copies to lazy/fonts next to the engine; the index goes into the data package
# as /usr/share/browser-lite/lazy-fonts.txt ("<path> <size> [<group>]" per line).
# The sources are notosans, notoserif, notosansmono, the font-* lines, fonttools and emoji-test
# of sources.txt.
# shellcheck disable=SC2034 # read by deps/build-all.sh
DEP_FILES=(sources.txt tools/slice-fonts.py)

build() {
    local lazy="$BL_SYSROOT/lazy/fonts"
    local name
    rm -rf "$lazy"
    mkdir -p "$lazy/text" "$lazy/scripts" "$lazy/cjk" "$lazy/emoji"
    fetched() { dep_fetch "$1" >&2 && find "$BL_DEPS_BUILD/$1/src" -type f | head -n 1; }

    dep_fetch fonttools >&2
    local slice=(env PYTHONPATH="$BL_DEPS_BUILD/fonttools/src" python3 "$BL_DEPS_DIR/tools/slice-fonts.py")
    local file
    for name in notosans notoserif notosansmono; do
        dep_fetch "$name" >&2
        while read -r file; do
            "${slice[@]}" text "$file" "$lazy/text"
        done < <(find "$BL_DEPS_BUILD/$name/src" -path '*/unhinted/ttf/*' \( -name 'NotoSans-Italic.ttf' -o \
            -name 'NotoSans-BoldItalic.ttf' -o -name 'NotoSerif-Regular.ttf' -o -name 'NotoSerif-Bold.ttf' -o \
            -name 'NotoSerif-Italic.ttf' -o -name 'NotoSerif-BoldItalic.ttf' -o -name 'NotoSansMono-Regular.ttf' -o \
            -name 'NotoSansMono-Bold.ttf' \))
    done
    [ "$(find "$lazy/text" -name '*.000.ttf' | wc -l)" = 8 ] || bl_die "lazyfonts: Noto styles missing"

    local fonts cleanup
    mapfile -t fonts < <(awk '$1 ~ /^font-/ && $1 !~ /^font-(cjk|slices|emoji|math)|-license$/ { print $1 }' "$BL_DEPS_DIR/sources.txt")
    for name in "${fonts[@]}"; do
        case "$name" in
            font-arimo-* | font-tinos-* | font-cousine-*) "${slice[@]}" text "$(fetched "$name")" "$lazy/text" ;;
            font-symbols*) "${slice[@]}" blocks "$(fetched "$name")" "$lazy/scripts" ;;
            *) cp "$(fetched "$name")" "$lazy/scripts/" ;;
        esac
    done
    # Noto Sans Math has letters, Arabic and many symbols of the other fonts too
    mapfile -t fonts < <(find "$lazy/scripts" "$BL_SYSROOT/runtime/usr/share/fonts" -name '*.ttf')
    "${slice[@]}" blocks "$(fetched font-math)" "$lazy/scripts" "${fonts[@]}"
    local lang
    for lang in sc tc jp kr; do
        "${slice[@]}" cjk "$(fetched "font-cjk-$lang")" "$(fetched "font-slices-$lang")" "$lazy/cjk"
    done
    "${slice[@]}" emoji "$(fetched font-emoji)" "$(fetched emoji-test)" "$lazy/emoji"

    local index="$BL_SYSROOT/runtime/usr/share/browser-lite/lazy-fonts.txt"
    mkdir -p "$(dirname "$index")"
    # The 20 frequency slices of a CJK font (about 3900 characters) form a group the engine fetches
    # together once a page needs one of them
    (cd "$lazy" && find . -type f -printf '%P %s\n' | LC_ALL=C sort) |
        sed -E 's#^(cjk/(.*)\.0[01][0-9]\.otf [0-9]+)$#\1 \2#' > "$index"
    bl_log "lazyfonts: $(wc -l < "$index") files, $(du -sh "$lazy" | cut -f1)"
    mapfile -t cleanup < <(awk '$1 ~ /^font-|^fonttools$|^emoji-test$|^notosans$|^notoserif$|^notosansmono$/ { print $1 }' "$BL_DEPS_DIR/sources.txt")
    for name in "${cleanup[@]}"; do
        rm -rf "${BL_DEPS_BUILD:?}/$name"
    done
}
