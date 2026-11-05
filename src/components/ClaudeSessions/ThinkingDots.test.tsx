import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StreamingReplyHint } from "./Markdown";

test("thinking hint exposes one accessible status and three decorative dots", () => {
  const html = renderToStaticMarkup(<StreamingReplyHint />);
  expect(html).toContain('role="status"');
  expect(html).toContain('aria-label="思考中"');
  expect(html).toContain('<span class="app-thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span>');
});
