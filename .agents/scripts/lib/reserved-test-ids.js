/**
 * The one declaration of the synthetic test-fixture id band, shared by the
 * temp-pollution guard and the repo temp reaper. Dependency-free on purpose.
 */

const RESERVED_TEST_ID_MIN = 999000;

const RESERVED_TEST_ID_MAX = 999999;

export const RESERVED_TEST_ID_BAND = `${RESERVED_TEST_ID_MIN}–${RESERVED_TEST_ID_MAX}`;

/**
 * Exact-band membership: the reaper and the guard act on on-disk dirs, and
 * over-reaching would delete or condemn one the band never claimed.
 */
export function isReservedTestId(id) {
  return (
    Number.isInteger(id) &&
    id >= RESERVED_TEST_ID_MIN &&
    id <= RESERVED_TEST_ID_MAX
  );
}
