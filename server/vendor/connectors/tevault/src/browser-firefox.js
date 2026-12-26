// Automated Firefox driver is permanently disabled (policy: Computer Card Chromium/CDP only).
export function createFirefoxDriver() {
  const refuse = async () => {
    throw Object.assign(
      new Error('Automated Firefox is disabled by security policy; use the TEHarness Computer Card Chromium/CDP workflow.'),
      { code: 'BROWSER_FIREFOX_BANNED' },
    );
  };
  return {
    name: 'chrome',
    open: refuse,
    exportProfile: refuse,
  };
}
