import '@testing-library/jest-dom/vitest';

// jsdom 不实现 matchMedia / scrollTo，提供最小占位供组件测试使用。
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = () => {};
}
