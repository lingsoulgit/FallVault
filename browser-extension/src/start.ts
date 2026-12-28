// Chromium waits for the popup document to load before showing it.
window.addEventListener('load', () => {
  void import('./popup').catch(() => {
    const status = document.querySelector('[role="status"]');
    if (status) status.textContent = '插件加载失败，请重新加载扩展程序。';
  });
}, { once: true });
