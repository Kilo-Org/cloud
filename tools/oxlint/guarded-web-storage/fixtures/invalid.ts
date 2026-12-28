declare function handler(): void;

export function unguardedStorageCalls() {
  localStorage.getItem('bare'); // reported
  localStorage.setItem('a', 'b'); // reported
  localStorage.removeItem('a'); // reported
  localStorage.clear(); // reported
  localStorage.key(0); // reported
  sessionStorage.getItem('direct session'); // reported
  window.localStorage.getItem('window'); // reported
  globalThis.sessionStorage.setItem('global', 'x'); // reported
  self.sessionStorage.removeItem('self'); // reported
  localStorage?.getItem('optional'); // reported
  window?.localStorage?.clear(); // reported
  localStorage['getItem']('bracket'); // reported
  window['localStorage']['setItem']('bracket', 'x'); // reported
  try {
    localStorage.getItem('try finally only'); // reported
  } finally {
    handler();
  }
  try {
    const nested = () => {
      localStorage.setItem('nested function inside try', 'x'); // reported
    };
    nested();
  } catch {
    handler();
  }
  try {
    handler();
  } catch {
    localStorage.removeItem('inside catch'); // reported
  }
}
