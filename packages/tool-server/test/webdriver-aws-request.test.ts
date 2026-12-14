import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { awsCredentials, signAwsJsonRequest } from "../src/utils/webdriver/providers/aws-request";

const request = {
  endpoint: "https://devicefarm.us-west-2.amazonaws.com",
  region: "us-west-2",
  service: "devicefarm",
  target: "DeviceFarm_20150623.GetRemoteAccessSession",
  body: { arn: "arn:aws:devicefarm:us-west-2:111122223333:session:a/b/c" },
  now: new Date("2026-12-14T20:15:26Z"),
};
const keys = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};

describe("signAwsJsonRequest", () => {
  // Expected signatures come from botocore's SigV4Auth for the same request.
  it("signs like the AWS SDK", () => {
    const { headers } = signAwsJsonRequest({ ...request, credentials: keys });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261214/us-west-2/devicefarm/aws4_request, " +
        "SignedHeaders=content-type;host;x-amz-date;x-amz-target, " +
        "Signature=c4c102e6afbc93c7f52ea0b15224271f0e656264a9fd3311bbacfc036c739eb6"
    );
  });

  it("signs the session token of temporary credentials", () => {
    const { headers } = signAwsJsonRequest({
      ...request,
      credentials: { ...keys, sessionToken: "tok/en+==" },
    });
    expect(headers["x-amz-security-token"]).toBe("tok/en+==");
    expect(headers.authorization).toContain(
      "SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, " +
        "Signature=92b7cc74a9a928f06e99643afda24aea7e49304eca83fc9ed0bdbbe9d7edb505"
    );
  });
});

describe("awsCredentials", () => {
  it("reads a dotted profile name from the config file when the credentials file lacks it", () => {
    const dir = mkdtempSync(join(tmpdir(), "aws-"));
    writeFileSync(join(dir, "credentials"), "[default]\naws_access_key_id = DEFAULT\n");
    writeFileSync(
      join(dir, "config"),
      "[profile dev.farm]\naws_access_key_id = FARM\naws_secret_access_key = secret\n"
    );
    const credentials = awsCredentials({
      AWS_PROFILE: "dev.farm",
      AWS_SHARED_CREDENTIALS_FILE: join(dir, "credentials"),
      AWS_CONFIG_FILE: join(dir, "config"),
    });
    expect(credentials).toEqual({ accessKeyId: "FARM", secretAccessKey: "secret" });
  });
});
