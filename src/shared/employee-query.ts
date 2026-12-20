import { match } from "pinyin-pro";

/** The fields of an employee any search box matches against. */
export interface EmployeeQueryTarget {
  name: string;
  role: string;
}

/**
 * Whether an employee belongs in the result of a search box's query.
 *
 * Shared by every employee search/select box (the `@` mention candidates, the
 * Employees list, the chat employee picker) so they cannot drift apart: the
 * query matches the role literally, and the name both literally and by pinyin
 * — full pinyin (`qinzhu`, its prefix `qinz`, a later syllable `zhu`) or the
 * initials (`qz`); a polyphonic character matches any of its readings.
 *
 * `continuous` keeps a pinyin query aligned to consecutive characters of the
 * name; `v` lets both `lv` and `lü` match 吕. The empty query matches everyone.
 */
export function employeeMatchesQuery(
  employee: EmployeeQueryTarget,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  return (
    employee.name.toLowerCase().includes(needle) ||
    employee.role.toLowerCase().includes(needle) ||
    match(employee.name, needle, { continuous: true, v: true }) !== null
  );
}
