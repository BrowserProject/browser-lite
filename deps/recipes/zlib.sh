# shellcheck shell=bash
# zlib: compression (for libpng, freetype, curl, ...)
build() {
    dep_cmake "$SRC" -DZLIB_BUILD_SHARED=OFF -DZLIB_BUILD_TESTING=OFF
}
