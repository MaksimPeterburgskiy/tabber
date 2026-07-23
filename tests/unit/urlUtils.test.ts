import { describe, expect, it } from "vitest";
import { isSyncableUrl } from "../../packages/shared/src/utils";

describe("isSyncableUrl", () => {
  it.each([
    "http://example.com",
    "https://example.com/path?query=value#section",
    "https://localhost:3000/",
  ])("allows absolute HTTP(S) URLs: %s", (url) => {
    expect(isSyncableUrl(url)).toBe(true);
  });

  it.each([
    "",
    "example.com",
    "/relative/path",
    "not a url",
    "https://",
    "://example.com",
  ])("rejects malformed or non-absolute URLs: %s", (url) => {
    expect(isSyncableUrl(url)).toBe(false);
  });

  it.each([
    "chrome://settings/",
    "chrome-extension://extension-id/page.html",
    "moz-extension://extension-id/page.html",
    "about:blank",
  ])("rejects browser and extension URLs: %s", (url) => {
    expect(isSyncableUrl(url)).toBe(false);
  });

  it.each([
    "file:///tmp/payload.html",
    "data:text/html,<script>alert(1)</script>",
    "javascript:alert(1)",
    "blob:https://example.com/id",
    "intent://example.com/#Intent;scheme=https;end",
    "ftp://example.com/file",
  ])("rejects dangerous or unsupported schemes: %s", (url) => {
    expect(isSyncableUrl(url)).toBe(false);
  });

  it.each([undefined, null, 42, {}, []])("rejects non-string values: %j", (value) => {
    expect(isSyncableUrl(value)).toBe(false);
  });
});
