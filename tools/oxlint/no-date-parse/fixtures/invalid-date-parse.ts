export function directDateParses(raw: string) {
  Date.parse(raw); // reported
  Date['parse'](raw); // reported
  Date.parse(raw); // reported
  Date?.parse(raw); // reported
  globalThis.Date.parse(raw); // reported
  globalThis.Date['parse'](raw); // reported
  globalThis?.Date?.parse(raw); // reported
}
