import { createHash, createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** The `key = value` lines of one `[section]` of an AWS shared config file. */
function readSection(path: string, name: string): Record<string, string> | undefined {
  if (!existsSync(path)) return undefined;
  let current: string | null = null;
  let section: Record<string, string> | undefined;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[\s*(.+?)\s*\]$/.exec(line);
    if (header) {
      current = header[1]!;
      if (current === name) section ??= {};
      continue;
    }
    const pair = /^([^=#;]+?)\s*=\s*(.*)$/.exec(line);
    if (pair && current === name) section![pair[1]!] = pair[2]!;
  }
  return section;
}

function staticKeys(
  section: Record<string, string | undefined> | undefined
): AwsCredentials | null {
  const accessKeyId = section?.aws_access_key_id;
  const secretAccessKey = section?.aws_secret_access_key;
  if (typeof accessKeyId !== "string" || typeof secretAccessKey !== "string") return null;
  const sessionToken = section?.aws_session_token;
  return {
    accessKeyId,
    secretAccessKey,
    ...(typeof sessionToken === "string" ? { sessionToken } : {}),
  };
}

/**
 * Keys from `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (plus `AWS_SESSION_TOKEN`),
 * else the keys of the `AWS_PROFILE` profile (default `default`) in the shared
 * credentials and config files. Null when none are found.
 */
export function awsCredentials(env: NodeJS.ProcessEnv = process.env): AwsCredentials | null {
  const fromEnv = staticKeys({
    aws_access_key_id: env.AWS_ACCESS_KEY_ID || undefined,
    aws_secret_access_key: env.AWS_SECRET_ACCESS_KEY || undefined,
    aws_session_token: env.AWS_SESSION_TOKEN || undefined,
  });
  if (fromEnv) return fromEnv;
  const profile = env.AWS_PROFILE || "default";
  const credentialsFile = env.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), ".aws", "credentials");
  const configFile = env.AWS_CONFIG_FILE || join(homedir(), ".aws", "config");
  const configSection = profile === "default" ? "default" : `profile ${profile}`;
  return (
    staticKeys(readSection(credentialsFile, profile)) ??
    staticKeys(readSection(configFile, configSection))
  );
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

export interface AwsJsonRequest {
  endpoint: string;
  region: string;
  service: string;
  /** `X-Amz-Target`, e.g. `DeviceFarm_20150623.ListDevices`. */
  target: string;
  body: unknown;
  credentials: AwsCredentials;
  now?: Date;
}

/** The headers of a Signature Version 4 signed AWS JSON 1.1 POST to `endpoint`. */
export function signAwsJsonRequest(request: AwsJsonRequest): {
  headers: Record<string, string>;
  payload: string;
} {
  const { credentials, region, service } = request;
  const payload = JSON.stringify(request.body);
  const amzDate = (request.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const url = new URL(request.endpoint);
  const headers: Record<string, string> = {
    "content-type": "application/x-amz-json-1.1",
    "host": url.host,
    "x-amz-date": amzDate,
    "x-amz-target": request.target,
    ...(credentials.sessionToken ? { "x-amz-security-token": credentials.sessionToken } : {}),
  };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    "POST",
    `${url.pathname.replace(/\/+$/, "")}/`,
    "",
    ...names.map((name) => `${name}:${headers[name]}`),
    "",
    signedHeaders,
    sha256Hex(payload),
  ].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = [region, service, "aws4_request"].reduce<Buffer>(
    (key, part) => hmac(key, part),
    hmac(`AWS4${credentials.secretAccessKey}`, day)
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  delete headers.host;
  return { headers, payload };
}
