// Navigation and layout are optional. Full or unavailable storage must
// never prevent the app from opening a saved connection.
export const preferences = {
  getItem(key: string) {
    if (typeof window === "undefined") return null;
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Keep using the in-memory value.
    }
  },
  removeItem(key: string) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Storage is unavailable.
    }
  },
};
