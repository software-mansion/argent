import { createHash, createHmac } from "node:crypto";
import { defaultProvider } from "@aws-sdk/credential-provider-node";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

let credentialChain: ReturnType<typeof defaultProvider> | undefined;

/**
 * Credentials from the AWS SDK's default chain, as the AWS CLI finds them: the
 * `AWS_ACCESS_KEY_ID` keys, the `AWS_PROFILE` profile (keys, IAM Identity Center,
 * `credential_process`, a role), then a container or instance role. `refresh`
 * reads them again, e.g. after AWS rejected the cached ones.
 */
export function awsCredentials(refresh = false): Promise<AwsCredentials> {
  credentialChain ??= defaultProvider({ ignoreCache: true });
  return credentialChain({ forceRefresh: refresh });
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
