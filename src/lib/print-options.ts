// Shared by the browser and the server, so keep this free of Node imports.
export const MIN_SCALE_PERCENT = 25;
export const MAX_SCALE_PERCENT = 200;

/** Turning the paper over is coordinated by the station agent, not by server-side printing. */
export function canPrintFrontAndBack(pages: number, printerDriver: string): boolean {
  return pages > 2 && printerDriver !== "sumatra" && printerDriver !== "lp";
}
