import { describe, expect, test } from "bun:test";
import {
  httpConfigFromNodeData,
  renderHttpExecutionBlock,
  renderHttpRequestSpec,
  serializeHttpConfigToNodeData,
  summarizeHttpConfig,
} from "./workflowHttpRequest";

describe("workflowHttpRequest", () => {
  test("parses and serializes http config losslessly", () => {
    const config = httpConfigFromNodeData({
      label: "Webhook",
      httpMethod: "PUT",
      httpUrl: "https://api.example.com/v1/{{env}}",
      httpHeaders: [{ id: "h1", key: "Authorization", value: "Bearer {{token}}" }],
      httpBody: '{"msg":"{{last_output}}"}',
      httpTimeoutSeconds: 45,
      httpResponseVariable: "api_res",
      httpContinueOnError: true,
    });
    expect(config.method).toBe("PUT");
    expect(config.timeoutSeconds).toBe(45);
    expect(config.continueOnError).toBe(true);

    const serialized = serializeHttpConfigToNodeData(config);
    expect(serialized.httpMethod).toBe("PUT");
    expect(serialized.httpResponseVariable).toBe("api_res");
  });

  test("substitutes variables in url, headers, and body", () => {
    const config = httpConfigFromNodeData({
      label: "Notify",
      httpMethod: "POST",
      httpUrl: "https://hooks.example.com/{{channel}}",
      httpHeaders: [{ id: "h1", key: "X-Token", value: "{{secret}}" }],
      httpBody: '{"result":"{{last_output}}"}',
      httpResponseVariable: "webhook_resp",
    });
    const spec = renderHttpRequestSpec(config, {
      variables: { channel: "releases", secret: "s3cr3t" },
      lastOutput: "deployed",
    });
    expect(spec.url).toBe("https://hooks.example.com/releases");
    expect(spec.headers[0].value).toBe("s3cr3t");
    expect(spec.body).toBe('{"result":"deployed"}');

    const block = renderHttpExecutionBlock(config, {
      variables: { channel: "releases", secret: "s3cr3t" },
      lastOutput: "deployed",
    });
    expect(block).toContain("【HTTP 请求节点】");
    expect(block).toContain("https://hooks.example.com/releases");
    expect(block).toContain("{{webhook_resp}}");
  });

  test("summarizes http config for node card", () => {
    expect(summarizeHttpConfig(httpConfigFromNodeData({ label: "x", httpMethod: "GET", httpUrl: "" }))).toBe(
      "GET · 未配置地址",
    );
    expect(
      summarizeHttpConfig(httpConfigFromNodeData({ label: "x", httpMethod: "POST", httpUrl: "https://a.io/hook" })),
    ).toBe("POST https://a.io/hook");
  });
});
