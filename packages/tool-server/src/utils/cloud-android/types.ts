/**
 * Wire types for selectable Argent Cloud Android emulator configurations
 * (`sim-types/src/android.rs`).
 */

export type AndroidFormFactor = "phone" | "tablet" | "foldable";

interface AndroidScreenOverride {
  width?: number;
  height?: number;
  density?: number;
}

/** Client request sent to `argent-cloud acquire --platform android` (all fields optional). */
export interface AndroidConfigRequest {
  device?: string;
  api_level?: number;
  screen?: AndroidScreenOverride;
}

/** Resolved concrete configuration running on an instance / held by a lease. */
export interface AndroidConfig {
  device: string;
  label: string;
  form_factor: AndroidFormFactor;
  api_level: number;
  width: number;
  height: number;
  density: number;
  foldable?: boolean;
  custom_screen?: boolean;
}

interface AndroidPreset {
  id: string;
  label: string;
  form_factor: AndroidFormFactor;
  width: number;
  height: number;
  density: number;
  foldable?: boolean;
  api_levels: number[];
  has_snapshot?: boolean;
  snapshot_api_levels?: number[];
}

export interface AndroidCatalog {
  default_device: string;
  default_api_level: number;
  presets: AndroidPreset[];
  custom_screen_supported?: boolean;
}

export interface AndroidFolded {
  hinge_angle: number;
  posture?: "closed" | "half-open" | "open";
  warning?: string;
}

const FORM_FACTORS = new Set<string>(["phone", "tablet", "foldable"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parsePreset(raw: unknown): AndroidPreset | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    raw.id.length === 0 ||
    typeof raw.label !== "string" ||
    raw.label.length === 0 ||
    typeof raw.form_factor !== "string" ||
    !FORM_FACTORS.has(raw.form_factor) ||
    !isPositiveInt(raw.width) ||
    !isPositiveInt(raw.height) ||
    !isPositiveInt(raw.density) ||
    !Array.isArray(raw.api_levels) ||
    !raw.api_levels.every(isPositiveInt) ||
    (raw.snapshot_api_levels !== undefined &&
      (!Array.isArray(raw.snapshot_api_levels) || !raw.snapshot_api_levels.every(isPositiveInt)))
  ) {
    return null;
  }
  return {
    id: raw.id,
    label: raw.label,
    form_factor: raw.form_factor as AndroidFormFactor,
    width: raw.width,
    height: raw.height,
    density: raw.density,
    api_levels: raw.api_levels,
    ...(raw.foldable === true ? { foldable: true } : {}),
    ...(raw.has_snapshot === true ? { has_snapshot: true } : {}),
    ...(raw.snapshot_api_levels !== undefined
      ? { snapshot_api_levels: raw.snapshot_api_levels }
      : {}),
  };
}

/** Validates an untrusted `GET /android/configs` or `argent-cloud configs --json` payload. */
export function parseAndroidCatalog(raw: unknown): AndroidCatalog | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.default_device !== "string" ||
    raw.default_device.length === 0 ||
    !isPositiveInt(raw.default_api_level) ||
    !Array.isArray(raw.presets)
  ) {
    return null;
  }
  const presets: AndroidPreset[] = [];
  for (const entry of raw.presets) {
    const parsed = parsePreset(entry);
    if (!parsed) return null;
    presets.push(parsed);
  }
  if (presets.length === 0) return null;
  return {
    default_device: raw.default_device,
    default_api_level: raw.default_api_level,
    presets,
    ...(raw.custom_screen_supported === true ? { custom_screen_supported: true } : {}),
  };
}

/** Canonical config key for a resolved `AndroidConfig`: `device:api_level:WxH@dpi`. */
export function canonicalAndroidConfigKey(config: AndroidConfig): string {
  return `${config.device}:${config.api_level}:${config.width}x${config.height}@${config.density}`;
}

/** True when `request` specifies no preset, API level, or screen override. */
export function isDefaultAndroidConfigRequest(request: AndroidConfigRequest | undefined): boolean {
  if (!request) return true;
  const s = request.screen;
  const hasScreen =
    s !== undefined && (s.width !== undefined || s.height !== undefined || s.density !== undefined);
  return request.device === undefined && request.api_level === undefined && !hasScreen;
}

/**
 * Deterministic key for a caller's request without catalog resolution.
 * Returns `"default"` when unspecified.
 */
export function rawAndroidConfigRequestKey(request: AndroidConfigRequest | undefined): string {
  if (isDefaultAndroidConfigRequest(request)) return "default";
  const devPart = request?.device ?? "default";
  const apiPart = request?.api_level !== undefined ? String(request.api_level) : "default";
  const wPart = request?.screen?.width !== undefined ? String(request.screen.width) : "default";
  const hPart = request?.screen?.height !== undefined ? String(request.screen.height) : "default";
  const dPart = request?.screen?.density !== undefined ? String(request.screen.density) : "default";
  return `${devPart}:${apiPart}:${wPart}x${hPart}@${dPart}`;
}

/**
 * Resolves a request into a canonical `device:api_level:WxH@dpi` key when all
 * dimensions are known (directly or via `catalog`), else returns `null`.
 */
export function resolveAndroidConfigRequestKey(
  request: AndroidConfigRequest | undefined,
  catalog: AndroidCatalog | null
): string | null {
  const device = request?.device ?? catalog?.default_device;
  const preset = device && catalog ? catalog.presets.find((p) => p.id === device) : undefined;
  let apiLevel = request?.api_level;
  if (apiLevel === undefined && catalog) {
    if (preset && preset.api_levels.length > 0) {
      apiLevel = preset.api_levels.includes(catalog.default_api_level)
        ? catalog.default_api_level
        : Math.max(...preset.api_levels);
    } else {
      apiLevel = catalog.default_api_level;
    }
  }
  const width = request?.screen?.width ?? preset?.width;
  const height = request?.screen?.height ?? preset?.height;
  const density = request?.screen?.density ?? preset?.density;
  if (
    device !== undefined &&
    apiLevel !== undefined &&
    width !== undefined &&
    height !== undefined &&
    density !== undefined
  ) {
    return `${device}:${apiLevel}:${width}x${height}@${density}`;
  }
  return null;
}
