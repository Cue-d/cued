/** Keep loader flags such as --import tsx, but leave the packaged daemon's heap policy behind. */
export function workerExecArgv(): string[] {
  const args = process.execArgv;
  return process.env.CUED_BUNDLED_RUNTIME_ROOT && args[0] === "--optimize-for-size"
    ? args.slice(1)
    : args;
}
