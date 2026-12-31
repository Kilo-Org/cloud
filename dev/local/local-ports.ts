export const LOCAL_BASE_PORTS: ReadonlySet<number> = new Set([
  3000, 3010, 4000, 4010, 5432, 6006, 6379, 8079, 8081, 8787, 8789, 8793, 8794, 8795, 8797, 8798,
  8800, 8801, 8802, 8804, 8806, 8807, 8808, 8809, 8810, 8811, 8812, 8813, 8814, 8815, 8816, 8817,
  8818, 8819, 8820, 8821, 8825, 8826, 8828, 8829, 8900, 8901, 55432,
]);

// Only rewrite unshifted defaults: an offset port may itself be another service's base port.
export function rewriteLocalBasePorts(value: string, offset: number): string {
  if (offset === 0) return value;
  return value.replace(
    /\b((?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|host\.docker\.internal|\{label\}\.kiloclaw\.localhost):)(\d+)(?=$|[/?#,\s"'])/gi,
    (match, prefix: string, portText: string) => {
      const port = Number(portText);
      return LOCAL_BASE_PORTS.has(port) ? `${prefix}${port + offset}` : match;
    }
  );
}
