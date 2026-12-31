import { DLMM, MANIFEST, ORCA } from "./repayment-venues.ts";
const venues = new Map([[ORCA, "Orca"], [DLMM, "Meteora"], [MANIFEST, "Manifest"]]);
export function swapVenues(programs: readonly string[]): string[] {
    return programs.flatMap(program => venues.get(program) ?? []);
}
