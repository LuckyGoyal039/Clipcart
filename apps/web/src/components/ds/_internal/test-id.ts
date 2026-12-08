/** `testId` becomes `data-testid` on the root. Components never invent ids. */
export type TestIdProp = { testId?: string };

export function testIdAttr(testId: string | undefined): { "data-testid"?: string } {
  return testId ? { "data-testid": testId } : {};
}
