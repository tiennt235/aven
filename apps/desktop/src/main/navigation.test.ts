import { describe, expect, it } from "vitest";
import { mainWindowNavigation } from "./navigation";

describe("mainWindowNavigation", () => {
  const packaged = "file:///Applications/Aven.app/Contents/Resources/app.asar/out/renderer/index.html";
  const dev = "http://localhost:5173/";

  it("keeps the app's own document", () => {
    expect(mainWindowNavigation(packaged, packaged)).toBe("allow");
    expect(mainWindowNavigation(`${packaged}#/settings`, packaged)).toBe("allow");
    expect(mainWindowNavigation("http://localhost:5173/index.html?x=1", dev)).toBe("allow");
  });

  it("sends web links to the system browser", () => {
    for (const url of ["https://example.com/", "http://127.0.0.1:3000/", "http://localhost:5174/", "https://localhost:5173/"]) {
      expect(mainWindowNavigation(url, dev), url).toBe("external");
      expect(mainWindowNavigation(url, packaged), url).toBe("external");
    }
  });

  it("refuses other files and schemes", () => {
    for (const url of [
      "file:///tmp/page.html",
      "file:///Applications/Aven.app/Contents/Resources/app.asar/out/renderer/other.html",
      "file://server/share/index.html",
      "javascript:alert(1)",
      "data:text/html,<b>x</b>",
      "about:blank",
      "mailto:a@example.com",
      "vscode://file/x",
      "not a url",
    ]) {
      expect(mainWindowNavigation(url, packaged), url).toBe("deny");
    }
    expect(mainWindowNavigation("file:///tmp/page.html", dev)).toBe("deny");
  });
});
