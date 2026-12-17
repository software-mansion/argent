export type AbiFit =
  { kind: "native" } | { kind: "translated"; deviceAbi: string; appAbi: string } | { kind: "none" };

const isArm = (abi: string) => abi.startsWith("arm");
const isX86 = (abi: string) => abi.startsWith("x86");

/**
 * How an APK with native code for `apkAbis` fits a device that runs
 * `deviceAbis` (`ro.product.cpu.abilist`: the device's own ABI first).
 *
 * An x86 emulator image lists the ARM ABIs it runs through a translator, and
 * the package manager installs an ARM-only app there without a word; the app
 * then runs several times slower. A 32-bit ARM app on a 64-bit ARM phone is
 * not that: the CPU runs it directly.
 */
export function abiFit(apkAbis: readonly string[], deviceAbis: readonly string[]): AbiFit {
  if (apkAbis.length === 0 || deviceAbis.length === 0) return { kind: "native" };
  const appAbi = deviceAbis.find((abi) => apkAbis.includes(abi));
  if (!appAbi) return { kind: "none" };
  const deviceAbi = deviceAbis[0]!;
  if (isX86(deviceAbi) && isArm(appAbi)) return { kind: "translated", deviceAbi, appAbi };
  return { kind: "native" };
}

export function translatedAbiWarning(fit: { deviceAbi: string; appAbi: string }): string {
  return (
    `The app has no ${fit.deviceAbi} native code, so this device runs its ${fit.appAbi} code through translation: ` +
    `it starts and runs slower than on a device of its own architecture, and some native code can crash. ` +
    `Build the APK with ${fit.deviceAbi} included (e.g. add it to abiFilters / reactNativeArchitectures) for full speed.`
  );
}
