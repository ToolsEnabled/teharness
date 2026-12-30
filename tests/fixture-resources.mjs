// Synthetic provider tests supply a healthy sample independently of host load.
export const healthyResources = () => ({
  availableBytes: 8 * 1024 ** 3,
  totalBytes: 16 * 1024 ** 3,
  load1m: 0.25,
  cores: 4,
});
