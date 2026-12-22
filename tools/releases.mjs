// Finds the newest release among the tags of a repository, for check-upstream.mjs.

/** Numbers of a version, `8_23_0` and `8.23.0` alike. */
const numbers = (version) => version.split(/[._-]/).map(Number);

/** Below 0 when version a is older than b, above 0 when newer. */
export function compareVersions(a, b) {
  const [left, right] = [numbers(a), numbers(b)];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** Tracks a pin can stay on: of the versions it accepts the newest counts. */
export const TRACKS = {
  /** Every release. */
  any: () => true,
  /** Even minor versions are stable, odd ones development (WebKit's ports, Tailscale). */
  even: (version) => numbers(version)[1] % 2 === 0,
  /** The major version of the pin. */
  major: (version, pin) => numbers(version)[0] === numbers(pin)[0],
  /** Major and minor version of the pin (a branch with long term support). */
  minor: (version, pin) => numbers(version).slice(0, 2).join() === numbers(pin).slice(0, 2).join(),
};

/**
 * Newest version among `tags` named like the tag of `pin` (a version or its whole tag, `1.3.1`,
 * `R_2_8_5`, `curl-8_23_0`): the same text in front and nothing but numbers behind, so no `-rc1`. Null without a tag of the
 * pin, the naming is unknown then.
 */
export function newestRelease(tags, pin, track = 'any') {
  const wanted = pin.replace(/^\D+/, '');
  const parts = tags
    .map((tag) => /^(.*?)(\d+(?:[._-]\d+)*)$/.exec(tag))
    .filter(Boolean)
    .map(([tag, prefix, version]) => ({ tag, prefix, version }));
  const own =
    parts.find(({ tag }) => tag === pin) ??
    parts.find(({ version }) => compareVersions(version, wanted) === 0);
  if (!own) return null;
  return parts
    .filter(({ prefix, version }) => prefix === own.prefix && TRACKS[track](version, wanted))
    .map(({ version }) => version.replace(/[_-]/g, '.'))
    .reduce((newest, version) => (compareVersions(version, newest) > 0 ? version : newest));
}
